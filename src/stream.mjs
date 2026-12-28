import { Batch } from './framing.mjs';

const fenceLine = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;
export function openFence(text, open) {
  for (const line of text.split('\n')) {
    const fence = fenceLine.exec(line.trimEnd());
    if (!fence) continue;
    if (open) {
      if (fence[1].startsWith(open) && !fence[2].trim()) open = null;
    } else if (fence[1][0] === '~' || !fence[2].includes('`')) open = fence[1];
  }
  return open;
}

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
  if (final) return { end: text.length };
  let end = 0, start = 0, indent, block = false, open, opened;
  for (;;) {
    const newline = text.indexOf('\n', start);
    const line = text.slice(start, newline < 0 ? undefined : newline).replace(/\r$/, '');
    const fence = fenceLine.exec(line);
    if (open || (fence && (fence[1][0] === '~' || !fence[2].includes('`')))) {
      if (!open) {
        open = fence[1];
        opened = start;
      }
      else if (newline >= 0 && fence?.[1].startsWith(open) && !fence[2].trim()) {
        open = null;
        end = newline + 1;
      }
      if (newline < 0) break;
      start = newline + 1;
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
  // Wait for the closing line of a fence, but never hold finished prose
  // before it: a long block can take many seconds to arrive.
  if (open) return text.slice(0, opened).trim() ? { end: opened } : undefined;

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
// last answer can overlap the next request, never another emission.
export function streamOutput(provider, adapter) {
  let active, estimate;
  const suspended = new Map();

  // Only one writer may be waiting on downstream backpressure. While busy,
  // coalesce incoming tokens by taking the latest prefix at the next step.
  function pace(s, promise) {
    s.pacing = Promise.resolve(promise).catch((error) => { s.error = error; }).finally(() => { s.pacing = null; });
  }

  async function release(s, part, output, piece) {
    const rows = output instanceof Batch ? output.messages : [output];
    const last = rows.at(-1);
    const shown = last && delta(provider, last, adapter)?.text;
    if (!shown) {
      if (output && !s.signal.aborted) await s.emit(output, s.signal);
      return;
    }
    const sent = piece.shown ? (piece.lead ?? '') + piece.shown : '';
    const rest = shown.slice(sent.length);
    if (!rest) return;
    const code = /`{3}|~{3}/.test(shown);
    const units = code ? rest.split(/(?<=\n)/) : rest.match(spans);
    let steps = Math.min(units.length, Math.max(2, Math.round((estimate ?? 850) / 50)));
    let from = 0;
    while (from < units.length && !s.signal.aborted) {
      const delay = s.next - performance.now();
      if (delay > 0 && !s.drain) {
        const tick = Promise.withResolvers();
        s.wake = tick.resolve;
        const timer = setTimeout(s.wake, delay);
        await tick.promise;
        clearTimeout(timer);
        s.wake = null;
        if (s.signal.aborted) break;
      }
      if (s.final) steps = Math.min(steps, 7, Math.max(2, Math.ceil(units.length / 3)));
      if (s.drain || (!code && rest.length < 8 && !s.final)) steps = 1;
      let to = from + Math.ceil((units.length - from) / steps--);
      if (!from && !code) while (to < units.length && !/[\p{L}\p{N}]/u.test(units[to - 1])) to++;
      const frame = part.frame(units.slice(from, to).join(''));
      s.next = performance.now() + 50;
      await s.emit(!from && rows.length > 1 ? new Batch([...rows.slice(0, -1), frame]) : frame, s.signal);
      from = to;
    }
  }

  async function work(s) {
    while (!s.signal.aborted) {
      const piece = nextPiece(s, s.final);
      if (!piece) break;
      const part = s.part;
      const text = s.buffer.slice(0, piece.end);
      s.buffer = s.buffer.slice(piece.end);
      s.scanned = Math.max(0, (s.scanned ?? 0) - piece.end);
      const start = performance.now();
      const request = new AbortController();
      piece.signal = AbortSignal.any([s.signal, request.signal]);
      s.pending = { start, request, piece };
      let timer, latest;
      piece.preview = (read) => {
        if (piece.signal.aborted) return;
        // Flush a burst even if the next network packet takes a long time.
        // Never leave a preview scheduled across a retry of an unseen piece.
        const delay = s.next - performance.now();
        if (delay > 0 && piece.shown) {
          latest = read;
          timer ??= setTimeout(() => {
            timer = null;
            piece.preview(latest);
          }, delay);
          return;
        }
        if (s.pacing || delay > 0) return;
        const prefix = read();
        const from = piece.shown?.length ?? 0;
        if (prefix.length <= from) return;
        const delta = (from ? '' : piece.lead ?? '') + prefix.slice(from);
        piece.shown = prefix;
        s.next = performance.now() + 50;
        pace(s, s.emit(part.frame(delta), s.signal));
      };
      let out;
      try {
        out = await adapter.output(part.frame(text), piece);
      } finally {
        clearTimeout(timer);
      }
      s.pending = null;
      if (s.signal.aborted) break;
      if (request.signal.aborted && !out) {
        s.buffer = text + s.buffer;
        continue;
      }
      s.remember = piece.remember;
      if (out && text.trim()) {
        const elapsed = performance.now() - start;
        estimate = Math.min(3000, Math.max(100, (estimate ?? elapsed) * 0.2 + elapsed * 0.8));
      }
      if (s.final && s.pacing) {
        s.drain = true;
        s.wake?.();
      }
      await s.pacing;
      s.drain = false;
      pace(s, release(s, part, out, piece));
    }
    s.running = null;
  }

  function start(s) {
    if (s.running) return;
    s.running = Promise.resolve().then(() => work(s)).catch((error) => { s.error = error; });
  }

  async function flush() {
    // At EOF, drain even an unterminated final block for every item.
    const frames = [];
    for (const stream of [...suspended.values(), active]) {
      active = stream;
      const out = await finish();
      if (out) frames.push(out);
    }
    suspended.clear();
    return frames.length > 1 ? new Batch(frames) : frames[0];
  }

  async function finish(next) {
    const s = active;
    if (!s) return;
    // A tool or status event can interrupt a fence between deltas.
    const terminal = next?.type === 'assistant' || next?.method === 'item/completed' ||
      next?.params?.update?.sessionUpdate === 'agent_message' || next?.result?.stopReason ||
      next?.type === 'result' || ['content_block_stop', 'message_stop', 'message_start'].includes(next?.event?.type);
    if (next && !terminal && openFence(s.buffer)) {
      await s.running;
      await s.pacing;
      if (delta(provider, next, adapter)) {
        if (suspended.size >= 64) suspended.delete(suspended.keys().next().value);
        suspended.set(s.key, s);
        active = null;
      }
      return;
    }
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
    // If the last token races a slow request, batch the still-unseen
    // text with the tail. Await cancellation before making the final call.
    if (terminal && s.pending && !s.pending.piece.shown && s.buffer.trim()) {
      const elapsed = performance.now() - s.pending.start;
      if (estimate ? estimate - elapsed > 200 : provider === 'claude' && elapsed > 250)
        s.pending.request.abort();
    }
    if (next && !terminal) s.drain = true;
    if (s.drain) s.wake?.();
    start(s);
    await s.running;
    await s.pacing;
    if (!s.signal.aborted) await s.remember?.();
    if (active === s) active = null;
    if (s.error) throw s.error;
  }

  function cancel() {
    suspended.clear();
    if (!active) return;
    active.controller.abort();
    active.wake?.();
    active = null;
  }

  async function output(msg, emit) {
    const part = delta(provider, msg, adapter);
    const key = typeof part?.text === 'string' && JSON.stringify(part.key);
    const preceding = active && active.key !== key ? await finish(msg) : null;
    const join = (frame) => preceding ? (frame ? new Batch([preceding, frame]) : preceding) : frame;
    if (!key) return join(await adapter.output(msg));
    if (!active && suspended.has(key)) {
      active = suspended.get(key);
      suspended.delete(key);
    }
    if (!active) {
      const controller = new AbortController();
      const buffer = adapter.takeInitial?.(msg) ?? '';
      active = { key, buffer, controller, signal: controller.signal, emit, next: 0 };
    }
    const s = active;
    s.part = part;
    s.buffer += part.text;
    // Scan completed lines once. A long open fence can span thousands of
    // deltas and must survive both size-based drains and intervening tools.
    if (part.text.includes('\n')) {
      const end = s.buffer.lastIndexOf('\n') + 1;
      const before = s.open;
      s.open = openFence(s.buffer.slice(s.scanned ?? 0, end), s.open);
      s.scanned = end;
      if (s.open && !before && emit && !s.running) start(s);
    }
    if (s.open) return join(null);
    if (!emit) return join(s.buffer.length > 32000 || s.buffer.endsWith('\n\n') ? await finish() : null);
    // Skip rescanning an unfinished long word on each character.
    if (!s.running && (s.buffer.length < 256 || /[\s.!?。！？#>|*+\-]/.test(part.text) ||
        /[.!?。！？][ \t]+$/.test(s.buffer.slice(-16, -part.text.length))))
      start(s);
    if (s.buffer.length >= 64000) {
      await s.running;
      if (s.buffer.length >= 64000) await finish();
    }
    return null;
  }
  return { output, flush, cancel };
}
