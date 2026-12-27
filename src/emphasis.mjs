// Markdown decides whether ** opens or closes from the characters around it. A
// closing ** after punctuation needs a space or more punctuation behind it.
// English has that space ("**Note:** text"), Chinese does not ("**注意：**正文"),
// and the reader sees the asterisks. T3's web and desktop renderer has an
// extension for this. Its mobile renderer (md4c) follows the standard.
//
// This writes translated emphasis so that both renderers accept it. It moves
// closing Chinese punctuation behind the marker, or adds one space outside it.
// It never edits words, and it runs on displayed text only.
const space = (char) => char === '' || /\s/u.test(char);
const mark = (char) => /[\p{P}\p{S}]/u.test(char);
const chinese = (char) => /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(char);
const movable = /[：。，、；！？…]+$/;
const first = (text) => String.fromCodePoint(...(text ? [text.codePointAt(0)] : []));
const last = (text) => /[\s\S]?$/u.exec(text)[0];

// Escapes, placeholders and code spans can contain markers that are not syntax.
const tokens = /\\[!-/:-@[-`{-~]|⟦[^⟦⟧\n]*⟧|(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(\*+|_+|~+)/g;
// A paragraph, list item, heading, quote or table row holds its own emphasis.
const blocks = /\n(?=[ \t]*(?:\n|\||>|#{1,6}[ \t]|[-*+][ \t]|\d+[.)][ \t]))/;
const prefix = /^\s*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]+)*/;

function runsOf(block, literal, tildes = 2) {
  const runs = [];
  // A placeholder counts as the text that will replace it.
  const shown = (text, edge) => {
    const key = (edge === last ? /⟦[^⟦⟧\n]*⟧$/ : /^⟦[^⟦⟧\n]*⟧/).exec(text)?.[0];
    return edge(key ? literal(key) : text);
  };
  tokens.lastIndex = prefix.exec(block)[0].length;
  for (let match; (match = tokens.exec(block)); ) {
    const run = match[2];
    if (!run || (run[0] === '~' && run.length !== tildes)) continue;
    const start = match.index;
    const end = start + run.length;
    const prev = shown(block.slice(Math.max(0, start - 99), start), last);
    const next = shown(block.slice(end, end + 99), first);
    runs.push({ type: run[0], size: run.length, start, end, prev, next });
  }
  return runs;
}

// What the standard accepts. An underscore must also stand outside a word.
const left = (run) => !space(run.next) && (!mark(run.next) || space(run.prev) || mark(run.prev));
const right = (run) => !space(run.prev) && (!mark(run.prev) || space(run.next) || mark(run.next));
const standard = {
  open: (run) => left(run) && (run.type !== '_' || !right(run) || mark(run.prev)),
  close: (run) => right(run) && (run.type !== '_' || !left(run) || mark(run.next)),
};
// What T3's extension accepts: Chinese text on either side replaces a space.
const extended = {
  open: (run) =>
    standard.open(run) || (run.type !== '_' && !space(run.next) && (chinese(run.next) || chinese(run.prev))),
  close: (run) =>
    standard.close(run) || (run.type !== '_' && !space(run.prev) && (chinese(run.prev) || chinese(run.next))),
};
// What the translator meant, if the source has the same kinds of pairs.
const attached = { open: (run) => !space(run.next), close: (run) => !space(run.prev) };
const loose = { open: () => true, close: () => true };

function pairs(runs, rule) {
  const open = [];
  const found = [];
  for (const run of runs) {
    const at = rule.close(run) ? open.findLastIndex((o) => o.type === run.type && o.size === run.size) : -1;
    if (at >= 0) {
      found.push([open[at], run]);
      open.length = at;
    } else if (rule.open(run)) open.push(run);
  }
  return found;
}

// Edits do not overlap. Those at one position keep their order.
function apply(text, edits) {
  const parts = [];
  let at = 0;
  for (const [from, to, value] of edits.sort((a, b) => a[0] - b[0])) {
    parts.push(text.slice(at, from), value);
    at = to;
  }
  return parts.join('') + text.slice(at);
}

const kinds = (found) => found.map(([{ type, size }]) => type + size).sort().join();

// Two numbers with "about" in one line, （~5 GB）和（~3 GB）, would strike out the
// text between them. The Chinese ～ reads the same and is no marker.
function repairAbout(block, source, literal) {
  const struck = (text) => pairs(runsOf(text, literal, 1).filter((run) => run.type === '~'), extended);
  if (!/~[^~]*~\d/.test(block) || !struck(block).some(([, close]) => /\d/.test(close.next))) return block;
  if (source !== null && struck(source).length) return block;
  const about = runsOf(block, literal, 1).filter((run) => run.type === '~' && /\d/.test(run.next));
  return apply(block, about.map(({ start, end }) => [start, end, '～']));
}

function repairBlock(block, source, literal) {
  block = repairAbout(block, source, literal);
  if (!/[*_]|~~/.test(block)) return block;
  let wanted = null;
  if (source !== null) {
    const expected = kinds(pairs(runsOf(source, literal), extended));
    if (!expected) return block;
    // "**A** **B**" can lose the space between two spans.
    if (!source.includes('****')) block = block.replace(/(?<=[^\s*])\*{4}(?=[^\s*])/g, '** **');
    const runs = runsOf(block, literal);
    wanted = [attached, loose].map((rule) => pairs(runs, rule)).find((found) => kinds(found) === expected);
  }
  wanted ??= pairs(runsOf(block, literal), extended);
  const edits = [];
  for (const [open, close] of wanted) {
    const inner = block.slice(open.end, close.start);
    const core = inner.trim();
    if (!core) continue;
    if (!standard.open(open)) {
      const padding = inner.length - inner.trimStart().length;
      const run = padding ? { ...open, next: first(core) } : open;
      if (padding) edits.push([open.end, open.end + padding, '']);
      if (!space(open.prev) && (padding || !standard.open(run))) edits.push([open.start, open.start, ' ']);
    }
    if (!standard.close(close)) {
      const end = open.end + inner.trimEnd().length;
      const moved = movable.exec(core)?.[0] ?? '';
      if (moved && moved.length < core.length && !space(last(core.slice(0, -moved.length))))
        edits.push([end - moved.length, close.start, ''], [close.end, close.end, moved]);
      else {
        if (end < close.start) edits.push([end, close.start, '']);
        if (!space(close.next)) edits.push([close.end, close.end, ' ']);
      }
    }
  }
  return apply(block, edits);
}

// `source` is the text that was translated, or null if this is the original.
// `literal` returns the text behind a placeholder.
export function repairEmphasis(text, source = null, literal = (key) => key) {
  if (!/[*_~]/.test(text)) return text;
  const parts = text.split(blocks);
  const from = source?.split(blocks);
  return parts.map((part, i) => repairBlock(part, from?.length === parts.length ? from[i] : null, literal)).join('\n');
}
