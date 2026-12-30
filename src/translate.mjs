import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { suggest } from './suggestions.mjs';
import { createNotes } from './notes.mjs';
import { openUsage } from './usage.mjs';
import { createCompaction } from './compaction.mjs';
import { createHistory, compact, prefix, digest, rememberReplay } from './history.mjs';
import { protect, separateMedia, media, rebind, earlierDisplay, PartialDisplayError } from './protect.mjs';
import { commandPrefix, splitEnvelope } from './envelope.mjs';
import { translateSection } from './delegated.mjs';
import { splitCitations } from './citations.mjs';
import { standalone, finalRequest, replyWithException, mentionsLanguage, toAgent, toAgentRequest } from './rules.mjs';
import { splitUnits, needsTranslation, pool } from './units.mjs';
import { languages } from './config.mjs';

// The service answered, but this answer cannot be used. Another request may be.
class BadAnswer extends Error {}
// Distinguish an unavailable service from a malformed input or translation.
// Never include request text, credentials or raw network errors in a reply.
// Only fixed reason codes reach the adapters.
export class TranslationUnavailable extends Error {
  constructor(reason) {
    super('translator unavailable');
    this.reason = reason;
  }
}
const streaming = { stream: true, stream_options: { include_usage: true } };
const accountFaults = { 401: 'access', 402: 'balance', 403: 'access' };

export const failureText = '【译文暂不可用，请稍后重试】';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A code block can be the entire message. Standalone inline literals
// still need no translation.
function prose(text, guard) {
  return /\p{L}/u.test(guard.prose) ? guard.prose : text.replace(media, '').replace(/(?<!`)`[^`\n]+`(?!`)/g, '');
}

async function readReply(response, observe, progress) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    // These refusals apply to the request, not the translation account.
    if ([400, 413, 422].includes(response.status)) throw new BadAnswer('refused by service');
    const error = new TranslationUnavailable(accountFaults[response.status]);
    error.permanent = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status);
    throw error;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', content = '', finish, json;
  for await (const part of response.body) {
    const chunk = decoder.decode(part, { stream: true });
    buffer += chunk;
    // Limit what is kept. A stream wraps every token in about 300 bytes, so
    // counting those would refuse a complete answer of 7,000 characters.
    if (buffer.length + content.length > 512 * 1024) throw new Error('response too large');
    // Some compatible servers return JSON even for a streaming request.
    if (json === undefined && chunk.trimStart()) json = chunk.trimStart()[0] === '{';
    if (json || !chunk.includes('\n')) continue;
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (data.trim() === '[DONE]') return complete(finish, content);
      const body = JSON.parse(data);
      if (body.usage) observe(body.usage);
      const choice = body.choices?.[0];
      if (choice?.finish_reason != null) finish ??= choice.finish_reason;
      const delta = choice?.delta?.content;
      if (typeof delta === 'string' && delta) {
        content += delta;
        progress?.(content);
      }
    }
  }
  buffer += decoder.decode();
  if (!json && /^data:\s*\[DONE\]\s*$/.test(buffer)) return complete(finish, content);
  if (!json) throw new Error('truncated stream');
  const body = JSON.parse(buffer);
  observe(body.usage);
  const choice = body.choices?.[0];
  return complete(choice?.finish_reason, choice?.message?.content);
}

function complete(finish, content) {
  if (finish !== 'stop' || typeof content !== 'string' || !content.trim())
    throw new BadAnswer('incomplete translation');
  return content;
}

// Aborting one HTTP/2 stream can leave fetch retrying on the same stalled
// connection. Node's HTTPS client uses a separate HTTP/1.1 pool, honors its
// configured proxy and never follows redirects. Keep the same response limits.
function deepSeekHttps(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method, signal, headers: { ...headers, connection: 'close', 'accept-encoding': 'identity' },
    }, (res) => {
      const status = res.statusCode;
      resolve({ ok: status >= 200 && status < 300, status, body: Readable.toWeb(res) });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export function makeTranslator(settings, fetchImpl) {
  const { url, key, model, modelLanguage, timeoutMs, deepseek } = settings;
  const pending = new Map();
  const cache = new Map();
  const history = settings.context ? createHistory(settings) : null;
  let usage = null;
  try {
    if (settings.usageDir) usage = openUsage(settings.usageDir);
  } catch {
    process.stderr.write('t3-agent-translate: usage storage unavailable.\n');
  }
  const activePrompts = new Map();
  const owners = new WeakMap();
  // Claude sessions whose current turn the model is already answering. What
  // follows is part of the conversation, even while a later prompt waits.
  const running = new Set();
  const draftFor = (id) => (running.has(id) ? undefined : activePrompts.get(id));
  const follow =
    settings.context?.compaction === 'follow'
      ? createCompaction({ history, settings, request })
      : null;
  // A short network fault must not cost the user a message. During an outage
  // the extra attempt stops, so replies are not delayed twice each time.
  // A failed reply can fall back to the original, but an input cannot.
  // Give the next input its own opportunity to recover.
  const outageUntil = { input: 0, output: 0 };
  let httpsUntil = 0;
  const closing = new AbortController();
  const inputOptions = deepseek ? { thinking: { type: 'enabled' } } : undefined;
  const notes = history && settings.notesDir && createNotes({
    settings,
    paused: () => closing.signal.aborted || Date.now() < Math.max(outageUntil.input, outageUntil.output),
    ask: (messages) => request(messages, inputOptions, 'notes'),
  });
  async function request(messages, options, kind = 'summary', signal, stream) {
    const chat = kind === 'input' || kind === 'output';
    const separate = chat && deepseek && !fetchImpl;
    // Streaming lets the start limit see that an answer is coming.
    if (separate && kind === 'input') options = { ...streaming, ...options };
    for (let attempt = 0; ; attempt++) {
      const transport = separate && Date.now() < httpsUntil ? deepSeekHttps : fetchImpl ?? fetch;
      // Only cut a stalled pool short when a fresh connection can take over.
      const startLimit = separate && transport === fetch && !attempt && Date.now() >= outageUntil[kind]
        ? new AbortController()
        : null;
      try {
        const content = await requestOnce(messages, options, kind, signal, stream, transport, startLimit);
        if (chat) outageUntil[kind] = 0;
        return chat ? content : content.trim();
      } catch (error) {
        const timeout = error.name === 'TimeoutError';
        // Even a visible piece that cannot be retried can reveal a stalled pool.
        if (timeout && separate) httpsUntil = Date.now() + 600000;
        if (!chat || stream?.piece.shown || error instanceof BadAnswer) throw error;
        if (closing.signal.aborted || signal?.aborted) throw new TranslationUnavailable();
        if (attempt || error.permanent || Date.now() < outageUntil[kind]) {
          outageUntil[kind] = Date.now() + 20000;
          throw new TranslationUnavailable(timeout ? 'timeout' : error.reason);
        }
        if (!startLimit?.signal.aborted) await wait(300);
        if (closing.signal.aborted || signal?.aborted) throw new TranslationUnavailable();
      }
    }
  }
  async function requestOnce(messages, options, kind, signal, stream, transport, startLimit) {
    let metering,
      ok = false;
    // The time to think varies a lot, and an input that times out is not sent.
    const thinks = options?.thinking?.type === 'enabled';
    const start = performance.now();
    try {
      const content = await send(
        messages,
        options,
        (u) => {
          metering = u;
        },
        signal,
        // Long reports need more time than a chat message. Compaction holds a
        // claim with a fixed lifetime, so its deadline must not grow.
        kind === 'summary'
          ? timeoutMs
          : kind === 'suggestion'
            ? Math.min(timeoutMs, 5000)
            : Math.min(60000, timeoutMs * (thinks ? 3 : 1) + messages.at(-1).content.length * 4),
        stream?.progress,
        transport,
        startLimit
      );
      ok = true;
      return content;
    } finally {
      try {
        usage?.record({
          provider: settings.provider,
          kind,
          elapsedMs: performance.now() - start,
          ok: ok || signal?.aborted || closing.signal.aborted,
          usage: metering,
        });
      } catch {
        process.stderr.write('t3-agent-translate: could not record aggregate usage.\n');
      }
    }
  }
  async function send(messages, options, observe, signal, deadline, progress, transport, startLimit) {
    const body = {
      model,
      ...(progress ? streaming : { stream: false }),
      ...(deepseek ? { thinking: { type: 'disabled' } } : {}),
      messages,
      ...options,
    };
    const timeout = AbortSignal.timeout(deadline);
    const combined = AbortSignal.any([closing.signal, timeout, signal, startLimit?.signal].filter(Boolean));
    const timer = startLimit && setTimeout(
      () => startLimit.abort(new DOMException('No response headers', 'TimeoutError')),
      Math.min(5000, timeoutMs)
    );
    let result;
    try {
      const response = await transport(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
        redirect: 'error',
        body: JSON.stringify(body),
        signal: combined,
      });
      clearTimeout(timer);
      result = await readReply(response, observe, progress);
    } catch (error) {
      clearTimeout(timer);
      // HTTPS and fetch may wrap the same deadline as AbortError mid-body.
      combined.throwIfAborted();
      throw error;
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(result)) throw new BadAnswer('unsafe translation');
    return result;
  }
  // Store the exact exchanges before any display repairs. With context,
  // reply parts extend the last answer. Input parts share the same prefix.
  async function translateUnits(source, lang, history, inbound, signal, stream, restore, language) {
    const units = splitUnits(source);
    const sent = [];
    const messages = history || [{ role: 'system', content: standalone(lang) }];
    // Finding what a hasty message means takes a moment of thought. The replies
    // of the agent are finished text and appear without that delay, unless
    // the user may have asked for one of them in another language.
    const options = history && (inbound || language) ? inputOptions : undefined;
    let failure;
    // A translator drops the whitespace around a part. Where this wrapper cut
    // the text, that whitespace separates two lines or indents the next one.
    const joined = (i, answer, whole = true) => {
      const lead = i && /^\s+/.exec(units[i])?.[0];
      const trail = whole && i < units.length - 1 && /\s+$/.exec(units[i])?.[0];
      if (lead) answer = lead + answer.trimStart();
      return trail ? answer.trimEnd() + trail : answer;
    };
    await pool(units, inbound ? 4 : 1, async (part, i) => {
      if (!part.trim()) {
        if (stream) stream.previous += part;
        return;
      }
      if (inbound && units.length > 1 && !needsTranslation(prose(restore(part), protect(part)), true, modelLanguage)) {
        sent[i] = [part, part];
        return;
      }
      signal?.throwIfAborted();
      if (stream) stream.joined = (answer) => joined(i, answer, false);
      const user = { role: 'user', content: !history ? part : inbound ? toAgent(part) : finalRequest(lang, part) };
      // The history keeps the ordinary request, as the next prefix does.
      const last = history && language ? { role: 'user', content: inbound ? toAgentRequest(part) : replyWithException(lang, part) } : user;
      try {
        const answer = await request([...messages, last], options, inbound ? 'input' : 'output', signal, stream);
        sent[i] = [part, answer];
        if (stream) stream.previous += joined(i, answer);
        if (history && !inbound) messages.push(user, { role: 'assistant', content: answer });
      } catch (error) {
        if (inbound || stream?.piece.shown) throw error;
        if (stream) stream.progress = () => {};
        failure ??= error;
      }
    });
    signal?.throwIfAborted();
    if (failure && !sent.length) throw failure;
    const target = units.map((part, i) => (sent[i] ? joined(i, sent[i][1]) : part)).join('');
    return { target, sent: sent.filter(Boolean), failure };
  }

  async function run(text, dir, tx, meta = {}) {
    const inbound = dir === 'in';
    const display = !inbound && (meta.plain ? 'plain' : 'chat');
    if (!['in', 'out'].includes(dir) || typeof text !== 'string') throw new Error('invalid text');
    if (text.length > 400000) throw new Error('text too long');
    if (!text.trim()) return text;
    // T3 and Claude read a leading command only at the very start.
    const typed = inbound || meta.user;
    const command = typed ? commandPrefix(text) : '';
    if (command) {
      const rest = await run(text.slice(command.length), dir, tx, meta);
      return command + rest;
    }
    // Whitespace delimiting a T3 envelope belongs to its structure.
    const gap = (part) => translateSection(part, (core) => run(core, dir, tx, meta));
    const envelope = typed ? splitEnvelope(text) : null;
    if (envelope) return envelope(gap, (slots) => translateFields(slots, dir, meta, tx));
    const cited = inbound ? splitCitations(text) : null;
    if (cited) {
      // The user's words refer to the quotes, so the quotes come first in the
      // conversation the translator reads.
      const values = await translateFields(cited.slots, dir, meta, tx);
      const head = await gap(cited.head);
      return head + cited.render(values) + (await gap(cited.tail));
    }
    const { source: body, restore } = separateMedia(text);
    const guard = protect(body);
    const after = guard.masked.slice(guard.masked.trimEnd().length);
    const source = inbound ? body : body.slice(0, body.length - after.length);
    const lang = inbound ? languages[modelLanguage] : 'Simplified Chinese';
    const hash = digest(dir + '\0' + text);
    const forward = 'text-v5:' + hash;
    const event = meta.eventId ? digest(String(meta.eventId)) : null;
    const before = guard.masked.slice(0, guard.masked.length - guard.masked.trimStart().length);
    const render = (answer) => {
      if (inbound) return restore(answer);
      const masked = guard.hide(guard.masked, answer);
      const repaired = guard.tidy(guard.masked.trim(), masked);
      return restore(guard.restore(before + repaired + after, { display }));
    };
    // Ephemeral media bindings are misses. Records of earlier versions still
    // apply, so reopening an older chat does not translate it again.
    const old = digest(dir + '\0' + text.trim());
    const legacy = (hash) => hash === old || hash === 'plain-v4:' + old;
    if (tx && body === text && (meta.replay || event)) {
      const whole = !inbound && !meta.plain && tx.state.archive.findLast(
        (p) => p.hash === 'display-v2:' + hash && (event ? p.event === event : meta.replay)
      );
      if (whole) return whole.target;
      const former = !inbound && !meta.plain && tx.state.archive.findLast(
        (p) => p.hash === 'display-v1:' + old && (event ? p.event === event : meta.replay)
      );
      const shown = former && earlierDisplay(former.target, guard.originals);
      if (shown) return text.replace(text.trim(), () => shown);
      const forwards = (p) => p.hash === forward || legacy(p.hash);
      const reverses = (p) => p.reverse === forward || legacy(p.reverse);
      const exact = (p) => forwards(p) || reverses(p);
      const pairs = tx.state.archive.concat(tx.state.pairs);
      const match =
        pairs.findLast((p) => event && p.event === event && exact(p)) ??
        (meta.replay ? pairs.findLast((p) => (!event && exact(p)) || reverses(p)) : undefined);
      if (match) {
        const back = reverses(match);
        const [from, to] = back ? [match.target, match.source] : [match.source, match.target];
        const current = back ? match.reverse === forward : match.hash === forward;
        const value = current ? to : rebind(from, to, text.trim());
        if (value !== undefined) return back ? value : render(value);
      }
    }
    const live = tx && !meta.replay;
    const bypass = !needsTranslation(prose(text, guard), inbound, modelLanguage);
    if (live && !tx.draft?.length) {
      if (follow) await follow.before(tx);
      else compact(tx.state, settings.context.maxChars);
    }
    if (live && inbound && notes) await notes.capture(tx);
    const transcript = tx?.draft || tx?.state.pairs;
    const role = inbound ? 'user' : 'assistant';
    if (bypass) {
      if (live) {
        transcript.push({ source, role, target: source, hash: forward, event, reverse: null });
        if (!tx.draft) tx.dirty = true;
      }
      return inbound || meta.user ? text : restore(guard.restore(guard.masked, { display }));
    }
    const history = live && prefix(tx.state, {
      inbound, notes: notes ? tx.state.notes : null, draft: tx.draft, maxChars: settings.context.maxChars, modelLanguage,
    });
    const language = live && !meta.user &&
      mentionsLanguage(inbound ? [...transcript, { role, source, target: '' }] : transcript);
    const piece = !inbound && meta.piece?.preview ? meta.piece : undefined;
    const stream = piece && {
      piece,
      previous: '',
      progress(answer) {
        if (body !== text) return;
        const raw = stream.previous + stream.joined(answer);
        piece.preview(() => {
          const stable = guard.stablePrefix(raw);
          return stable && before + stable;
        });
      },
    };
    let target, sent, result;
    try {
      const units = await translateUnits(source, lang, history, inbound, meta.signal, stream, restore, language);
      ({ target, sent } = units);
      result = render(target);
      if (units.failure) throw new PartialDisplayError(result, units.failure.reason);
    } catch (error) {
      // There is no reliable mapping from a translated prefix to source offsets.
      if (piece?.shown) throw new PartialDisplayError(piece.shown + '\n\n' + text, error.reason);
      throw error;
    }
    if (tx) {
      const record = {
        source,
        role,
        target,
        ...(sent.length === 1 && sent[0][0] === source ? {} : { sent }),
        hash: forward,
        event,
        reverse: inbound && source === text ? 'text-v5:' + digest('out\0' + target) : null,
      };
      if (live) transcript.push(record);
      else rememberReplay(tx.state, [record]);
      if (!live || !tx.draft) tx.dirty = true;
    }
    return result;
  }
  // Short separate texts, such as the options of a question, share a request.
  // Each result stays bound to its own field.
  async function translateFields(slots, dir, meta = {}, tx = null) {
    const values = slots.map((slot) => slot.text);
    if (dir === 'out') meta = { ...meta, plain: true };
    const one = async (i) => {
      try {
        values[i] = await run(slots[i].text, dir, tx, meta);
      } catch (error) {
        if (slots[i].own || error instanceof TranslationUnavailable) throw error;
      }
    };
    const short = [];
    const long = [];
    slots.forEach(({ text }, i) => {
      if (text.trim()) (/[\r\n]/.test(text) ? long : short).push(i);
    });
    if (short.length > 1) {
      try {
        const joined = await run(short.map((i) => slots[i].text.trim()).join('\n\n'), dir, tx, meta);
        const parts = joined.split(/\r?\n(?:\r?\n)?/);
        if (parts.length === short.length) {
          short.forEach((i, n) => (values[i] = slots[i].text.replace(slots[i].text.trim(), () => parts[n])));
          short.length = 0;
        }
      } catch (error) {
        if (short.some((i) => slots[i].own) || error instanceof TranslationUnavailable) throw error;
        short.length = 0;
      }
    }
    await pool([...short, ...long], tx ? 1 : 4, one);
    return values;
  }
  const translate = async (text, dir, meta = {}) => {
    if (typeof text !== 'string') throw new Error('invalid text');
    if (history)
      return history.use(meta.sessionId, async (tx) => {
        // An answer to a form belongs to the prompt that is still pending.
        if (tx && !meta.replay && (dir === 'out' || !tx.draft)) tx.draft = draftFor(meta.sessionId);
        const last = tx?.state.pairs.at(-1);
        const result = await run(text, dir, tx, meta);
        if (notes && tx && !tx.draft && dir === 'in' && !meta.replay && last !== tx.state.pairs.at(-1))
          notes.accepted(tx);
        return result;
      });
    const id = [dir, !!meta.user, !!meta.plain].join() + '\0' + text;
    if (cache.has(id)) return cache.get(id);
    if (pending.has(id)) return pending.get(id);
    const promise = run(text, dir, null, meta);
    // One caller that withdraws must not cancel the work of another.
    if (!meta.signal) pending.set(id, promise);
    try {
      const result = await promise;
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(id, result);
      return result;
    } finally {
      pending.delete(id);
    }
  };
  if (notes && settings.provider !== 'claude') translate.cwd = notes.cwd;
  if (history)
    translate.remember = (sessionId, eventId, source, display) =>
      history.use(sessionId, (tx) => {
        if (!tx || !source.trim()) return;
        if (source.search(media) >= 0 || display.search(media) >= 0) return;
        const hash = 'display-v2:' + digest('out\0' + source);
        const event = eventId ? digest(String(eventId)) : null;
        if (tx.state.archive.some((p) => p.hash === hash && p.event === event)) return;
        rememberReplay(tx.state, [{ role: 'assistant', hash, event, source: '', target: display }]);
        tx.dirty = true;
      }).catch(() => {});
  // Claude may assign its first session ID only after reading the first input.
  // Retain records locally until the adapter observes an unambiguous init.
  if (history)
    translate.stageInitial = () => {
      const pending = { state: { pairs: [], archive: [] } };
      return {
        async translate(text, meta) {
          const from = pending.state.pairs.length;
          const result = await run(text, 'in', pending, meta);
          for (const record of pending.state.pairs.slice(from)) owners.set(record, meta.prompt);
          return result;
        },
        get length() {
          return pending.state.pairs.length;
        },
        truncate: (length) => pending.state.pairs.splice(length),
        commit: (id) =>
          history.use(id, async (tx) => {
            if (!tx) return;
            if (follow) await follow.before(tx);
            if (pending.state.notes && !tx.state.notes) {
              tx.state.notes = pending.state.notes;
              tx.dirty = true;
            }
            if (pending.state.pairs.length && !activePrompts.has(id))
              activePrompts.set(id, pending.state.pairs);
          }),
      };
    };
  translate.fields = (slots, dir, meta = {}) =>
    history && meta.sessionId
      ? history.use(meta.sessionId, (tx) => {
          if (dir === 'out') tx.draft = draftFor(meta.sessionId);
          return translateFields(slots, dir, meta, tx);
        })
      : translateFields(slots, dir, meta);
  translate.atomic = (sessionId, fn, draft) =>
    history
      ? history.use(sessionId, async (tx) => {
          if (tx && draft) {
            if (activePrompts.has(sessionId)) throw Error('ACP prompt still pending');
            tx.draft = draft;
          }
          const result = await fn();
          if (tx && draft && settings.provider === 'antigravity') activePrompts.set(sessionId, draft);
          return result;
        })
      : fn();
  translate.settle = (sessionId, draft, accepted) =>
    history?.use(sessionId, (tx) => {
      if (activePrompts.get(sessionId) === draft) activePrompts.delete(sessionId);
      if (tx && accepted && draft.length) {
        for (const record of draft) tx.state.pairs.push(record);
        if (draft.some((p) => p.role === 'user')) notes?.accepted(tx);
        tx.dirty = true;
      }
    });
  // Claude's stream-json user envelopes have no RPC id. Stage each group in
  // memory and wait for the result that names its prompt before it is durable.
  if (history && settings.provider === 'claude') {
    translate.stageClaude = (id, fn, prompt) =>
      history.use(id, async (tx) => {
        if (!tx) return fn();
        // An answer to a question belongs to the turn that asked it.
        const answer = prompt === undefined && running.has(id);
        const draft = answer ? [] : [...(activePrompts.get(id) || [])];
        const before = draft.length;
        tx.draft = draft;
        const value = await fn();
        if (answer) {
          tx.state.pairs.push(...draft);
          if (draft.length) notes?.accepted(tx);
          tx.dirty ||= draft.length > 0;
          return value;
        }
        for (const record of draft.slice(before)) owners.set(record, prompt);
        if (draft.length) activePrompts.set(id, draft);
        return value;
      });
    // Without a list of prompts, a result settles everything before it. The
    // first reply that names its prompt settles it too, and the turn goes on.
    translate.endClaude = (id, accepted, prompts, ongoing) =>
      history.use(id, (tx) => {
        if (ongoing) running.add(id);
        else running.delete(id);
        const draft = activePrompts.get(id);
        if (!tx || !draft) return;
        const waits = (record) => prompts && owners.get(record) !== undefined && !prompts.includes(owners.get(record));
        const later = draft.filter(waits);
        const settled = draft.filter((record) => !waits(record));
        if (later.length) activePrompts.set(id, later);
        else activePrompts.delete(id);
        if (!accepted || !settled.length) return;
        tx.state.pairs.push(...settled);
        notes?.accepted(tx, new Set(settled.filter((p) => p.role === 'user').map((p) => owners.get(p))).size);
        tx.dirty = true;
      });
    // The CLI can announce another session than the launch arguments named.
    translate.moveClaude = (from, to) => {
      const draft = activePrompts.get(from);
      activePrompts.delete(from);
      if (draft && !activePrompts.has(to)) activePrompts.set(to, draft);
    };
  }
  if (follow)
    translate.compact = async (sessionId, event) => {
      // A broken local store must not drop a provider event or prevent a
      // private PostCompact acknowledgement. Never log the payload.
      try {
        await follow.notice(sessionId, event);
      } catch {
        process.stderr.write('t3-agent-translate: compaction notification could not be stored.\n');
      }
    };
  if (['codex', 'claude'].includes(settings.provider) && settings.suggestions === 'direct')
    translate.suggest = (id, signal) => suggest(history, id, request, signal);
  translate.clear = (id) => history?.clear(id);
  // Stop waiting for the service. Unfinished replies are shown as written.
  translate.abort = () => closing.abort();
  translate.close = () => {
    closing.abort();
    activePrompts.clear();
    running.clear();
    history?.close();
    usage?.close();
    usage = null;
  };
  return translate;
}
