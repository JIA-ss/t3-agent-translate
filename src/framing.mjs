// Adapted from omry/t3-agent-proxy (MIT). See THIRD_PARTY_NOTICES.md.
import { Transform } from 'node:stream';
const MAX_FRAME = 32 * 1024 * 1024;
const decoder = new TextDecoder('utf8', { fatal: true });

export class Batch {
  constructor(messages, draft) {
    this.messages = messages;
    if (draft) this.draft = draft;
  }
}

export class LocalReply {
  constructor(message) {
    this.message = message;
  }
}

// Handle arbitrary byte boundaries. Keep bytes intact on the no-op path.
// A malformed or oversized frame must never bypass the input filter.
export class JsonLines extends Transform {
  constructor(rewrite, maxBytes = MAX_FRAME, reply) {
    super();
    this.rewrite = rewrite;
    this.maxBytes = maxBytes;
    this.reply = reply;
    this.parts = [];
    this.size = 0;
  }
  append(bytes) {
    this.size += bytes.length;
    if (this.size > this.maxBytes) throw new Error('Frame too large');
    if (bytes.length) this.parts.push(bytes);
  }
  async frame() {
    const raw = Buffer.concat(this.parts, this.size);
    this.parts = [];
    this.size = 0;
    const line = decoder.decode(raw);
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('Expected an object');
    const before = JSON.stringify(msg);
    const after = await this.rewrite(msg);
    if (after instanceof LocalReply) {
      if (after.message instanceof Promise) {
        // Suggestions are disposable and must not hold up typing or cancellation.
        after.message
          .then((msg) => {
            if (!this.destroyed && !this.writableEnded) this.reply(msg);
          })
          .catch(() => {});
      } else this.reply(after.message);
      return;
    }
    if (after === null) return;
    if (after instanceof Batch) {
      for (const response of after.messages) this.push(JSON.stringify(response) + '\n');
      after.draft
        ?.then((msg) => {
          if (msg && !this.destroyed && !this.writableEnded) this.push(JSON.stringify(msg) + '\n');
        })
        .catch(() => {});
      return;
    }
    const value = JSON.stringify(after);
    if (value === undefined) throw new Error('Bad frame');
    this.push((value === before ? line : value) + '\n');
  }
  async consume(chunk) {
    let start = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
      this.append(chunk.subarray(start, i));
      start = i + 1;
      await this.frame();
    }
    this.append(chunk.subarray(start));
  }
  _transform(chunk, _enc, done) {
    this.consume(chunk).then(() => done(), done);
  }
  _flush(done) {
    this.frame().then(() => done(), done);
  }
}
