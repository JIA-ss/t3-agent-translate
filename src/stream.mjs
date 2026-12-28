import { Batch } from './framing.mjs';

const fenceLine = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;
const item = /^( *)(?:[-*+]|\d+[.)])[ \t]+/;
const heading = /^ {0,3}#{1,6}[ \t]+/;
const quote = /^ {0,3}>/;

// In an open paragraph, wait for punctuation followed by another word.
// Unclosed markup makes the rest of this fragment unsafe to split.
function sentenceEnd(text) {
  let end = 0;
  const tokens = /\\[([]|`+|\$+|\*+|(?<!\w)_+|~~|\[|[.!?。！？][”’"')]*[ \t]+(?=\S)/g;
  for (let match; (match = tokens.exec(text)); ) {
    const mark = match[0];
    if (/^[.!?。！？]/.test(mark)) {
      if (!/\b(?:e\.g|i\.e|Dr|Mr|Mrs|Ms|etc)$/i.test(text.slice(0, match.index))) end = tokens.lastIndex;
      continue;
    }
    const close = { '[': ']', '\\(': '\\)', '\\[': '\\]' }[mark] ?? mark;
    const at = text.indexOf(close, tokens.lastIndex);
    if (at < 0) break;
    tokens.lastIndex = at + close.length;
    if (mark === '[' && text[tokens.lastIndex] === '(') {
      const last = text.indexOf(')', tokens.lastIndex);
      if (last < 0) break;
      tokens.lastIndex = last + 1;
    }
  }
  return end;
}

// The next line distinguishes a wrapped list item from a new sibling.
// Never send a partial table or code fence to the translator.
export function nextPiece(state, final = false) {
  const text = state.buffer;
  if (!text) return;
  // The full-text translator masks fences itself. At a barrier, batch
  // accumulated prose on both sides of a complete fence in one request.
  if (final && !state.fence) return { end: text.length };
  let end = 0, start = 0, indent, block = false;
  for (;;) {
    const newline = text.indexOf('\n', start);
    const line = text.slice(start, newline < 0 ? undefined : newline).replace(/\r$/, '');
    const fence = fenceLine.exec(line);
    if (state.fence) {
      if (newline < 0 && !final) break;
      end = newline < 0 ? text.length : newline + 1;
      if (fence?.[1].startsWith(state.fence) && !fence[2].trim()) {
        state.fence = '';
        return { end, code: true };
      }
      if (newline < 0) break;
      start = end;
      continue;
    }
    if (fence && (newline >= 0 || final) && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      if (start) return { end: start };
      state.fence = fence[1];
      // A bare opening delimiter would also match a closing delimiter.
      end = start = newline + 1;
      continue;
    }
    const list = item.exec(line);
    if (list && (indent === undefined || list[1].length <= indent)) {
      if (start) end = start;
      indent = list[1].length;
      block = true;
    } else if (heading.test(line) || quote.test(line)) {
      if (start && indent === undefined) end = start;
      block = true;
    } else if (line.includes('|')) block = true;
    if (newline < 0) break;
    if (!line.trim() && newline > 0) {
      end = newline + 1;
      block = false;
      indent = undefined;
    } else if (heading.test(line) && indent === undefined) end = newline + 1;
    start = newline + 1;
  }
  if (state.fence) return end ? { end, code: true } : undefined;

  if (!block && text.length - end >= 160) {
    const cut = sentenceEnd(text.slice(end));
    if (cut) return { end: end + cut, sentence: true };
  }
  if (end && !/^(?:yes|no|ok)[.!]?\s*$/i.test(text.slice(0, end))) return { end };
}

// Keep Markdown spans, Latin words and grapheme clusters intact.
const spans = /(`+)[^\n]*?\1|!?\[[^\]\n]*\]\((?:[^()\n]|\([^()]*\))*\)|(\*\*?|__?|~~)[^\n]+?\2|\$[^$\n]+\$|https?:\/\/\S+|[\w./-]+|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*|.\p{M}*/gsu;

function delta(provider, msg, adapter) {
  if (!msg) return;
  const p = msg.params;
  if (provider === 'codex' && ['item/agentMessage/delta', 'item/plan/delta'].includes(msg.method) && p?.itemId)
    return {
      key: [msg.method, p.threadId, p.turnId, p.itemId],
      text: p.delta,
      frame: (delta) => ({ ...msg, params: { ...p, delta } }),
    };
  const e = msg.event;
  if (provider === 'claude' && msg.type === 'stream_event' && e?.type === 'content_block_delta' && e.delta?.type === 'text_delta')
    return {
      key: [msg.session_id, msg.parent_tool_use_id, e.index],
      text: e.delta.text,
      frame: (text) => ({ ...msg, event: { ...e, delta: { ...e.delta, text } } }),
    };
  const u = p?.update;
  if (provider === 'antigravity' && msg.method === 'session/update' && u?.sessionUpdate === 'agent_message_chunk' &&
      u.content?.type === 'text' && !adapter.passthrough?.(msg))
    return {
      key: [p.sessionId, u.messageId],
      text: u.content.text,
      frame: (text) => ({ ...msg, params: { ...p, update: { ...u, content: { ...u.content, text } } } }),
    };
}

// Only adjacent deltas for the same item can overlap a translation. The
// worker takes the whole ready prefix each time it becomes free. Pacing the
// last checked answer can overlap the next request, never another emission.
export function streamOutput(provider, adapter) {
  let active, estimate;
  const fences = new Map();

  async function release(s, part, output, code) {
    const rows = output instanceof Batch ? output.messages : [output];
    const last = rows.at(-1);
    const shown = last && delta(provider, last, adapter)?.text;
    if (!shown || code || s.final || shown.length < 8) {
      if (output && !s.signal.aborted) await s.emit(output);
      return;
    }
    const units = shown.match(spans);
    const steps = Math.min(units.length, Math.max(2, Math.round((estimate ?? 850) / 50)));
    let from = 0;
    for (let i = 1; from < units.length && !s.signal.aborted; i++) {
      let to = s.final ? units.length : Math.ceil(units.length * i / steps);
      if (!from) while (to < units.length && !/[\p{L}\p{N}]/u.test(units[to - 1])) to++;
      if (to <= from) continue;
      const frame = part.frame(units.slice(from, to).join(''));
      await s.emit(!from && rows.length > 1 ? new Batch([...rows.slice(0, -1), frame]) : frame);
      from = to;
      if (from < units.length && !s.final && !s.signal.aborted) {
        const tick = Promise.withResolvers();
        s.wake = tick.resolve;
        const timer = setTimeout(s.wake, 50);
        await tick.promise;
        clearTimeout(timer);
        s.wake = null;
      }
    }
  }

  async function work(s) {
    while (!s.signal.aborted) {
      const piece = nextPiece(s, s.final);
      if (!piece) break;
      const part = s.part;
      const text = s.buffer.slice(0, piece.end);
      s.buffer = s.buffer.slice(piece.end);
      const start = performance.now();
      const request = new AbortController();
      piece.signal = AbortSignal.any([s.signal, request.signal]);
      s.pending = piece.code ? null : { start, request };
      const out = await adapter.output(part.frame(text), piece);
      s.pending = null;
      if (s.signal.aborted) break;
      if (request.signal.aborted && !out) {
        s.buffer = text + s.buffer;
        continue;
      }
      s.remember = piece.remember;
      if (!piece.code && out && text.trim()) {
        const elapsed = performance.now() - start;
        estimate = Math.min(3000, Math.max(100, (estimate ?? elapsed) * 0.2 + elapsed * 0.8));
      }
      await s.pacing;
      s.pacing = release(s, part, out, piece.code).catch((error) => { s.error = error; });
    }
    s.running = null;
  }

  function start(s) {
    if (s.running) return;
    s.running = Promise.resolve().then(() => work(s)).catch((error) => { s.error = error; });
  }

  async function flush(next) {
    const s = active;
    if (!s) return;
    // Direct callers without an asynchronous sink collect a single ACP
    // frame at each barrier. The adapter still owns its carried fence.
    if (!s.emit) {
      active = null;
      try {
        const out = await adapter.output(s.part.frame(s.buffer));
        const text = out?.params?.update?.content?.text;
        if (typeof text === 'string' && (!s.buffer.trim() || text.trim())) return out;
      } catch {
        // Preserve the original when the synchronous adapter fails.
      }
      return s.part.frame(s.buffer);
    }
    // These frames abandon an unfinished Claude answer.
    if (provider === 'claude' && !next?.parent_tool_use_id &&
        (next?.type === 'result' || ['message_start', 'message_stop'].includes(next?.event?.type)))
      s.buffer = '';
    s.final = true;
    // If the last token races a slow request, batch the still-unchecked
    // text with the tail. Await cancellation before making the final call.
    const terminal = next?.type === 'assistant' || next?.method === 'item/completed' ||
      next?.params?.update?.sessionUpdate === 'agent_message' || next?.result?.stopReason;
    if (terminal && s.pending && s.buffer.trim() && !s.fence) {
      const elapsed = performance.now() - s.pending.start;
      if (estimate ? estimate - elapsed > 200 : provider === 'claude' && elapsed > 250)
        s.pending.request.abort();
    }
    s.wake?.();
    start(s);
    await s.running;
    await s.pacing;
    if (!s.signal.aborted) await s.remember?.();
    if (s.fence && !s.signal.aborted) {
      if (fences.size >= 64) fences.delete(fences.keys().next().value);
      fences.set(s.key, s.fence);
    }
    if (active === s) active = null;
    if (s.error) throw s.error;
  }

  function cancel() {
    fences.clear();
    if (!active) return;
    active.controller.abort();
    active.wake?.();
    active = null;
  }

  async function output(msg, emit) {
    const part = delta(provider, msg, adapter);
    const key = typeof part?.text === 'string' && JSON.stringify(part.key);
    const preceding = active && active.key !== key ? await flush(msg) : null;
    const join = (frame) => preceding ? (frame ? new Batch([preceding, frame]) : preceding) : frame;
    if (!key) {
      if (provider === 'claude' && !msg?.parent_tool_use_id &&
          (msg?.type === 'result' || msg?.event?.type === 'message_start')) fences.clear();
      return join(await adapter.output(msg));
    }
    if (!active) {
      const controller = new AbortController();
      const buffer = adapter.takeInitial?.(msg) ?? '';
      active = { key, buffer, fence: fences.get(key), controller, signal: controller.signal, emit };
      fences.delete(key);
    }
    const s = active;
    s.part = part;
    s.buffer += part.text;
    if (!emit) return join(s.buffer.length > 32000 || s.buffer.endsWith('\n\n') ? await flush() : null);
    // Skip rescanning an unfinished long word on each character.
    if (!s.running && (s.buffer.length < 256 || /[\s.!?。！？#>|*+\-]/.test(part.text) ||
        /[.!?。！？][ \t]+$/.test(s.buffer.slice(-16, -part.text.length))))
      start(s);
    if (s.buffer.length >= 64000) {
      await s.running;
      if (s.buffer.length >= 64000) await flush();
    }
    return null;
  }
  return { output, flush, cancel };
}
