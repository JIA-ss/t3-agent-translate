// Adapted from omry/t3-agent-proxy (MIT). See THIRD_PARTY_NOTICES.md.
import { Transform } from 'node:stream';
const MAX_FRAME = 128 * 1024 * 1024;
const MAX_QUEUE = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf8', { fatal: true });

export class Batch {
  constructor(messages, draft) {
    this.messages = messages;
    if (draft) this.draft = draft;
  }
}

// Answers the sender without involving the other side. Several messages are
// delivered in order. A promise is a disposable late answer.
export class LocalReply {
  constructor(message, ...more) {
    this.message = message;
    this.more = more;
  }
}

// Keep parsing controls during slow rewrites, but serialize all ordinary work.
export class JsonLines extends Transform {
  constructor(rewrite, maxBytes = MAX_FRAME, reply, { urgent, report, output = false, flush, cancel } = {}) {
    super();
    this.rewrite = rewrite;
    this.maxBytes = maxBytes;
    this.reply = reply;
    this.urgent = urgent;
    this.report = report;
    this.output = output;
    this.flushOutput = flush;
    this.cancelOutput = cancel;
    this.parts = [];
    this.size = 0;
    this.queue = [];
    this.queuedBytes = 0;
  }
  abort() {
    this.aborted = true;
    this.cancelOutput?.();
    this.cancel?.resolve();
  }
  append(bytes) {
    if (this.skipping) return;
    this.size += bytes.length;
    if (this.size > this.maxBytes) {
      this.parts = [];
      this.size = 0;
      this.skipping = true;
      this.report?.('frame_too_large');
    } else if (bytes.length) this.parts.push(bytes);
  }
  frame() {
    if (this.skipping) {
      this.skipping = false;
      return;
    }
    // Retain the exact wire bytes even if a failed rewrite mutates its argument.
    const raw = Buffer.concat(this.parts, this.size + 1);
    raw[this.size] = 10;
    this.parts = [];
    this.size = 0;
    let msg;
    try {
      const line = decoder.decode(raw);
      if (!line.trim()) return;
      msg = JSON.parse(line);
    } catch {
      return this.report?.('invalid_frame');
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return this.report?.('invalid_frame');
    if (this.cancel && !this.aborted && this.urgent?.(msg) === true) {
      this.push(raw);
      return;
    }
    this.queue.push({ raw, msg });
    this.queuedBytes += raw.length;
    if (!this.busy) this.draining = this.drain().catch((error) => this.destroy(error));
  }
  async drain() {
    this.busy = true;
    while (this.queue.length && !this.destroyed) {
      if (this.readableLength >= this.readableHighWaterMark) await this.waitForRead();
      if (this.destroyed) break;
      const { raw, msg } = this.queue.shift();
      // Never drain abandoned partial text as raw English on shutdown.
      const passRaw = this.output && !(this.cancelOutput && (
        msg.event?.delta?.type === 'text_delta' || msg.event?.content_block?.type === 'text' ||
        msg.params?.update?.sessionUpdate === 'agent_message_chunk' ||
        ['item/agentMessage/delta', 'item/plan/delta'].includes(msg.method)
      ));
      this.queuedBytes -= raw.length;
      this.space?.resolve();
      this.space = null;
      if (this.aborted) {
        if (passRaw) this.push(raw);
        continue;
      }
      const before = JSON.stringify(msg);
      let after;
      try {
        after = this.output ? this.rewrite(msg, this.emitExtra) : this.rewrite(msg);
        if (typeof after?.then === 'function') {
          // A stalled translator must not hold the pipeline open after a signal.
          this.cancel = Promise.withResolvers();
          if (this.aborted) this.cancel.resolve();
          after = await Promise.race([after, this.cancel.promise]);
        }
      } catch (error) {
        if (!this.aborted) {
          if (!this.output) throw error;
          this.report?.('output_rewrite_failed');
        }
        if (passRaw) this.push(raw);
        continue;
      } finally {
        this.cancel = null;
      }
      if (this.aborted) {
        if (passRaw) this.push(raw);
      } else this.emitResult(after, before, raw);
    }
    this.busy = false;
  }
  emitExtra = async (message, signal) => {
    if (this.readableLength >= this.readableHighWaterMark) await this.waitForRead();
    if (!this.destroyed && !this.aborted && !signal?.aborted) this.emitResult(message);
  };
  emitResult(after, before, raw) {
    if (after instanceof LocalReply) {
      for (const message of [after.message, ...after.more]) {
        if (!(message instanceof Promise)) this.reply(message);
        // Suggestions are disposable and must not hold up typing or cancellation.
        else
          message
            .then((msg) => {
              if (!this.destroyed && !this.writableEnded && !this.aborted) this.reply(msg);
            })
            .catch(() => {});
      }
      return;
    }
    if (after === null) return;
    if (after instanceof Batch) {
      for (const response of after.messages) this.push(JSON.stringify(response) + '\n');
      after.draft
        ?.then((msg) => {
          if (msg && !this.destroyed && !this.writableEnded && !this.aborted) this.push(JSON.stringify(msg) + '\n');
        })
        .catch(() => {});
      return;
    }
    const value = JSON.stringify(after);
    if (value === undefined) throw new Error('Bad frame');
    this.push(value === before ? raw : value + '\n');
  }
  waitForRead() {
    this.room ??= Promise.withResolvers();
    return this.room.promise;
  }
  _read(size) {
    this.room?.resolve();
    this.room = null;
    super._read(size);
  }
  consume(chunk, start, done) {
    try {
      while (start < chunk.length) {
        // Bound tiny parsed objects as well as large frames, even within one chunk.
        if (this.destroyed) break;
        if (this.readableLength >= this.readableHighWaterMark) {
          this.waitForRead().then(() => this.consume(chunk, start, done));
          return;
        }
        if (this.queuedBytes >= MAX_QUEUE || this.queue.length >= 1024) {
          this.space = Promise.withResolvers();
          this.space.promise.then(() => this.consume(chunk, start, done));
          return;
        }
        const i = chunk.indexOf(10, start);
        if (i === -1) {
          this.append(chunk.subarray(start));
          break;
        }
        this.append(chunk.subarray(start, i));
        start = i + 1;
        this.frame();
      }
    } catch (error) {
      return done(error);
    }
    done();
  }
  _transform(chunk, _enc, done) {
    this.consume(chunk, 0, done);
  }
  _flush(done) {
    try {
      if (this.size) this.frame();
    } catch (error) {
      return done(error);
    }
    Promise.resolve(this.draining).then(() => this.flushOutput?.()).then(() => done(), done);
  }
  _destroy(error, done) {
    this.abort();
    this.space?.resolve();
    this.room?.resolve();
    this.queue = [];
    this.parts = [];
    done(error);
  }
}
