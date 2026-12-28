import { suggest } from './suggestions.mjs';
import { openUsage } from './usage.mjs';
import { createCompaction } from './compaction.mjs';
import { createHistory, compact, prefix, digest, rememberReplay } from './history.mjs';
import { protect, hasCredential, PartialDisplayError } from './protect.mjs';
import { commandPrefix, splitEnvelope } from './envelope.mjs';
import { splitCitations } from './citations.mjs';
import { standalone, finalRequest } from './rules.mjs';
import { splitUnits, needsTranslation, englishMessage, untranslated, pool } from './units.mjs';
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
// One batch stays small enough to finish quickly. Batches run in parallel.
const batchChars = 5000;
const batchUnits = 24;
const secrets =
  /(?:\bBearer\s+\S{8,}|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|-----BEGIN [^-]*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?token|password|secret)\b\s*[:=]\s*["']?[^\s"']{5,})/iu;

async function readReply(response, observe) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    // The service refuses this text, not this account. Smaller parts may pass.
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
      ? createCompaction({ history, settings, request, secrets })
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
      if (kind === 'summary' && secrets.test(content)) throw Error('invalid summary');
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
  // Translate masked text unit by unit. Returns the masked translation of every
  // unit, or null for units without a usable one.
  async function translateUnits(units, { inbound, lang, context, guard, signal, needed, streaming, fields }) {
    const kind = inbound ? 'input' : 'output';
    const pending = [...units.keys()].filter((i) => needed(units[i].core));
    const done = units.map((unit) => unit.core);
    for (const i of pending) done[i] = null;
    let outage, reason;
    const alone = (source) => [
      { role: 'system', content: standalone(lang) },
      { role: 'user', content: source },
    ];
    const direct = units.map((unit) => guard.show(unit.core));
    // Keep raw answers for the next request. Only the local copy gets T3
    // formatting and bindings for the literals that actually came back.
    async function accept(i, core, answer) {
      const read = (raw) => {
        const value = guard.tidy(core, guard.hide(core, raw));
        return { raw, value, language: untranslated(core, value, { inbound, modelLanguage }) };
      };
      try {
        let best = read(answer);
        if (best.language) {
          try {
            const retry = read(await request(alone(guard.show(core)), undefined, kind, signal));
            if (!retry.language || best.language === 'blocked' ||
                (!inbound && best.language === 'untranslated' && retry.language === 'partial')) best = retry;
          } catch (error) {
            if (best.language === 'blocked') throw error;
          }
          if (best.language === 'blocked') throw new BadAnswer('untranslated input');
        }
        done[i] = best.value;
        return best.raw;
      } catch (error) {
        if (error instanceof TranslationUnavailable) outage = error;
        else reason = error.message;
      }
    }
    const batches = [];
    let size = Infinity;
    for (const i of pending) {
      if (size + direct[i].length > batchChars || batches.at(-1).length >= batchUnits) {
        batches.push([]);
        size = 0;
      }
      batches.at(-1).push(i);
      size += direct[i].length + 2;
    }
    const exchanges = [];
    const workers = streaming || batches.length === 1 ? 4 : 1;
    const earlier = [];
    await pool(batches, streaming ? 1 : 4, async (batch, index) => {
      signal?.throwIfAborted();
      const source = batch.map((i) => direct[i]).join('\n\n');
      const messages = context ? context(source, earlier) : alone(source);
      let answer;
      try {
        answer = await request(messages, undefined, kind, signal);
      } catch (error) {
        if (error instanceof TranslationUnavailable) {
          outage = error;
          return;
        }
        reason = error.message;
        if (batch.length === 1 || reason !== 'refused by service') return;
      }
      // Retain the exact separators, even CRLF and spaces, in the prefix.
      const adjacent = !fields && batch.at(-1) - batch[0] + 1 === batch.length;
      let parts = batch.length === 1 ? [answer] : answer?.split(/(\r?\n[ \t]*(?:\r?\n[ \t]*)+)/);
      // Single-line labels or paragraphs separated by local code can also
      // be aligned when the translator left one newline between each.
      if (batch.length > 1 && answer && !adjacent && parts.length === 1 && batch.every((i) => !direct[i].includes('\n')))
        parts = answer.split(/(\r?\n)/);
      if (parts?.length === batch.length * 2 - 1 && parts[0].trim() && parts.at(-1).trim()) {
        await pool(batch, workers, async (i, n) => {
          parts[n * 2] = await accept(i, units[i].core, parts[n * 2]);
        });
        exchanges[index] = [[source, parts.join('')]];
      } else if (answer && adjacent) {
        // Adjacent prose can be shown as a single translation. Keep only
        // the whitespace outside it, without guessing new break positions.
        const first = batch[0];
        const core = batch.map((i) => units[i].core).join('\n\n');
        const raw = await accept(first, core, answer);
        if (raw === undefined) return;
        units[first].after = units[batch.at(-1)].after;
        for (const i of batch.slice(1)) {
          units[i].before = units[i].after = '';
          done[i] = '';
        }
        exchanges[index] = [[source, raw]];
      } else {
        // A local block, untranslated paragraph or form field needs an
        // unambiguous boundary. Request each unit separately just once.
        const singles = [];
        exchanges[index] = singles;
        await pool(batch, workers, async (i, n) => {
          try {
            const raw = await request(alone(direct[i]), undefined, kind, signal);
            singles[n] = [direct[i], await accept(i, units[i].core, raw)];
          } catch (error) {
            if (error instanceof TranslationUnavailable) outage = error;
            else reason = error.message;
          }
        });
      }
      if (streaming && batch.every((i) => done[i] !== null)) {
        for (const [source, raw] of exchanges[index]) {
          if (!hasCredential(raw))
            earlier.push({ role: 'user', content: finalRequest(lang, source) }, { role: 'assistant', content: raw });
        }
      }
    });
    return { done, outage, reason, attempted: pending.length, sent: exchanges.flat() };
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
    const envelope = typed ? splitEnvelope(text) : null;
    if (envelope) return envelope((part) => run(part, dir, tx, meta), (slots) => translateFields(slots, dir, meta, tx));
    const cited = inbound ? splitCitations(text) : null;
    if (cited) {
      const head = await run(cited.head, dir, tx, meta);
      const values = await translateFields(cited.slots, dir, meta, tx);
      return head + cited.render(values) + (await run(cited.tail, dir, tx, meta));
    }
    const guard = protect(text);
    const { masked, prose, show, restore, originals } = guard;
    const lang = inbound ? languages[modelLanguage] : 'Simplified Chinese';
    const format = (value) =>
      masked.slice(0, masked.length - masked.trimStart().length) + value + masked.slice(masked.trimEnd().length);
    const hash = digest(dir + '\0' + text.trim());
    // Version both directions so older readers never bind visible literals as keys.
    const version = originals.length ? 'plain-v4:' : '';
    const forward = version + hash;
    const event = meta.eventId ? digest(String(meta.eventId)) : null;
    if (tx && (meta.replay || event)) {
      // Whole streamed replies live only in the archive. Rebind protected
      // spans from this exact source instead of storing them a second time.
      const displayKey = 'display-v1:' + hash;
      const whole = !inbound && !meta.plain && tx.state.archive.findLast(
        (p) => p.hash === displayKey && (event ? p.event === event : meta.replay)
      );
      if (whole) {
        try {
          const parts = JSON.parse(whole.target);
          return format(parts.map((part) => typeof part === 'number' ? originals[part].literal : part).join(''));
        } catch {
          // Ignore corrupt or incompatible local entries.
        }
      }
      const reverseOf = (p) => p.reverse === 'plain-v4:' + hash || p.reverse === hash;
      const exact = (p) => p.hash === forward || p.hash === 'keyed-v3:' + hash || reverseOf(p);
      const pairs = tx.state.archive.concat(tx.state.pairs);
      const match =
        pairs.findLast((p) => event && p.event === event && exact(p)) ??
        (meta.replay ? pairs.findLast((p) => (!event && exact(p)) || reverseOf(p)) : undefined);
      if (match) {
        const reverse = reverseOf(match);
        const reference = reverse ? match.target : match.source;
        const template = reverse ? match.source : match.target;
        try {
          if (!match.hash.startsWith('keyed-v3:'))
            return format(restore(guard.replay(reference, template), { display: !reverse && display }));
          return format(restore(template, { reference, display: !reverse && display }));
        } catch {
          // A translated echo can tokenize differently on the way back.
          // Treat it as a miss rather than guessing a new binding.
        }
      }
    }
    if (!/\p{L}/u.test(prose)) return text;
    const live = tx && !meta.replay;
    const blocks = new Set(originals.filter((entry) => entry.block).map((entry) => entry.key));
    const units = splitUnits(masked.trim(), undefined, blocks);
    const inEnglish = inbound && englishMessage(prose);
    const needed = (core) => needsTranslation(core, inbound, modelLanguage, inEnglish);
    const bypass = !units.some((unit) => needed(unit.core));
    // A reply can already be Chinese. What the user typed stays as it is.
    const untranslated = () => (inbound || meta.user ? text : format(restore(masked.trim(), { reference: masked.trim(), display })));
    if (bypass && !live) return untranslated();
    if (live && !tx.draft?.length) {
      if (follow) await follow.before(tx);
      else compact(tx.state, settings.context.maxChars);
    }
    const transcript = tx?.draft || tx?.state.pairs;
    const source = show(masked.trim());
    const role = inbound ? 'user' : 'assistant';
    // Already translated chat still provides useful context for later turns.
    if (bypass) {
      transcript.push({ source, role, target: source, hash: forward, event, reverse: null });
      if (!tx.draft) tx.dirty = true;
      return untranslated();
    }
    let context;
    if (live) {
      // Pending replies can refer to this input, but never expose an
      // unacknowledged turn to another request or to durable storage.
      const history = prefix(tx.state, { draft: tx.draft, maxChars: settings.context.maxChars, modelLanguage });
      context = (part, earlier) => [...history, ...earlier, { role: 'user', content: finalRequest(lang, part) }];
    }
    const { done, outage, reason, attempted, sent } = await translateUnits(units, {
      inbound,
      lang,
      context,
      guard,
      fields: meta.fields,
      streaming: !inbound && !!meta.signal,
      signal: meta.signal,
      needed,
    });
    meta.signal?.throwIfAborted();
    const missing = done.filter((value) => value === null).length;
    const join = (values) => units.map((unit, i) => unit.before + values[i] + unit.after).join('');
    if (missing) {
      if (outage && (inbound || missing === attempted)) throw outage;
      if (inbound || missing === attempted) throw new Error(reason ?? 'incomplete translation');
      const visible = join(done.map((value, i) => value ?? units[i].core));
      throw new PartialDisplayError(format(restore(visible, { display })), outage?.reason);
    }
    const result = join(done);
    const translated = restore(result);
    // Do not retain credential-shaped text introduced by the translator.
    if (tx && !hasCredential(result) && !sent.some(([, raw]) => hasCredential(raw))) {
      const target = show(result);
      const record = {
        source,
        role,
        target,
        ...(sent.length === 1 && sent[0][0] === source && sent[0][1] === target ? {} : { sent }),
        hash: forward,
        event,
        reverse: inbound ? version + digest('out\0' + translated) : null,
      };
      if (live) transcript.push(record);
      else rememberReplay(tx.state, [record]);
      if (!live || !tx.draft) tx.dirty = true;
    }
    return inbound ? format(translated) : format(restore(result, { display }));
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
        const joined = await run(short.map((i) => slots[i].text.trim()).join('\n\n'), dir, tx, { ...meta, fields: true });
        const parts = joined.split('\n\n');
        if (parts.length === short.length) {
          short.forEach((i, n) => (values[i] = slots[i].text.replace(slots[i].text.trim(), () => parts[n])));
          short.length = 0;
        }
      } catch (error) {
        // Only an ambiguous split needs individual requests. A failed
        // language retry or missing credential must not start another round.
        if (short.some((i) => slots[i].own) || error instanceof TranslationUnavailable) throw error;
        short.length = 0;
      }
    }
    await pool([...short, ...long], 4, one);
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
        const hash = 'display-v1:' + digest('out\0' + source.trim());
        const event = eventId ? digest(String(eventId)) : null;
        if (tx.state.archive.some((p) => p.hash === hash && p.event === event)) return;
        const parts = [];
        let rest = display.trim();
        // Hidden blocks stay local to the caller, including fenced code,
        // credentials and embedded media. Save only their source positions.
        for (const [i, entry] of protect(source).originals.entries()) {
          if (!entry.hidden) continue;
          const at = rest.indexOf(entry.literal);
          if (at < 0) return;
          parts.push(rest.slice(0, at), i);
          rest = rest.slice(at + entry.literal.length);
        }
        parts.push(rest);
        if (parts.some((part) => typeof part === 'string' && hasCredential(part))) return;
        const target = JSON.stringify(parts);
        rememberReplay(tx.state, [{ role: 'assistant', hash, event, source: '', target }]);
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
