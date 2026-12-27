// Adapted from Nigmat-future/codex-zh-bridge (MIT). See THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';

// Temporarily cover credential-shaped values with equal-length opaque spans.
// This keeps offsets intact even inside a path, URL, code span or code fence.
// Only the in-memory binding sees the original. Neither the translation
// request nor the saved source/target pair contains it.
const credentials =
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)|\bBearer[ \t]+[^\s"',，。；;\x60]+|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\b(?:api[_-]?key|access[_-]?token|password|secret)\b[ \t]*[:=][ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,，。；;\x60]+)/giu;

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
    '```[^\\n]*\\n[\\s\\S]*?\\n[ \\t]*```(?=[ \\t]*(?:\\r?\\n|(?![\\s\\S])))',
    // Text that already contains this wrapper's own brackets.
    '⟦[^⟦⟧\\n]*⟧|[⟦⟧]',
    'data:[\\w.+-]+\\/[\\w.+-]+(?:;[\\w=.+-]+)*,[^\\s"\'`<>()]*',
    '(?<tick>`+)(?!`)(?:[^`\\n]|(?!\\k<tick>(?!`))`+)+\\k<tick>(?!`)',
    '<!--[\\s\\S]*?-->',
    // Markdown and T3 markers whose exact English spelling has a meaning.
    '\\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\\]|\\[assistant-quote-\\d+\\]|^ {0,3}`?★ Insight[ \\t]+─{3,}`?[ \\t]*$',
    '\\$\\$[^$]+\\$\\$|\\$(?=[^$\\n]*[\\\\^_{])[^\\s$][^$\\n]*\\$(?!\\d)|\\\\\\([^\\n]+?\\\\\\)|\\\\\\[[\\s\\S]+?\\\\\\]',
    '[$@][a-zA-Z](?:[\\w./-]*[\\w/])?',
    // Any Markdown link destination, including custom schemes and spaces.
    '(?<=\\]\\()(?:<[^<>\\n]+>|(?:[^()\\n]|\\([^()\\n]*\\))+)(?=\\))',
    '\\b[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\/' + span('\\]'),
    '(?:[a-zA-Z]:\\\\|(?:^|(?<=[\\s(:*' + cjk + ']))(?:\\.{1,2}\\/|~\\/|\\/)|(?<=[\\u3400-\\u9fff])\\/(?=\\w[\\w.-]*\\/))' + span(''),
    '<\\/?[A-Za-z][\\w:.-]*(?:[ \\t]+[\\w:@.-]+(?:=(?:"[^"<>\\n]*"|\'[^\'<>\\n]*\'|[^\\s"\'<>]+))?)*[ \\t]*\\/?>',
    '[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)*\\.[a-zA-Z]{2,}',
    '(?<!\\w)--[a-zA-Z][\\w-]*',
    // Commit hashes. Digits and letters are both required.
    '(?<![\\w-])(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{7,64}(?![\\w-])',
    '(?<!\\w)[a-zA-Z0-9]\\w*(?:[.:/-]+\\w+)+(?!\\w)|(?<!\\w)[a-zA-Z0-9]*_\\w+(?!\\w)',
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
  /^(?:\d[\d,]*(?:\.\d+)?(?:[:/–-]\d[\d,]*(?:\.\d+)?)*(?:-?[a-zA-Z]{1,12})?|[A-Z]?[a-z]+(?:-[a-z]+){1,2}|and\/or|read\/write|input\/output|yes\/no|true\/false|e\.g|i\.e|a\.m|p\.m|U\.S)$/;

export function protect(text) {
  const tag = randomBytes(5).toString('hex');
  const originals = [];
  const covered = text.replace(credentials, (value) => '￼'.repeat(value.length));
  const masked = covered.replace(literals, (match, ...args) => {
    const offset = args.at(-3);
    const literal = text.slice(offset, offset + match.length);
    if (readable.test(match)) return match;
    const key = '⟦' + tag + '_' + originals.length + '⟧';
    originals.push({
      key,
      literal,
      block: /[\r\n]/.test(literal),
      link: covered.slice(offset - 2, offset) === '](',
    });
    return key;
  });
  const entries = new Map(originals.map((entry) => [entry.key, entry]));

  // On replay the current call has fresh random keys. Bind by the saved source
  // order, never by the order in which the translation uses them.
  function restore(value, { reference = masked } = {}) {
    const keys = keysOf(reference);
    if (keys.length !== originals.length) throw new Error('placeholder mismatch');
    const bound = new Map(keys.map((key, i) => [key, originals[i].literal]));
    checkKeys(reference, value);
    return value.replace(marker, (key) => bound.get(key));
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
    const text = value
      .trim()
      .replace(/\][ \t]*[(（][ \t]*(⟦[^⟦⟧\n]*⟧)[ \t]*[)）]/g, (whole, key) =>
        entries.get(key)?.link ? '](' + key + ')' : whole
      );
    // Blank lines separate units, so a unit cannot gain one of its own.
    return /\n[ \t]*\r?\n/.test(source) ? text : text.replace(/\n[ \t]*(?:\r?\n[ \t]*)+/g, '\n');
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

  return { masked, prose: withoutKeys(masked), restore, originals, checkKeys, checkPlacement, tidy };
}

// Only the UI adapter may display a partial result. This is never a
// successful translation for purposes of persistence, caching or delivery.
export class PartialDisplayError extends Error {
  constructor(display, reason) {
    super('incomplete display');
    this.display = display;
    this.reason = reason;
  }
}
