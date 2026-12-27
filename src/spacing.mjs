// English puts spaces around links, paths and formulas, Chinese does not. T3
// then reads "https://a.b/c了解" as one address and does not link
// "打开/src/a.ts即可". One space restores what was meant. Two amounts in one
// paragraph can also read as a formula, "从$5降到$3", so they are escaped. This
// runs on displayed text only and never changes a literal.
import { apply, chinese, edge, first, last } from './characters.mjs';

const word = (char) => /[\p{L}\p{N}]/u.test(char);
const closed = (char) => /[）】」』》〉”’]/.test(char);
const address = /^[a-z][a-z0-9+.-]*:\/\//i;
const formula = /^(?:\$[^$\s][^$]*\$|\\\([\s\S]*\\\))$/;
// These need a boundary in front as well.
const bounded = /^(?:www\.|~?\/|[a-z]:\\|[^\s@/]+@[^\s@/]+\.[a-z]{2,}$)/i;
// An address also takes in the marker or quote that closes around it.
const closing = /^[*_~"'“”‘’]*/;

// `plain` is for labels that T3 shows without reading Markdown.
export function separateLiterals(text, literal, plain = false) {
  const tokens = [...text.matchAll(/⟦[^⟦⟧\n]*⟧|\\\$|\$|\n(?=[ \t]*\n)/g)];
  const values = tokens.map(([token]) => (token[0] === '⟦' ? literal(token) : token));
  // The mobile app prepares bare addresses itself, except next to formulas.
  const strict = values.some((value) => formula.test(value));
  const edits = [];
  const add = (at, value = ' ') => edits.push([at, at, value]);
  let amounts = [];
  const escape = () => {
    if (amounts.length > 1) for (const { start, prev, price } of amounts.slice(plain ? 1 : 0))
      if (price && !plain) add(start, '\\');
      else if (chinese(prev)) add(start);
    amounts = [];
  };
  tokens.forEach(({ 0: token, index: start }, i) => {
    const value = values[i];
    if (token[0] === '\n') return escape();
    if (token === '\\$') return;
    const end = start + token.length;
    const prev = edge(text.slice(Math.max(0, start - 99), start), last, literal);
    const whole = bounded.test(value) || formula.test(value);
    const spaced = whole && (word(prev) || closed(prev));
    const amount = token === '$' && /\d/.test(text[end] ?? '');
    // Code can hold a $ too, and a formula does not stop at its backticks.
    if (value.includes('$') && !formula.test(value) && !value.startsWith('$$'))
      amounts.push({ start, prev: value[0] === '$' && !spaced ? prev : '', price: amount });
    if (text.slice(start - 2, start) === '](') return;
    const link = address.test(value);
    if (spaced || (link && strict && chinese(prev) && prev !== '（')) add(start);
    if (!link && !whole) return;
    const after = end + closing.exec(text.slice(end, end + 9))[0].length;
    if (word(edge(text.slice(after, after + 99), first, literal))) add(after);
  });
  escape();
  return apply(text, edits);
}
