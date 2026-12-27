// Adapted from Nigmat-future/codex-zh-bridge (MIT). See THIRD_PARTY_NOTICES.md.
import { randomBytes } from 'node:crypto';

// Temporarily cover credential-shaped values with equal-length opaque spans.
// This keeps offsets intact even inside a path, URL, code span or code fence.
// Only the in-memory binding sees the original. Neither the translation
// request nor the saved source/target pair contains it.
const credentials =
  /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)|\bBearer[ \t]+[^\s"',，。；;\x60]+|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\b(?:api[_-]?key|access[_-]?token|password|secret)\b[ \t]*[:=][ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,，。；;\x60]+)/giu;

// One scan: never wrap earlier tokens in new tokens. Protect literal values,
// not every string that might be code. This is not a general DLP filter.
// A bare path or URL ends at Chinese punctuation, so adjacent prose is translated.
const literals =
  /\ufffc+|(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*(?:`{3,}|~{3,})[ \t]*(?=\r?\n|$)|`[^`\n]+`|[$@][a-zA-Z][\w./-]*|(?<=\]\()(?:https?:\/\/|[a-zA-Z]:\\|\.{0,2}\/|~\/)(?:[^\s()<>\x60]|\([^()\s]*\))+(?=\))|https?:\/\/(?:[^\s<>"'`\],，。！？；：、（）【】「」《》“”]|,(?![\u3400-\u9fff]))+|(?:[a-zA-Z]:\\|(?:^|(?<=[\s(]))(?:\.{1,2}\/|~\/|\/))(?:[^\s"'`<>,，。！？；：、（）【】「」《》“”]|,(?![\u3400-\u9fff]))+|<\/?[A-Za-z][^<>]*?>|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?<![\w])(?:--[a-zA-Z][\w-]*|[a-zA-Z0-9]+(?:[_.:/-][\w.-]+)+)(?![\w])|[0-9]+(?:[.,][0-9]+)*/gm;
const marker = /⟦[^⟦⟧\n]*⟧/g;
// Allow Chinese word order within one run of display prose. A list,
// direction, file path, table cell or sentence boundary ends the run.
const inlineName = /^(?:`[^`\r\n]+`|[a-zA-Z][\w.-]*)$/;
const quantity = /^\d[\d.,–—-]*(?:[xX×]|-[A-Za-z]+)?$/;
const structural = /[\r\n\[\]|。！？!?;；]|\.(?:\s|$)/;
const ordered = /^(?:and|or|to|through|then|vs\.?|versus|before|after|[-–—→<>/=]+)$/i;
function separatesValues(gap, previous, numeric) {
  if (!previous || !(numeric || previous.numeric)) return false;
  // A space can bind a modifier to a name ("10-core M4"). Moving that
  // phrase before a percentage is different from reversing a list.
  if (!gap.trim()) return numeric && previous.numeric;
  const connector = gap.replace(/[\s,，:：*_%]/g, '');
  return !connector || ordered.test(connector);
}
// A multiplier and its named version form one relationship. Mask the
// version together with its name, so "0.5x for Ruby 2.4" can become
// "Ruby 2.4 为 0.5x" without making arbitrary numbers interchangeable.
const ratePair =
  /(?<![\w.])(\d+(?:\.\d+)?[xX×%])([ \t]+for[ \t]+)([A-Z][\w-]{0,39}(?:[ \t]+[A-Z][\w-]{0,39}){0,2}[ \t]+v?\d+(?:\.\d+)+)(?![\w-]|\.[\w])/;
// Keep both ends of a range together and avoid detaching the digit from
// an alphanumeric name when the whole phrase moves (for example, M4).
const atomic = /(?<![\w.])(?:\d+(?:\.\d+)?[–—]\d+(?:\.\d+)?|[A-Z]{1,4}\d+)(?![\w/@-]|[.:][\w])/;
// Keep an already-English multiplier/version phrase together on input.
const inputLiterals = new RegExp(ratePair.source + '|' + literals.source, literals.flags);
const displayLiterals = new RegExp(
  [ratePair, atomic, literals].map((r) => r.source).join('|'),
  literals.flags
);

export function protect(text, { display = false } = {}) {
  if (/[⟦⟧]/.test(text)) throw new Error('reserved characters');
  const tag = randomBytes(5).toString('hex');
  const originals = [];
  let group = 0;
  let previousEnd = 0;
  function add(literal, paired = false) {
    const key = '⟦' + tag + '_' + originals.length + '⟧';
    originals.push({ key, literal, group, paired, numeric: quantity.test(literal) });
    return key;
  }
  const covered = text.replace(credentials, (value) => '\ufffc'.repeat(value.length));
  const masked = covered.replace(display ? displayLiterals : inputLiterals, (match, ...args) => {
    const offset = args.at(-2);
    const literal = text.slice(offset, offset + match.length);
    const gap = text.slice(previousEnd, offset);
    previousEnd = offset + literal.length;
    if (display && args[0] !== undefined) {
      const [rate, connector, version] = args;
      group++;
      const value = add(rate, true) + connector + add(version, true);
      group++;
      return value;
    }
    const numeric = quantity.test(literal);
    const movable = inlineName.test(literal) || numeric;
    const previous = originals.at(-1);
    if (!movable || structural.test(gap) || separatesValues(gap, previous, numeric)) group++;
    const key = add(literal);
    if (!movable) group++;
    return key;
  });
  if (/```|~~~/u.test(masked)) throw new Error('incomplete fence');
  const prose = masked.replace(marker, '');
  function restore(value, { display = false, byKey = false, reference = masked } = {}, entries = originals) {
    // On replay the current call has fresh random keys. Bind by the saved
    // source order, never by the order in which the translation uses them.
    const keys = reference.match(marker) ?? [];
    if (keys.length !== entries.length) throw new Error('placeholder mismatch');
    const remaining = new Map(keys.map((key, i) => [key, entries[i]]));
    let i = 0;
    let prior, end;
    const out = value.replace(marker, (token, offset) => {
      const entry = remaining.get(token);
      const expected = entries[i++];
      if (!entry || (!byKey && entry !== expected && (!display || entry.group !== expected.group)))
        throw new Error('placeholder mismatch');
      if (!byKey && prior?.group === entry.group && (entry.paired || (entry.numeric && prior.numeric))) {
        const between = value.slice(end, offset);
        if (!between || (entry.paired && !between.trim()) || /[\r\n\[\]|]/.test(between))
          throw new Error('placeholder mismatch');
      }
      prior = entry;
      end = offset + token.length;
      remaining.delete(token);
      return entry.literal;
    });
    if (i !== entries.length || /[⟦⟧]/.test(out)) throw new Error('lost placeholder');
    return out;
  }
  // Use this call's keys only, and only in the paragraph that owns them.
  function paragraphs() {
    const parts = masked.trim().split(/\r?\n[ \t]*\r?\n/);
    let start = 0;
    return parts.map((reference) => {
      const length = reference.match(marker)?.length ?? 0;
      const entries = originals.slice(start, start + length);
      start += length;
      return (value) => restore(value, { display: true, reference }, entries);
    });
  }
  return { masked, prose, restore, originals, paragraphs };
}

// Only the UI adapter may display a partial result. This is never a
// successful translation for purposes of persistence, caching or delivery.
export class PartialDisplayError extends Error {
  constructor(display) {
    super('incomplete display');
    this.display = display;
  }
}
