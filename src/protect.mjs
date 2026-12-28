// Adapted from Nigmat-future/codex-zh-bridge (MIT). See THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';
import { repairEmphasis } from './emphasis.mjs';
import { separateLiterals } from './spacing.mjs';

// Temporarily cover credential-shaped values with equal-length opaque spans.
// This keeps offsets intact even inside a path, URL, code span or code fence.
// Only the in-memory binding sees the original. Neither the translation
// request nor the saved source/target pair contains it.
const credentials =
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)|\bBearer[ \t]+[^\s"',，。；;\x60]+|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\b(?:api[_-]?key|access[_-]?token|password|secret)\b[ \t]*[:=][ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,，。；;\x60]+)/giu;

export const hasCredential = (value) => value.search(credentials) >= 0;

const cjk = '，。！？；：、（）【】「」《》“”';
// A bare path or URL ends at Chinese punctuation and at sentence punctuation.
const tail = '(?<![.,;:!?)*])';
const span = (extra) => `(?:[^\\s"'\`<>,${extra}${cjk}]|,(?![\\u3400-\\u9fff]))+${tail}`;
// One scan: never wrap earlier tokens in new tokens. Protect literal values,
// not every string that might be code. This is not a general DLP filter.
const literals = new RegExp(
  [
    '\\ufffc+',
    // A line-start fence. As in Markdown, an unclosed one runs to the end.
    '^[ \\t>]*(?:(?:[-*+]|\\d+[.)])[ \\t]+)?(?<fence>`{3,}(?=[^`\\n]*$)|~{3,})[^\\n]*(?:\\n[\\s\\S]*?)??(?:\\n[ \\t>]*\\k<fence>[`~]*[ \\t]*(?=\\r?\\n|(?![\\s\\S]))|(?![\\s\\S]))',
    '(?<!`)```[^\\n]*\\n[\\s\\S]*?\\n[ \\t]*```(?=[ \\t]*(?:\\r?\\n|(?![\\s\\S])))',
    // Text that already contains this wrapper's own brackets.
    '⟦[^⟦⟧\\n]*⟧|[⟦⟧]',
    'data:[\\w.+-]+\\/[\\w.+-]+(?:;[\\w=.+-]+)*,[^\\s"\'`<>()]*',
    '(?<!`)(?<tick>`+)(?!`)(?:[^`\\n]|(?!\\k<tick>(?!`))`+)+\\k<tick>(?!`)',
    '<!--[\\s\\S]*?-->',
    // Markdown and T3 markers whose exact English spelling has a meaning.
    '\\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\\]|\\[assistant-quote-\\d+\\]|^ {0,3}`?★ Insight[ \\t]+─{3,}`?[ \\t]*$',
    String.raw`\[[A-Z][^\[\]:;\n]{0,39}: [^\[\];\n]*; ref=[\w-]{1,128}\]`,
    String.raw`^:::question_for_user(?:\{[^{}\n]*\})?[ \t]*$|^:::[ \t]*$`,
    String.raw`\[\^[^\s\[\]]+\]:?`,
    // A formula can name its terms in Chinese.
    String.raw`(?<![\\$])\$(?!\s)[^$\n\\]*(?:\\[^\n$][^$\n\\]*)*\\(?:text|mathrm|mathbf|operatorname)\{[^$\n]*\$(?![\w$])`,
    // Neither two prices nor two shell variables enclose math.
    String.raw`\$\$[^$]+\$\$|(?<![\\$])\$(?:(?!\s)(?:[^$\n\\㐀-鿿]|\\.)+(?<!\s)|[ \t](?:[^$\n\\㐀-鿿]|\\.)+[ \t])\$(?![\w$])|\\\([^\n]+?\\\)|\\\[[\s\S]+?\\\]`,
    String.raw`(?<![\w.\-/])(?:[\w-]+\/[\w.-]+)?#\d+\b`,
    '[$@][a-zA-Z](?:[\\w./-]*[\\w/])?',
    // Any Markdown link destination, including custom schemes and spaces.
    '(?<=\\]\\()(?:<[^<>\\n]+>|(?:[^()\\n]|\\([^()\\n]*\\))+)(?=\\))',
    '(?<![\\w+.-])[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\/' + span('\\]'),
    '(?:[a-zA-Z]:\\\\|(?:^|(?<=[\\s(:*' + cjk + ']))(?:\\.{1,2}\\/|~\\/|\\/)|(?<=[\\u3400-\\u9fff])\\/(?=\\w[\\w.-]*\\/))' + span(''),
    String.raw`<\/?[A-Za-z][\w:.-]*(?:\s+[\w:@.-]+(?:\s*=\s*(?:"[^"<]*"|'[^'<]*'|[^\s"'<>]+))?)*\s*\/?>`,
    '(?<![\\w.+-])[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)*\\.[a-zA-Z]{2,}',
    '(?<!\\w)--[a-zA-Z][\\w-]*',
    // Commit hashes. Digits and letters are both required.
    '(?<![\\w-])(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{7,64}(?![\\w-])',
    '(?<!\\w)[a-zA-Z0-9]\\w*(?:[.:/-]+\\w+)+(?!\\w)|(?<!\\w)[a-zA-Z0-9]*_\\w+(?!\\w)',
    String.raw`(?<syntax>!?\[|\]|:(?=:?\w)|^(?: {4}|\t| {1,3}(?=\[)))`,
  ].join('|'),
  'gm'
);
const marker = /⟦[^⟦⟧\n]*⟧/g;
export const keysOf = (value) => value.match(marker) ?? [];
export const withoutKeys = (value) => value.replace(marker, ' ');

// The translator must read ordinary quantities, dates and compound words, or
// it has to guess what a hidden value means ("27 December" became a year).
// Digits are compared after translation instead.
const readable =
  /^(?:\d[\d,]*(?:\.\d+)?(?:[:/–-]\d[\d,]*(?:\.\d+)?)*(?:-?[a-zA-Z]{1,12})?|[A-Z]?[a-z]+(?:-[a-z]+){1,2}|and\/or|read\/write|input\/output|yes\/no|true\/false|e\.g|i\.e|a\.m|p\.m|U\.S|_[a-zA-Z]+_)$/;

// Index paired constructs once. A missing closing tag or a run of unmatched
// brackets must not cause a new search to the end for each opener.
const labelId = (s) => s.trim().replace(/\s+/g, ' ').toUpperCase();
const directive = /(?<!:):{1,2}(?:codex-file-citation|codex-followup|artifact-template)(?:\[([^\[\]\n]*)\])?\{(?:[^{}"'\n]|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')*\}/g;
const reference = /!?\[([^\[\]\r\n]*)\](?:\[([^\[\]\r\n]*)\]|\((?:[^()\n]|\([^()\n]*\))*\))?/g;
const definition = /^ {0,3}\[([^\[\]^\r\n]+)\]:[ \t]*(?:<[^<>\r\n]*>|[^\s<>]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$/gm;

function syntax(text) {
  const spans = new Map();
  const mark = (at, length, expanded) => spans.set(at, { length, expanded });
  const pair = (match, label, expanded) => {
    const open = match[0].indexOf('[') + 1;
    mark(match.index, open);
    mark(match.index + open + label.length, match[0].length - open - label.length, expanded);
  };
  for (const match of text.matchAll(directive)) {
    if (match[1]) pair(match, match[1]);
    else mark(match.index, match[0].length);
  }
  const ids = new Set();
  for (const match of text.matchAll(definition)) {
    ids.add(labelId(match[1]));
    mark(match.index, match[0].length);
  }
  for (const match of text.matchAll(reference)) {
    const [whole, label, id] = match;
    if (spans.has(match.index) || spans.has(match.index + whole.indexOf(']')) || label.startsWith('^')) continue;
    if (whole.endsWith(')')) {
      if (whole.startsWith('!')) pair(match, label);
    } else if (id) pair(match, label);
    // A translated shortcut needs an explicit, original identifier.
    else if (ids.has(labelId(label))) pair(match, label, '][' + label + ']');
  }
  const tags = new Map();
  for (const match of text.matchAll(/<(\/?)(pre|code)(?=[\s>])(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/gi)) {
    const name = match[2].toLowerCase();
    if (!match[1]) tags.set(name, match.index);
    else if (tags.has(name)) {
      const start = tags.get(name);
      mark(start, match.index + match[0].length - start);
      tags.delete(name);
    }
  }
  let blank = false;
  let list = false;
  let indented = false;
  for (const { 0: line, index } of text.matchAll(/(?:^|(?<=\n))[^\r\n]*/g)) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    if (!/^\s/.test(line)) list = false;
    if (/^\s*(?:[-*+]|\d+[.)])[ \t]/.test(line)) list = true;
    // Indented Chinese or Russian prose in a message is not code.
    indented = !list && (blank || indented) && /^(?: {4}|\t)[ \t]*(?![ \t]|(?!\p{Script=Latin})\p{L})/u.test(line);
    if (indented) mark(index, line.length);
    blank = false;
  }
  return spans;
}

// Closed code blocks, as Markdown pairs their delimiters.
export function fences(text) {
  const ranges = [];
  let open = null;
  for (const match of text.matchAll(/^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})([^\n]*)/gm)) {
    const [line, marker, info] = match;
    if (!open) {
      if (marker.startsWith('~') || !info.includes('`')) open = { start: match.index, marker };
    } else if (marker.startsWith(open.marker) && !info.trim()) {
      ranges.push({ start: open.start, end: match.index + line.length });
      open = null;
    }
  }
  return ranges;
}

// What opens a line: quote marks, then a list marker with a task box, or a
// heading. The second set reads the forms these take in Chinese typography.
const opening = /^([ \t]*)((?:>[ \t]*)*)((?:(\d+)[.)]|[-*+])[ \t]+)?(\[[ xX]\][ \t]+)?(#{1,6}[ \t]+)?/;
const quoteMarks = /^(?:[>＞][ \t]*)+/;
const bullet = /^(?:[-*+][ \t]+|[•·●▪][ \t]*|[-－–—](?![-－–—\d])[ \t]*)/;
const ordinal = /^([\d０-９]+)[ \t]*(?:[.)．。）、](?![\d０-９])[ \t]*)/;
const box = /^[\[［【][ \t]*[xX✓✔]?[ \t]*[\]］】][ \t]*/;
const hashes = /^[#＃]{1,6}[ \t]*/;
const ascii = (digits) => digits.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0));

// Give a translated line the opening of its source line. Returns null if the
// line lacks it altogether, because then the text may belong elsewhere.
function reopen(from, line) {
  const [whole, indent, quote, list, number, task, heading] = opening.exec(from);
  let rest = line.trimStart();
  if (whole === indent) return rest && indent + rest;
  let found = false;
  const strip = (pattern) => {
    const next = rest.replace(pattern, '');
    found ||= next !== rest;
    rest = next;
  };
  if (quote) strip(quoteMarks);
  if (number) {
    const marker = ordinal.exec(rest);
    // Without a space, "3.5" or "2、3" can also be the text of the item.
    if (marker && (/\s$/.test(marker[0]) || ascii(marker[1]) === number)) strip(ordinal);
  } else if (list) strip(bullet);
  if (task) strip(box);
  if (heading) strip(hashes);
  return found ? whole + rest : null;
}
const delimiter = /^\s*(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)*(?:\|\s*)?$/;
const pipes = (line) => line.match(/(?<!\\)\|/g)?.length ?? 0;

// Repair only syntax with a corresponding source line. Punctuation in prose
// (including colons in table cells) belongs to the translation.
function repairLines(source, value) {
  const lines = source.split('\n');
  const result = value.split('\n');
  if (lines.length !== result.length) return value;
  const table = lines.some((line) => line.includes('|') && delimiter.test(line));
  return result.map((translated, i) => {
    const from = lines[i];
    let line = reopen(from, translated) ?? translated;
    // Two spaces or a backslash at the end of a line break it.
    const end = i < lines.length - 1 && !table && /(?<=\S)(?: {2,}|\\)$/.exec(from);
    if (end && line.trim()) line = line.replace(/[ \t]*\\?$/, '') + end[0];
    if (table || /^\s*\|/.test(from)) {
      const fixed = line.replaceAll('｜', '|');
      // A divider with another number of columns would undo the whole table.
      if (delimiter.test(from) && pipes(from) && delimiter.test(fixed.replaceAll('：', ':').replaceAll('—', '-'))) return from;
      if (pipes(from) && pipes(from) === pipes(fixed)) {
        return fixed;
      }
    }
    return line;
  }).join('\n');
}

export function protect(text) {
  const tag = randomBytes(5).toString('hex');
  const originals = [];
  const covered = text.replace(credentials, (value) => '￼'.repeat(value.length));
  const spans = syntax(covered);
  const parts = [];
  let at = 0;
  literals.lastIndex = 0;
  for (let match; (match = literals.exec(covered)); ) {
    const offset = match.index;
    const span = match.groups.fence ? null : spans.get(offset);
    if (span) literals.lastIndex = offset + span.length;
    else if (match.groups.syntax || readable.test(match[0])) continue;
    const literal = text.slice(offset, literals.lastIndex);
    const key = '⟦' + tag + '_' + originals.length + '⟧';
    parts.push(text.slice(at, offset), key);
    at = literals.lastIndex;
    const block = /[\r\n]/.test(literal) || /^:::|^(?: {4}|\t)/.test(literal);
    // Keep opaque media, T3 evidence references and our own delimiters local.
    const hidden = block || /[⟦⟧]|data:[\w.+-]+\/|; ref=[\w-]+\]|\[assistant-quote-\d+\]/.test(literal) ||
      covered.slice(offset, at).includes('\ufffc');
    originals.push({
      key,
      literal,
      expanded: span?.expanded,
      block,
      hidden,
      link: covered.slice(offset - 2, offset) === '](',
    });
  }
  const masked = parts.join('') + text.slice(at);
  const entries = new Map(originals.map((entry) => [entry.key, entry]));

  const show = (value) => value.replace(marker, (key) => {
    const entry = entries.get(key);
    return entry.hidden ? key : entry.literal;
  });

  // Match the longest literal at each position. Repeated copies consume
  // distinct keys in source order, without rescanning the answer for each.
  function hide(source, answer) {
    const copies = new Map();
    for (const key of keysOf(source)) {
      const { literal, hidden } = entries.get(key);
      if (hidden) continue;
      if (!copies.has(literal)) copies.set(literal, []);
      copies.get(literal).push(key);
    }
    if (!copies.size) return answer;
    // V8 cannot compile a regexp for a single enormous inline code span.
    if (copies.size === 1) {
      const [literal, keys] = copies.entries().next().value;
      if (literal.length > 16000 && !/^\w|\w$/.test(literal)) {
        let next = 0;
        return answer.replaceAll(literal, () => keys[next++] ?? literal);
      }
    }
    const patterns = [...copies.keys()].sort((a, b) => b.length - a.length).map((literal) =>
      (/^\w/.test(literal) ? '(?<!\\w)' : '') + RegExp.escape(literal) + (/\w$/.test(literal) ? '(?!\\w)' : '')
    );
    for (const keys of copies.values()) keys.reverse();
    // A visible literal must come back as text, never as a guessed key.
    const pattern = new RegExp(marker.source + '|' + patterns.join('|'), 'g');
    return answer.replace(pattern, (match) => {
      if (match.startsWith('⟦') && !entries.get(match)?.hidden) throw new Error('placeholder mismatch');
      return copies.get(match)?.pop() ?? match;
    });
  }

  // Only hidden keys survive in a plain record. Bind those by position
  // before matching the visible literals in the saved translation.
  function replay(reference, template) {
    const current = show(masked.trim());
    const keys = keysOf(current);
    const saved = keysOf(reference);
    const bound = new Map(saved.map((key, i) => [key, keys[i]]));
    if (keys.length !== saved.length || unmask(reference, bound) !== current) throw new Error('placeholder mismatch');
    return hide(masked, unmask(template, bound));
  }

  // On replay the current call has fresh random keys. Bind by the saved source
  // order, never by the order in which the translation uses them.
  // `display` also adapts the text to T3's renderers. Text for an agent stays
  // as the translator wrote it. 'plain' is for labels without Markdown.
  function restore(value, { reference = masked, display = false } = {}) {
    const keys = keysOf(reference);
    if (keys.length !== originals.length) throw new Error('placeholder mismatch');
    const bound = new Map(keys.map((key, i) => {
      const { literal, expanded } = originals[i];
      return [key, value !== reference && expanded ? expanded : literal];
    }));
    checkKeys(reference, value);
    return unmask(display ? adapt(value, reference, bound, display === 'plain') : value, bound);
  }
  const unmask = (value, bound) => value.replace(marker, (key) => bound.get(key) ?? key);
  const adapt = (value, reference, bound, plain) => {
    const literal = (key) => bound.get(key) ?? key;
    return repairEmphasis(separateLiterals(value, literal, plain), value === reference ? null : reference, literal);
  };
  // An incomplete translation can lack keys, so it is shown without the checks.
  function showPartial(value, display) {
    const bound = new Map(originals.map(({ key, literal }) => [key, literal]));
    return unmask(adapt(value, masked, bound, display === 'plain'), bound);
  }

  // Each literal must appear exactly once in the unit that owns it. Its key
  // carries its identity, so natural word order is never an error.
  function checkKeys(source, value) {
    const expected = new Set(keysOf(source));
    if (/[⟦⟧]/.test(value.replace(marker, ''))) throw new Error('lost placeholder');
    for (const key of keysOf(value)) if (!expected.delete(key)) throw new Error('placeholder mismatch');
    if (expected.size) throw new Error('lost placeholder');
  }

  // Repair syntax that natural Chinese typography breaks. Never edit words.
  function tidy(source, value) {
    let text = value
      .trim()
      .replace(/[\]］][ \t]*[(（][ \t]*(⟦[^⟦⟧\n]*⟧)[ \t]*[)）]/g, (whole, key) =>
        entries.get(key)?.link ? '](' + key + ')' : whole
      )
      .replace(/[［【]([^\[\]［］【】\n]*)[\]］】][ \t]*[(（][ \t]*(⟦[^⟦⟧\n]*⟧)[ \t]*[)）]/g, (whole, label, key) =>
        entries.get(key)?.link ? '[' + label + '](' + key + ')' : whole
      );
    for (const [wide, marker] of [['＊＊', '**'], ['～～', '~~']])
      if (source.includes(marker)) text = text.replaceAll(wide, marker);
    // Blank lines separate units, so a unit cannot gain one of its own.
    const joined = /\n[ \t]*\r?\n/.test(source) ? text : text.replace(/\n[ \t]*(?:\r?\n[ \t]*)+/g, '\n');
    return repairLines(source, joined);
  }

  // A link destination or code block in the wrong place would break rendering.
  function checkPlacement(source, value) {
    const inline = (text, key) => {
      const at = text.indexOf(key);
      const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at) + text.slice(at + key.length).split('\n', 1)[0];
      return line.trim() !== '';
    };
    for (const key of keysOf(value)) {
      const entry = entries.get(key);
      if (entry?.link && !value.includes('](' + key + ')')) throw new Error('placeholder mismatch');
      if (entry?.block && inline(value, key) && !inline(source, key)) throw new Error('placeholder mismatch');
    }
  }

  return { masked, prose: withoutKeys(masked), show, hide, replay, restore, showPartial, originals, checkKeys, checkPlacement, tidy };
}

// Suggestions and summaries need the prose alone, even for plain records.
export const redact = (value) => protect(value).masked.replace(marker, '[literal]');

// Only the UI adapter may display a partial result. This is never a
// successful translation for purposes of persistence, caching or delivery.
export class PartialDisplayError extends Error {
  constructor(display, reason) {
    super('incomplete display');
    this.display = display;
    this.reason = reason;
  }
}
