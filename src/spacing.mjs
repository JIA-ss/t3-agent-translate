// English puts spaces around links, paths and formulas, Chinese does not. T3
// then reads "https://a.b/c了解" as one address and does not link
// "打开/tmp/a.ts即可". One space restores what was meant. This runs on displayed
// text only, never changes a literal, and leaves alone what T3 shows correctly.
import { apply, chinese, edge, first, last, space } from './characters.mjs';

const word = (char) => /[\p{L}\p{N}]/u.test(char);
const han = (char) => /\p{Script=Han}|[）】」』》〉”’]/u.test(char);
const address = /^[a-z][a-z0-9+.-]*:\/\//i;
const formula = /^(?:\$[^$\s][^$]*\$|\\\([\s\S]*\\\))$/;
// T3 links a bare path below one of these folders, or with a line number.
// "/api/users" and the slashes in "黑名单/Redis/限流" are plain text to it.
const path =
  /^\/(?:(?:Users|home|tmp|var|etc|opt|mnt|Volumes|private|root|usr|bin|sbin|lib|lib64|srv|dev|proc|sys|run|boot|media|workspaces?)\/.*(?:\.[\w-]+|\/(?:Makefile|Dockerfile|LICENSE))(?::\d+)*|.*\.[\w-]+(?::\d+)+)$/;
// These need a boundary in front as well.
const bounded = (value) => /^(?:www\.|[^\s@/]+@[^\s@/]+\.[a-z]{2,}$)/i.test(value) || path.test(value) || formula.test(value);
// An address also takes in the marker or quote that closes around it.
const closing = /^[*_~"'“”‘’]*/;

// T3 reads "$5，按 ¥6.7/$" as a formula, but never "$5 降到 $3": the closing $
// has no space before it and no digit behind it. Both stand on one line.
const opens = (next) => next !== '$' && !space(next) && next !== ',';
const closes = (prev, next) => !space(prev) && !/[\d$]/.test(next) && (prev !== ',' || space(next) || /[.,;:)\]}]/.test(next));

function separateAmounts(tokens, text, literal, add) {
  let open = null;
  for (const { token, value, start, end } of tokens) {
    // Neither a line, nor code, nor an address continues a formula.
    if (token === '\n' || value.includes('`') || value.includes('://') || value.startsWith('$$')) open = null;
    else if (value[0] === '$') {
      const prev = edge(text.slice(Math.max(0, start - 99), start), last, literal);
      const next = value[1] ?? edge(text.slice(end, end + 99), first, literal);
      if (open && closes(prev, next)) {
        if (open.price) add(open.start, '\\');
        // "$HOME和$PATH" holds two names. Anything else can be a formula.
        else if (open.name && chinese(prev)) add(start);
        else {
          open = null;
          continue;
        }
      }
      const whole = formula.test(value);
      open = !whole && opens(next) ? { start, price: token === '$' && /\d/.test(next), name: token !== '$' } : null;
    }
  }
}

// `plain` is for labels that T3 shows without reading Markdown.
export function separateLiterals(text, literal, plain = false) {
  const tokens = [...text.matchAll(/⟦[^⟦⟧\n]*⟧|\\\$|\$|\n/g)].map(({ 0: token, index: start }) => {
    const value = token[0] === '⟦' ? literal(token) : token;
    return { token, value, start, end: start + token.length };
  });
  // The mobile app prepares bare addresses itself, except next to formulas.
  const strict = tokens.some(({ value }) => formula.test(value));
  const edits = [];
  const add = (at, value = ' ') => edits.push([at, at, value]);
  for (const { value, start, end } of tokens) {
    const link = address.test(value);
    const whole = !link && bounded(value);
    if ((!link && !whole) || text.slice(start - 2, start) === '](') continue;
    const prev = edge(text.slice(Math.max(0, start - 99), start), last, literal);
    if (whole ? han(prev) : strict && chinese(prev) && prev !== '（') add(start);
    const marks = closing.exec(text.slice(end, end + 9))[0].length;
    const next = edge(text.slice(end + marks, end + marks + 99), first, literal);
    if (marks ? han(next) && word(next) : word(next)) add(end + marks);
  }
  if (!plain) separateAmounts(tokens, text, literal, add);
  return apply(text, edits);
}
