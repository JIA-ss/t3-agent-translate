// Adapted from Nigmat-future/codex-zh-bridge (MIT). See THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';

// One scan: never wrap earlier tokens in new tokens. Protect literal values,
// not every string that might be code. This is not a general DLP filter.
const literals =
  /(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*(?:`{3,}|~{3,})[ \t]*(?=\r?\n|$)|`[^`\n]+`|[$@][a-zA-Z][\w./-]*|https?:\/\/[^\s<>"'`，。！？]+|(?:[a-zA-Z]:\\|(?:^|(?<=[\s(]))(?:\.{1,2}\/|~\/|\/))[^\s"'`<>，。！？]+|<\/?[A-Za-z][^<>]*?>|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?<![\w])(?:--[a-zA-Z][\w-]*|[a-zA-Z0-9]+(?:[_.:/-][\w.-]+)+)(?![\w])|[0-9]+(?:[.,][0-9]+)*/gm;
const marker = /⟦[^⟦⟧\n]*⟧/g;

export function protect(text) {
  if (/[⟦⟧]/.test(text)) throw new Error('reserved characters');
  const tag = randomBytes(5).toString('hex');
  const originals = [];
  const masked = text.replace(literals, (literal) => {
    const key = '⟦' + tag + '_' + originals.length + '⟧';
    originals.push({ key, literal });
    return key;
  });
  if (/```|~~~/u.test(masked)) throw new Error('incomplete fence');
  const prose = masked.replace(marker, '');
  function restore(value) {
    let i = 0;
    const out = value.replace(marker, (token) => {
      const entry = originals[i++];
      if (entry?.key !== token) throw new Error('placeholder mismatch');
      return entry.literal;
    });
    if (i !== originals.length || /[⟦⟧]/.test(out)) throw new Error('lost placeholder');
    return out;
  }
  return { masked, prose, restore, originals };
}
