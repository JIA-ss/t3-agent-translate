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
        if (
          s.length > 32000 ||
          (s.endsWith('\n\n') && (s.match(/^(?: {0,3})(?:```|~~~)/gm) ?? []).length % 2 === 0)
        ) {
          list.push(await drain());
        }
      } else list.push(await adapter.output(msg));
      const messages = list.filter(Boolean);
      return messages.length > 1 ? new Batch(messages) : (messages[0] ?? null);
    },
  };
}
