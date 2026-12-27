// Adapted from Nigmat-future/codex-zh-bridge (MIT). See THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';

// One scan: never wrap earlier tokens in new tokens. Protect literal values,
// not every string that might be code. This is not a general DLP filter.
const literals =
  /(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*(?:`{3,}|~{3,})[ \t]*(?=\r?\n|$)|`[^`\n]+`|[$@][a-zA-Z][\w./-]*|https?:\/\/[^\s<>"'`，。！？]+|(?:[a-zA-Z]:\\|(?:^|(?<=[\s(]))(?:\.{1,2}\/|~\/|\/))[^\s"'`<>，。！？]+|<\/?[A-Za-z][^<>]*?>|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?<![\w])(?:--[a-zA-Z][\w-]*|[a-zA-Z0-9]+(?:[_.:/-][\w.-]+)+)(?![\w])|[0-9]+(?:[.,][0-9]+)*/gm;
const marker = /⟦[^⟦⟧\n]*⟧/g;
// In display prose, "remove X from Y" can become "从 Y 删除 X". Keep
// standalone numbers, URLs, tags, fences and other structural tokens fixed.
const inlineName = /^(?:`[^`\r\n]+`|[a-zA-Z][\w.-]*)$/;

export function protect(text) {
  if (/[⟦⟧]/.test(text)) throw new Error('reserved characters');
  const tag = randomBytes(5).toString('hex');
  const originals = [];
  let group = 0;
  let previousEnd = 0;
  const masked = text.replace(literals, (literal, offset) => {
    const key = '⟦' + tag + '_' + originals.length + '⟧';
    const movable = inlineName.test(literal);
    if (!movable || /[\r\n\[\]|]/.test(text.slice(previousEnd, offset))) group++;
    originals.push({ key, literal, group });
    if (!movable) group++;
    previousEnd = offset + literal.length;
    return key;
  });
  if (/```|~~~/u.test(masked)) throw new Error('incomplete fence');
  const prose = masked.replace(marker, '');
  function restore(value, { display = false, reference = masked } = {}) {
    // On replay the current call has fresh random keys. Bind by the saved
    // source order, never by the order in which the translation uses them.
    const keys = reference.match(marker) ?? [];
    if (keys.length !== originals.length) throw new Error('placeholder mismatch');
    const remaining = new Map(keys.map((key, i) => [key, originals[i]]));
    let i = 0;
    const out = value.replace(marker, (token) => {
      const entry = remaining.get(token);
      const expected = originals[i++];
      if (!entry || (entry !== expected && (!display || entry.group !== expected.group)))
        throw new Error('placeholder mismatch');
      remaining.delete(token);
      return entry.literal;
    });
    if (i !== originals.length || /[⟦⟧]/.test(out)) throw new Error('lost placeholder');
    return out;
  }
  return { masked, prose, restore, originals };
}
