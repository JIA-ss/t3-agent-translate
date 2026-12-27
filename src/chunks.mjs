import { Batch } from './framing.mjs';

// Treat the terminal reply to session/prompt as a flush barrier. An ACP
// client must see the translated text before it considers that turn done.
export function groupChunks(adapter) {
  let pending;
  async function drain() {
    if (!pending) return null;
    const msg = pending;
    pending = null;
    const original = msg.params.update.content.text;
    try {
      const out = await adapter.output(msg);
      if (out?.params?.update?.content?.type === 'text') {
        const text = out.params.update.content.text;
        if (typeof text !== 'string' || (original.trim().length > 0 && text.trim().length === 0)) {
          out.params.update.content.text = original;
        }
      }
      return out;
    } catch {
      msg.params.update.content.text = original;
      return msg;
    }
  }
  return {
    input: adapter.input,
    async output(msg) {
      const update = msg?.method === 'session/update' ? msg.params?.update : null;
      const isText =
        update?.sessionUpdate === 'agent_message_chunk' &&
        !adapter.passthrough?.(msg) &&
        update.content?.type === 'text' &&
        typeof update.content.text === 'string';
      const list = [];
      if (
        pending &&
        (!isText ||
          pending.params.sessionId !== msg.params.sessionId ||
          pending.params.update.messageId !== update.messageId)
      ) {
        list.push(await drain());
      }
      if (isText) {
        if (!pending) pending = msg;
        else pending.params.update.content.text += update.content.text;
        const s = pending.params.update.content.text;
        if (s.length > 32000 || s.endsWith('\n\n')) {
          list.push(await drain());
        }
      } else list.push(await adapter.output(msg));
      const messages = list.filter(Boolean);
      return messages.length > 1 ? new Batch(messages) : (messages[0] ?? null);
    },
  };
}

// A tool notification or the size limit can flush half of a code block. Leave
// such a half untouched and remember its delimiter until a line closes it.
// Everything between goes to the translator once, with its own blocks masked.
export async function renderChunk(state, text, render) {
  if (typeof text !== 'string') return text;
  let from = state.fence ? text.length : 0;
  let to = text.length;
  let carried = !!state.fence;
  for (const match of text.matchAll(/^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})([^\n]*)(?:\n|$)/gm)) {
    const [line, marker, info] = match;
    if (state.fence) {
      if (!marker.startsWith(state.fence) || info.trim()) continue;
      state.fence = '';
      to = text.length;
      if (carried) from = match.index + line.length;
      carried = false;
    } else if (!marker.startsWith('`') || !info.includes('`')) {
      state.fence = marker;
      to = match.index;
    }
  }
  return text.slice(0, from) + (to > from ? await render(text.slice(from, to)) + text.slice(to) : text.slice(from));
}
