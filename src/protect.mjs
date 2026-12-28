// Adapted from Nigmat-future/codex-zh-bridge (MIT). See THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';
import { repairEmphasis } from './emphasis.mjs';
import { separateLiterals } from './spacing.mjs';

// Only embedded media is replaced on the wire, even inside Markdown code.
export const media = /data:(?:[\w.+-]+\/[\w.+-]+(?:;[\w=.+-]+)*|;base64),[^\s"'\x60<>()]*/gi;
export function separateMedia(text) {
  const tag = randomBytes(5).toString('hex');
  const data = new Map();
  const source = text.replace(media, (uri) => {
    const key = '⟦' + tag + '_' + data.size + '⟧';
    data.set(key, uri);
    return key;
  });
  return {
    source,
    restore: (value) => value.replace(marker, (key) => data.get(key) ?? key),
  };
}

const cjk = '，。！？；：、（）【】「」《》“”';
// A bare path or URL ends at Chinese punctuation and at sentence punctuation.
const tail = '(?<![.,;:!?)*])';
const span = (extra) => `(?:[^\\s"'\`<>,${extra}${cjk}]|,(?![\\u3400-\\u9fff]))+${tail}`;
// Identify Markdown and other literal spans for local display formatting.
const literals = new RegExp(
  [
    // A line-start fence. As in Markdown, an unclosed one runs to the end.
    '^[ \\t>]*(?:(?:[-*+]|\\d+[.)])[ \\t]+)?(?<fence>`{3,}(?=[^`\\n]*$)|~{3,})[^\\n]*(?:\\n[\\s\\S]*?)??(?:\\n[ \\t>]*\\k<fence>[`~]*[ \\t]*(?=\\r?\\n|(?![\\s\\S]))|(?![\\s\\S]))',
    '(?<!`)```[^\\n]*\\n[\\s\\S]*?\\n[ \\t]*```(?=[ \\t]*(?:\\r?\\n|(?![\\s\\S])))',
    // Text that already contains this wrapper's own brackets.
    '⟦[^⟦⟧\\n]*⟧|[⟦⟧]',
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

// Ordinary quantities, dates and compound words are prose.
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
  let blank = true;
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

// These temporary tokens are for language detection and display repairs only.
export function protect(text) {
  const tag = randomBytes(5).toString('hex');
  const originals = [];
  const spans = syntax(text);
  const parts = [];
  let at = 0;
  literals.lastIndex = 0;
  for (let match; (match = literals.exec(text)); ) {
    const offset = match.index;
    const span = match.groups.fence ? null : spans.get(offset);
    if (span) literals.lastIndex = offset + span.length;
    else if (match.groups.syntax || readable.test(match[0])) continue;
    const literal = text.slice(offset, literals.lastIndex);
    const key = '⟦' + tag + '_' + originals.length + '⟧';
    parts.push(text.slice(at, offset), key);
    at = literals.lastIndex;
    originals.push({
      key,
      literal,
      expanded: span?.expanded,
      code: !!match.groups.fence || /^(?:`|~{3}|<pre\b|<code\b| {4}|\t)/i.test(literal),
      link: text.slice(offset - 2, offset) === '](',
    });
  }
  const masked = parts.join('') + text.slice(at);
  const entries = new Map(originals.map((entry) => [entry.key, entry]));

  // Match the longest literal at each position. Repeated copies consume
  // distinct keys in source order, without rescanning the answer for each.
  function hide(source, answer) {
    if (answer === text) return masked;
    const keys = keysOf(source);
    // A reply can contain new or edited code. Keep that opaque as well.
    if (/[`~<]|^(?: {4}|\t)/m.test(answer)) {
      const rendered = protect(answer);
      answer = rendered.masked.replace(marker, (key) => {
        const entry = rendered.entries.get(key);
        if (!entry.code) return entry.literal;
        entries.set(key, entry);
        return key;
      });
    }
    const copies = new Map();
    for (const key of keys) {
      const { literal, code } = entries.get(key);
      if (code) continue;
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
    const pattern = new RegExp(marker.source + '|' + patterns.join('|'), 'g');
    return answer.replace(pattern, (match) => copies.get(match)?.pop() ?? match);
  }

  function restore(value, { display = false } = {}) {
    const bound = new Map();
    for (const [key, { literal, expanded }] of entries)
      bound.set(key, value !== masked && expanded ? expanded : literal);
    if (display) value = adapt(value, masked, bound, display === 'plain');
    return value.replace(marker, (key) => bound.get(key) ?? key);
  }
  const adapt = (value, reference, bound, plain) => {
    const literal = (key) => bound.get(key) ?? key;
    return repairEmphasis(separateLiterals(value, literal, plain), value === reference ? null : reference, literal);
  };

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
    return repairLines(source, text);
  }

  // Only a leading fence is opaque regardless of later line/block counts.
  // Stop before its closer. A following line could still change the repairs
  // outside the fence. Keep the syntax in sync with the first literal above.
  const plain = originals.every((entry) => entry.code);
  function stablePrefix(answer) {
    answer = answer.replace(/^(?:[ \t]*\r?\n)+/, '');
    const fence = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}(?=[^`\n]*\n)|~{3,})[^\n]*\n/.exec(answer);
    if (fence) {
      for (const close of answer.matchAll(/\n[ \t>]*([`~]{3,})[ \t]*(?=\r?\n|$)/g))
        if (close[1].startsWith(fence[1])) return answer.slice(0, close.index + 1);
      return answer.slice(0, answer.lastIndexOf('\n') + 1);
    }
    // No line opener, markup, literal substitution or trailing whitespace.
    // None of the display edits can then reach into this initial run.
    if (!plain) return '';
    return /^[\p{L}][\p{L}\p{N} ，。！？：；、,.!?]*/u.exec(answer)?.[0].trimEnd() ?? '';
  }

  return { masked, prose: withoutKeys(masked), entries, hide, restore, originals, tidy, stablePrefix };
}

// Versions before 0.6.1 saved code blocks and keys as placeholders. Read their
// values from the text they stood in and put them into the saved translation.
export function rebind(from, to, text) {
  const keys = keysOf(from);
  if (!keys.length) return /[⟦⟧]/.test(to) && !/[⟦⟧]/.test(from) ? undefined : to;
  const parts = from.split(marker);
  const values = new Map();
  if (!text.startsWith(parts[0])) return;
  let at = parts[0].length;
  for (const [i, key] of keys.entries()) {
    const next = parts[i + 1];
    const end = i === keys.length - 1 ? text.length - next.length : text.indexOf(next, at);
    if (end < at || !text.startsWith(next, end)) return;
    values.set(key, text.slice(at, end));
    at = end + next.length;
  }
  if (keysOf(to).some((key) => !values.has(key))) return;
  return to.replace(marker, (key) => values.get(key));
}
export function earlierDisplay(saved, originals) {
  try {
    const parts = JSON.parse(saved).map((part) => (typeof part === 'number' ? originals[part].literal : part));
    const value = parts.join('');
    return /⟦[a-f0-9]{10}_\d+⟧/.test(value) ? undefined : value;
  } catch {
    // Ignore corrupt or incompatible local entries.
  }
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
