import { suggest } from './suggestions.mjs';
import { openUsage } from './usage.mjs';
import { createCompaction } from './compaction.mjs';
import { createHistory, compact, prefix, digest, rememberReplay } from './history.mjs';
import { protect, separateMedia, media, rebind, earlierDisplay, PartialDisplayError } from './protect.mjs';
import { commandPrefix, splitEnvelope } from './envelope.mjs';
import { translateSection } from './delegated.mjs';
import { splitCitations } from './citations.mjs';
import { standalone, finalRequest } from './rules.mjs';
import { splitUnits, needsTranslation, pool } from './units.mjs';
import { languages } from './config.mjs';

// The service answered, but this answer cannot be used. Another request may be.
class BadAnswer extends Error {}
const decoder = new TextDecoder('utf-8', { fatal: true });
// Distinguish an unavailable service from a malformed input or translation.
// Never include request text, credentials or raw network errors in a reply.
// `reason` names a fault that only the user can remove.
export class TranslationUnavailable extends Error {
  constructor(reason) {
    super('translator unavailable');
    this.reason = reason;
  }
}
const accountFaults = { 401: 'access', 402: 'balance', 403: 'access' };

export const failureText = '【译文暂不可用，请稍后重试】';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function readReply(response, observe) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    // These refusals apply to the request, not the translation account.
    if ([400, 413, 422].includes(response.status)) throw new BadAnswer('refused by service');
    const error = new TranslationUnavailable(accountFaults[response.status]);
    error.permanent = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status);
    throw error;
  }
  const chunks = [];
  let total = 0;
  for await (const part of response.body) {
    total += part.byteLength;
    if (total > 512 * 1024) throw new Error('response too large');
    chunks.push(part);
  }
  const body = JSON.parse(decoder.decode(Buffer.concat(chunks)));
  observe(body.usage);
  const choice = body.choices?.[0];
  if (
    choice?.finish_reason !== 'stop' ||
    typeof choice.message?.content !== 'string' ||
    !choice.message.content.trim()
  )
    throw new BadAnswer('incomplete translation');
  return choice.message.content;
}

export function makeTranslator(settings, fetchImpl = fetch) {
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
  let outageUntil = 0;
  const closing = new AbortController();
  async function request(messages, options, kind = 'summary', signal) {
    const chat = kind === 'input' || kind === 'output';
    for (let attempt = 0; ; attempt++) {
      try {
        const content = await requestOnce(messages, options, kind, signal);
        outageUntil = 0;
        return chat ? content : content.trim();
      } catch (error) {
        if (!chat || error instanceof BadAnswer) throw error;
        if (closing.signal.aborted || signal?.aborted) throw new TranslationUnavailable();
        if (attempt || error.permanent || Date.now() < outageUntil) {
          outageUntil = Date.now() + 20000;
          throw new TranslationUnavailable(error.reason);
        }
        await wait(300);
      }
    }
  }
  async function requestOnce(messages, options, kind, signal) {
    let metering,
      ok = false;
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
            : Math.min(60000, timeoutMs + messages.at(-1).content.length * 4)
      );
      ok = true;
      return content;
    } finally {
      try {
        usage?.record({
          provider: settings.provider,
          kind,
          elapsedMs: performance.now() - start,
          ok,
          usage: metering,
        });
      } catch {
        process.stderr.write('t3-agent-translate: could not record aggregate usage.\n');
      }
    }
  }
  async function send(messages, options, observe, signal, deadline) {
    const body = {
      model,
      stream: false,
      ...(deepseek ? { thinking: { type: 'disabled' } } : {}),
      messages,
      ...options,
    };
    const result = await readReply(
      await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
        redirect: 'error',
        body: JSON.stringify(body),
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(deadline), ...(signal ? [signal] : [])]),
      }),
      observe
    );
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(result)) throw new BadAnswer('unsafe translation');
    return result;
  }
  // Store the exact exchanges, before any display repairs. With context each
  // part extends the last answer. Independent requests can run in parallel.
  async function translateUnits(source, lang, history, inbound, signal) {
    const units = splitUnits(source);
    const sent = [];
    const messages = history || [{ role: 'system', content: standalone(lang) }];
    let failure;
    await pool(units, history ? 1 : 4, async (part, i) => {
      if (!part.trim()) return;
      signal?.throwIfAborted();
      const user = { role: 'user', content: history ? finalRequest(lang, part) : part };
      try {
        const answer = await request([...messages, user], undefined, inbound ? 'input' : 'output', signal);
        sent[i] = [part, answer];
        if (history) messages.push(user, { role: 'assistant', content: answer });
      } catch (error) {
        if (inbound) throw error;
        failure ??= error;
      }
    });
    signal?.throwIfAborted();
    if (failure && !sent.length) throw failure;
    const target = units.map((part, i) => sent[i]?.[1] ?? part).join('');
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
      const head = await gap(cited.head);
      const values = await translateFields(cited.slots, dir, meta, tx);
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
    const render = (answer) => {
      if (inbound) return restore(answer);
      const masked = guard.hide(guard.masked, answer);
      const repaired = guard.tidy(guard.masked.trim(), masked);
      const before = guard.masked.slice(0, guard.masked.length - guard.masked.trimStart().length);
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
    // A code block can be the entire message. Standalone inline literals
    // still need no translation.
    const prose = /\p{L}/u.test(guard.prose) ? guard.prose : text.replace(media, '').replace(/(?<!`)`[^`\n]+`(?!`)/g, '');
    const bypass = !needsTranslation(prose, inbound, modelLanguage);
    if (live && !tx.draft?.length) {
      if (follow) await follow.before(tx);
      else compact(tx.state, settings.context.maxChars);
    }
    const transcript = tx?.draft || tx?.state.pairs;
    const role = inbound ? 'user' : 'assistant';
    if (bypass) {
      if (live) {
        transcript.push({ source, role, target: source, hash: forward, event, reverse: null });
        if (!tx.draft) tx.dirty = true;
      }
      return inbound || meta.user ? text : restore(guard.restore(guard.masked, { display }));
    }
    const history = live && prefix(tx.state, { draft: tx.draft, maxChars: settings.context.maxChars, modelLanguage });
    const { target, sent, failure } = await translateUnits(source, lang, history, inbound, meta.signal);
    const result = render(target);
    if (failure) throw new PartialDisplayError(result, failure.reason);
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
      return history.use(meta.sessionId, (tx) => {
        // An answer to a form belongs to the prompt that is still pending.
        if (tx && !meta.replay && (dir === 'out' || !tx.draft)) tx.draft = draftFor(meta.sessionId);
        return run(text, dir, tx, meta);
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
  };
  return translate;
}
