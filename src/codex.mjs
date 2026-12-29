import { displaySentMessage, failedTool, t3Servers } from './sent-message.mjs';
import { paragraphEnd } from './chunks.mjs';
import { codexQuestions, displayFields, translateAnswer } from './questions.mjs';
import { translatePrompt } from './delegated.mjs';
import { evidenceOnly } from './envelope.mjs';
import { PartialDisplayError } from './protect.mjs';
import { createSuggestions, isSuggestion, offerable } from './suggestions.mjs';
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

function machineText(text) {
  return (
    evidenceOnly(text) ||
    /^\s*<(environment_context|INSTRUCTIONS)>[\s\S]*<\/\1>\s*$/.test(text) ||
    /^\s*# AGENTS\.md instructions[^\n]*\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>\s*$/.test(text)
  );
}

// Codex marks mentions in a text by their UTF-8 byte range. Find each of them
// again in the new text. One that is gone has nothing left to mark.
function rewrite(part, text) {
  if (Array.isArray(part.text_elements)) {
    const before = Buffer.from(part.text);
    const after = Buffer.from(text);
    let from = 0;
    part.text_elements = part.text_elements.flatMap((element) => {
      const { start, end } = element?.byteRange ?? {};
      if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return [element];
      const span = before.subarray(start, end);
      let at = after.indexOf(span, from);
      if (at < 0) at = after.indexOf(span);
      if (at < 0) return [];
      from = at + span.length;
      return [{ ...element, byteRange: { ...element.byteRange, start: at, end: from } }];
    });
  }
  part.text = text;
}

export function createCodex({ translate }) {
  const questions = new Map();
  const asyncQuestions = new Map();
  const asked = new Map();
  const displays = new Map();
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
    } catch (error) {
      return { ok: false, text: error instanceof PartialDisplayError ? error.display : text };
    }
  };
  // What the user sends in a turn: a failure returns the turn to them.
  const strict = async (text, sessionId) => {
    if (!text.trim()) return text;
    const value = await translate(text, 'in', { sessionId });
    if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid input translation');
    return value;
  };
  const key = (threadId, text) => JSON.stringify([threadId, text]);
  async function answerText(text, threadId, accepted) {
    const pending = asyncQuestions.get(threadId);
    if (!pending) return;
    const lines = text.split('\n\n');
    for (const [itemId, rows] of pending) {
      const titles = [...rows.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
      const match = (line) => titles.find((title) => line === title || line.startsWith(title + '\n'));
      if (!match(lines[0])) continue;
      const answers = [];
      for (const line of lines) {
        const title = match(line);
        const row = rows.get(title);
        if (!row) {
          answers.push(await strict(line, threadId));
          continue;
        }
        let answer = row.original;
        if (title.length < line.length) {
          const value = line.slice(title.length + 1);
          answer += '\n' + (row.choices.get(value) ?? (await strict(value, threadId)));
        }
        answers.push(answer);
      }
      accepted(() => pending.delete(itemId));
      return answers.join('\n\n');
    }
  }

  async function input(message, accepted = (save) => save()) {
    const { method, params: p, id } = message;
    if (method === undefined && questions.has(id)) {
      const { rows, threadId } = questions.get(id);
      questions.delete(id);
      for (const [question, value] of Object.entries(message.result?.answers ?? {})) {
        if (!Array.isArray(value?.answers)) continue;
        const choices = rows.get(question)?.choices;
        for (const [i, answer] of value.answers.entries())
          value.answers[i] = choices?.get(answer) ?? (await translateAnswer(answer, translate, threadId));
      }
      return message;
    }
    if (turns.has(method) && Array.isArray(p?.input)) {
      const changes = [];
      for (const part of p.input) {
        if (part?.type !== 'text' || typeof part.text !== 'string' || machineText(part.text)) continue;
        const text = await translatePrompt(part.text, async (raw) => {
          const answer = await answerText(raw, p.threadId, accepted);
          return answer ?? strict(raw, p.threadId);
        });
        if (text !== part.text) changes.push([part, text]);
      }
      for (const [part, text] of changes) {
        const original = part.text;
        accepted(() => boundedSet(sent, key(p.threadId, text), original));
        rewrite(part, text);
      }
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

  // The same questions return with the finished turn and with the history. Only
  // a live message still waits for an answer.
  async function showQuestions(it, threadId, replay) {
    if (it?.type !== 'agentMessage' || it.delivery !== 'async' || !Array.isArray(it.questions)) return;
    const k = key(threadId, it.id);
    const original = JSON.stringify(it.questions);
    if (asked.get(k)?.original === original) {
      it.questions = structuredClone(asked.get(k).shown);
      return;
    }
    const pending = asyncQuestions.get(threadId) ?? new Map();
    const taken = [...pending].flatMap(([id, rows]) => (id === it.id ? [] : [...rows.keys()]));
    const rows = await codexQuestions(it.questions, translate, threadId, true, taken);
    if (JSON.stringify(it.questions) !== original)
      boundedSet(asked, k, { original, shown: structuredClone(it.questions) });
    if (replay) return;
    boundedSet(pending, it.id, rows);
    boundedSet(asyncQuestions, threadId, pending);
  }

  const reports = new Map();
  async function itemText(text, threadId, id, replay) {
    const k = id && threadId ? key(threadId, id) : undefined;
    const cached = k && seenItems.get(k);
    if (cached?.text === text) return cached.display;
    const res = await safe(text, threadId, { replay, eventId: id });
    if (k && res.ok) boundedSet(seenItems, k, { text, display: res.text });
    return res.text;
  }

  async function item(it, threadId, replay = false) {
    if (chatTypes.has(it?.type) && typeof it.text === 'string' && it.text) {
      const text = it.text;
      it.text = await itemText(text, threadId, it.id, replay);
      if (it.type === 'agentMessage') boundedSet(reports, key(threadId, text), it.text);
    }
    if (it?.type === 'mcpToolCall' && it.tool === 'send_to_user' && t3Servers.has(it.server) &&
        it.result != null && !failedTool(it)) {
      [it.result] = await displaySentMessage([it.result], (text) => itemText(text, threadId, it.id, replay));
    }
    // T3 republishes the child's answer on the parent's wait item, even
    // after the turn's stream and delta caches have been cleared.
    if (it?.type === 'collabAgentToolCall' && !failedTool(it)) {
      for (const [child, state] of Object.entries(it.agentsStates ?? {})) {
        if (!['completed', 'running', 'pendingInit'].includes(state?.status) ||
            typeof state.message !== 'string' || !state.message.trim() || failedTool(state)) continue;
        const k = key(child, state.message);
        if (!reports.has(k)) boundedSet(reports, k, (await safe(state.message, child, { replay: true })).text);
        state.message = reports.get(k);
      }
    }
    if (it?.type === 'userMessage' && Array.isArray(it.content)) {
      for (const part of it.content) {
        if (part?.type !== 'text' || typeof part.text !== 'string') continue;
        const original = sent.get(key(threadId, part.text));
        if (original != null) rewrite(part, original);
        else if (!machineText(part.text) && !part.text.trimStart().startsWith('[T3 Code:'))
          rewrite(
            part,
            await translatePrompt(part.text, async (raw) => (await safe(raw, threadId, { replay: true, user: true })).text)
          );
      }
    }
  }

  async function past(it, threadId) {
    await showQuestions(it, threadId, true);
    await item(it, threadId, true);
  }

  async function output(message, piece) {
    const { method, params: p, result, id } = message;
    if (method === undefined && suggestions.delete(id) && typeof result?.text === 'string') {
      const suggestion = offerable(result.text) ? await safe(result.text) : null;
      result.text = suggestion?.ok ? suggestion.text : '';
      return message;
    }
    if (method === undefined && lookups.has(id)) {
      const ref = lookups.get(id);
      lookups.delete(id);
      const threadId = result?.thread?.id ?? (ref.method === 'thread/fork' ? undefined : ref.threadId);
      if (result && ref.method === 'thread/rollback') {
        asyncQuestions.delete(threadId);
        await translate.clear?.(threadId);
        for (const map of [sent, seenItems, asked, reports])
          for (const k of map.keys()) if (JSON.parse(k)[0] === threadId) map.delete(k);
      }
      const entries = ref.method === 'thread/turns/list' ? result?.data : result?.thread?.turns;
      const items = ref.method === 'thread/items/list' ? result?.data : [];
      if (Array.isArray(entries))
        for (const turn of entries) {
          if (Array.isArray(turn.items)) for (const it of turn.items) await past(it, threadId);
        }
      if (Array.isArray(items)) for (const it of items) await past(it, threadId);
    }
    if (!p) return message;
    if (method === 'item/tool/requestUserInput' && id != null && Array.isArray(p.questions)) {
      boundedSet(questions, id, {
        threadId: p.threadId,
        rows: await codexQuestions(p.questions, translate, p.threadId),
      });
      return message;
    }
    if (method === 'turn/plan/updated') {
      const fields = [[p, 'explanation']];
      if (Array.isArray(p.plan)) for (const step of p.plan) fields.push([step, 'step']);
      await displayFields(translate, fields, p.threadId);
      return message;
    }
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
    const turnKey = key(p.threadId, p.turnId ?? p.turn?.id);
    const displayed = displays.get(turnKey);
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
      if (!piece && !p.delta.includes('\n')) return null;
      const end = piece ? state.buffer.length : paragraphEnd(state.buffer);
      if (!end) return null;
      // A repeat can have different delta boundaries. Hold its matching
      // prefix until we can reuse the entire displayed answer or it diverges.
      if (displayed && method === 'item/agentMessage/delta' && !state.received) {
        if (displayed.has(state.buffer)) {
          state.received = state.buffer;
          state.buffer = '';
          state.rendered = displayed.get(state.received);
          p.delta = state.rendered;
          return message;
        }
        for (const original of displayed.keys()) if (original.startsWith(state.buffer)) return null;
      }
      const chunk = state.buffer.slice(0, end);
      state.buffer = state.buffer.slice(end);
      const res = await safe(chunk, p.threadId, {
        eventId: p.itemId + ':' + (state.received.length + chunk.length),
        ...(piece && { signal: piece.signal, piece }),
      });
      if (piece?.signal.aborted) return null;
      state.received += chunk;
      if (piece?.sentence && res.ok) res.text = res.text.replace(/(?<=[。！？]) +$/, '');
      p.delta = res.text;
      state.rendered += res.text;
      if (!res.ok) state.failed = true;
      return message;
    }
    if (method === 'item/completed' || method === 'item/started') {
      const it = p.item;
      await showQuestions(it, p.threadId);
      const k = JSON.stringify([p.threadId, p.turnId, it?.id]);
      const state = streams.get(k);
      if (method === 'item/completed') streams.delete(k);
      const original = it?.type === 'agentMessage' && p.turnId && typeof it.text === 'string' ? it.text : '';
      if (original && displayed?.has(original)) {
        it.text = displayed.get(original);
      } else if (
        state &&
        chatTypes.has(it?.type) &&
        typeof it.text === 'string' &&
        it.text.startsWith(state.received)
      ) {
        const text = it.text;
        const res = await safe(
          text.slice(state.received.length),
          p.threadId,
          { eventId: it.id }
        );
        it.text = state.rendered + res.text;
        if (it.id && p.threadId && !state.failed && res.ok) {
          boundedSet(seenItems, key(p.threadId, it.id), { text, display: it.text });
          if (state.received) await translate.remember?.(p.threadId, it.id, text, it.text);
        }
      } else await item(it, p.threadId, method === 'item/started');
      if (original && method === 'item/completed') {
        boundedSet(reports, key(p.threadId, original), it.text);
        const values = displayed ?? new Map();
        boundedSet(values, original, it.text);
        boundedSet(displays, turnKey, values, 32);
      }
    }
    if (method === 'turn/completed' || method === 'turn/started') {
      if (method === 'turn/completed') local.completed(p.threadId, p.turn);
      if (method === 'turn/completed')
        for (const [k, v] of streams) if (v.turn === p.turn?.id) streams.delete(k);
      if (Array.isArray(p.turn?.items))
        for (const it of p.turn.items) {
          await showQuestions(it, p.threadId, true);
          if (it?.type === 'agentMessage' && displayed?.has(it.text)) it.text = displayed.get(it.text);
          else await item(it, p.threadId, true);
        }
      if (method === 'turn/completed') displays.delete(turnKey);
    }
    return message;
  }
  return { input, output, close: local.close };
}
