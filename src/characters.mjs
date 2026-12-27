export const space = (char) => char === '' || /\s/u.test(char);
export const chinese = (char) => /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(char);
export const first = (text) => String.fromCodePoint(...(text ? [text.codePointAt(0)] : []));
export const last = (text) => /[\s\S]?$/u.exec(text)[0];

const keys = { start: /^⟦[^⟦⟧\n]*⟧/, end: /⟦[^⟦⟧\n]*⟧$/ };
// The character next to a marker. A placeholder counts as its hidden text.
export function edge(text, side, literal) {
  const key = (side === last ? keys.end : keys.start).exec(text)?.[0];
  return side(key ? literal(key) : text);
}

// Edits do not overlap. Those at one position keep their order.
export function apply(text, edits) {
  const parts = [];
  let at = 0;
  for (const [from, to, value] of edits.sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(at, from), value);
    at = to;
  }
  return parts.join('') + text.slice(at);
}
