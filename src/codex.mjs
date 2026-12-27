import { delegatedPrefix } from './delegated.mjs';
import { createSuggestions, isSuggestion } from './suggestions.mjs';
// Only known App Server chat fields are eligible for translation.
const turns = new Set(['turn/start', 'turn/steer']);
const history = new Set([
  'thread/read',
  'thread/resume',
  'thread/fork',
  'thread/rollback',
  'thread/turns/list',
  'thread/items/list',
]);
const deltas = new Set(['item/agentMessage/delta', 'item/plan/delta']);
const chatTypes = new Set(['agentMessage', 'plan']);

function boundedSet(map, key, value, limit = 128) {
  if (map.size >= limit && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, value);
}

function validate(part) {
  // Native skill and app references carry identifiers, not translatable prose.
  if (
    ['skill', 'mention'].includes(part?.type) &&
    typeof part.name === 'string' &&
    typeof part.path === 'string' &&
    Object.keys(part).every((k) => ['name', 'path', 'type'].includes(k)) &&
    !/\p{Script=Han}/u.test(part.name + part.path)
  )
    return false;
  if (
    part?.type !== 'text' ||
    typeof part.text !== 'string' ||
    part.text_elements?.length ||
    part.textElements?.length
  )
    throw new Error('Unsupported prompt content');
  // Machine frames belong to the harness. Never submit those for translation.
  if (/^\s*(?:<external_|<environment_context>|<INSTRUCTIONS>|# AGENTS\.md\b|\[T3 Code:)/i.test(part.text)) {
    if (/\p{Script=Han}/u.test(part.text)) throw new Error('Mixed machine context');
    return false;
  }
  return true;
}

export function createCodex({ translate, failureText }) {
  const sent = new Map();
  const lookups = new Map();
  const streams = new Map();
  const local = createSuggestions(translate);
  const suggestions = new Set();
  const seenItems = new Map();
  const compactedTurns = new Map();
  const safe = async (text, sessionId, meta) => {
    if (!text || !text.trim()) return { ok: true, text };
    try {
      const translated = await translate(text, 'out', { sessionId, ...meta });
      if (typeof translated !== 'string' || translated.trim().length === 0) {
        return { ok: false, text };
      }
      return { ok: true, text: translated };
    } catch {
      return { ok: false, text };
    }
  };
  const key = (threadId, text) => JSON.stringify([threadId, text]);
  async function input(message, accepted = (save) => save()) {
    const { method, params: p, id } = message;
    if (turns.has(method)) {
      if (!Array.isArray(p?.input) || p.input.length > 128) throw new Error('Unsupported input');
      const prefixes = p.input.map((part) =>
        p.turnTrigger === 'agent' && part?.type === 'text' && typeof part.text === 'string'
          ? delegatedPrefix(part.text)
          : ''
      );
      const mask = p.input.map((part, i) =>
        validate(prefixes[i] ? { ...part, text: part.text.slice(prefixes[i].length) } : part)
      );
      const sessionId = !p.turnTrigger || p.turnTrigger === 'user' ? p.threadId : undefined;
      const parts = [];
      for (let i = 0; i < p.input.length; i++) {
        const part = p.input[i];
        const prefix = prefixes[i];
        if (!mask[i]) {
          parts.push(part.text);
          continue;
        }
        const raw = part.text.slice(prefix.length);
        const translated = await translate(raw, 'in', { sessionId });
        if (typeof translated !== 'string' || (raw.trim().length > 0 && translated.trim().length === 0))
          throw new Error('Invalid input translation');
        parts.push(prefix + translated);
      }
      p.input.forEach((part, i) => {
        if (!mask[i]) return;
        if (parts[i] !== part.text) {
          const original = part.text;
          accepted(() => boundedSet(sent, key(p.threadId, parts[i]), original));
        }
        part.text = parts[i];
      });
    }
    // T3 samples composer suggestions separately from turns. Other samples
    // may be structured data and must remain byte-for-byte untouched.
    const localReply = local.input(message);
    if (localReply) return localReply;
    if (isSuggestion(message)) {
      if (suggestions.size >= 128) suggestions.delete(suggestions.values().next().value);
      suggestions.add(id);
    }
    if (history.has(method) && id != null) boundedSet(lookups, id, { method, threadId: p?.threadId }, 512);
    return message;
  }

  async function item(it, threadId, replay = false) {
    if (chatTypes.has(it?.type) && typeof it.text === 'string' && it.text) {
      const k = it.id && threadId ? key(threadId, it.id) : undefined;
      const cached = k && seenItems.get(k);
      const text = it.text;
      if (cached?.text === text) it.text = cached.display;
      else {
        const res = await safe(text, it.type === 'agentMessage' ? threadId : undefined, {
          replay,
          eventId: it.id,
        });
        it.text = res.text;
        if (k && res.ok) boundedSet(seenItems, k, { text, display: res.text });
      }
    }
    if (it?.type === 'userMessage' && Array.isArray(it.content)) {
      for (const part of it.content) {
        if (part?.type !== 'text' || typeof part.text !== 'string') continue;
        const original = sent.get(key(threadId, part.text));
        if (original != null) part.text = original;
        else if (!/^\s*(?:<external_|\[T3 Code:)/.test(part.text))
          part.text = (await safe(part.text, threadId, { replay: true })).text;
      }
    }
  }

  async function output(message) {
    const { method, params: p, result, id } = message;
    if (
      method === undefined &&
      suggestions.delete(id) &&
      typeof result?.text === 'string' &&
      result.text.trim()
    ) {
      const suggestion = await safe(result.text);
      result.text = suggestion.ok ? suggestion.text : '';
      return message;
    }
    if (method === undefined && lookups.has(id)) {
      const ref = lookups.get(id);
      lookups.delete(id);
      const threadId = result?.thread?.id ?? (ref.method === 'thread/fork' ? undefined : ref.threadId);
      if (result && ref.method === 'thread/rollback') {
        await translate.clear?.(threadId);
        for (const map of [sent, seenItems])
          for (const k of map.keys()) if (JSON.parse(k)[0] === threadId) map.delete(k);
      }
      const entries = ref.method === 'thread/turns/list' ? result?.data : result?.thread?.turns;
      const items = ref.method === 'thread/items/list' ? result?.data : [];
      if (Array.isArray(entries))
        for (const turn of entries) {
          if (Array.isArray(turn.items)) for (const it of turn.items) await item(it, threadId, true);
        }
      if (Array.isArray(items)) for (const it of items) await item(it, threadId, true);
    }
    if (!p) return message;
    // Neither an acknowledgement nor a history replay means compaction succeeded.
    if (
      method === 'item/completed' &&
      p.item?.type === 'contextCompaction' &&
      !p.error &&
      (p.item.status === undefined || p.item.status === 'completed')
    ) {
      if (p.turnId) boundedSet(compactedTurns, key(p.threadId, p.turnId), true);
      await translate.compact?.(p.threadId, { eventId: p.item.id ?? p.turnId, summary: p.item.summary });
      return message;
    }
    if (method === 'thread/compacted' && p.turnId && !compactedTurns.has(key(p.threadId, p.turnId))) {
      await translate.compact?.(p.threadId, { eventId: 'legacy:' + p.turnId, summary: p.summary });
      return message;
    }
    if (deltas.has(method)) {
      if (typeof p.delta !== 'string' || !p.itemId) return null;
      const k = JSON.stringify([p.threadId, p.turnId, p.itemId]);
      let state = streams.get(k);
      if (!state) {
        state = { turn: p.turnId, received: '', rendered: '', buffer: '' };
        boundedSet(streams, k, state, 64);
      }
      // Emit complete paragraphs. Never translate an unfinished code fence.
      if (state.received.length + state.buffer.length + p.delta.length > 64000) {
        state.overflow = true;
        return null;
      }
      if (state.overflow) return null;
      state.buffer += p.delta;
      if (!p.delta.includes('\n')) return null;
      const end = state.buffer.lastIndexOf('\n\n');
      if (end < 0) return null;
      const chunk = state.buffer.slice(0, end + 2);
      if ((chunk.match(/^(?: {0,3})(?:```|~~~)/gm) ?? []).length % 2 !== 0) return null;
      state.buffer = state.buffer.slice(end + 2);
      state.received += chunk;
      const res = await safe(chunk, method === 'item/agentMessage/delta' ? p.threadId : undefined, {
        eventId: p.itemId + ':' + state.received.length,
      });
      p.delta = res.text;
      state.rendered += res.text;
      if (!res.ok) state.failed = true;
      return message;
    }
    if (method === 'item/completed' || method === 'item/started') {
      const it = p.item;
      const k = JSON.stringify([p.threadId, p.turnId, it?.id]);
      const state = streams.get(k);
      if (method === 'item/completed') streams.delete(k);
      if (
        state &&
        chatTypes.has(it?.type) &&
        typeof it.text === 'string' &&
        it.text.startsWith(state.received)
      ) {
        const text = it.text;
        const res = await safe(
          text.slice(state.received.length),
          it.type === 'agentMessage' ? p.threadId : undefined,
          { eventId: it.id }
        );
        it.text = state.rendered + res.text;
        if (it.id && p.threadId && !state.failed && res.ok)
          boundedSet(seenItems, key(p.threadId, it.id), { text, display: it.text });
      } else await item(it, p.threadId, method === 'item/started');
    }
    if (method === 'turn/completed' || method === 'turn/started') {
      if (method === 'turn/completed') local.completed(p.threadId, p.turn);
      if (method === 'turn/completed')
        for (const [k, v] of streams) if (v.turn === p.turn?.id) streams.delete(k);
      if (Array.isArray(p.turn?.items)) for (const it of p.turn.items) await item(it, p.threadId, true);
    }
    return message;
  }
  return { input, output, close: local.close };
}
