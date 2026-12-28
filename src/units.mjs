import { randomBytes } from 'node:crypto';
import { keysOf, withoutKeys } from './protect.mjs';

const han = /\p{Script=Han}/u;
const words = (value) => withoutKeys(value).match(/[A-Za-z][A-Za-z']+/g) ?? [];

// Commands, signatures and names can stay as they are. A sentence cannot.
const code = /^\s*\$ |=>|\s=\s|[{};]\s*$/;
const sentence = (line) => !code.test(line) && words(line.replace(/\([^()]*\)|\]\[[^\]]*\]/g, ' ')).length > 3;

// Split masked text into independently translatable units and keep every byte
// of whitespace between them. Joining the unchanged units returns the input.
export function splitUnits(masked, limit = 4000, blocks = new Set()) {
  const units = [];
  const add = (text) => {
    const core = text.trim();
    if (!core) {
      if (units.length) units.at(-1).after += text;
      else units.push({ before: '', core: '', after: text });
      return;
    }
    const start = text.indexOf(core);
    units.push({ before: text.slice(0, start), core, after: text.slice(start + core.length) });
  };
  // Isolate code even when the surrounding prose has no blank line.
  function* paragraphs() {
    const blank = /(?<=\n[ \t]*\r?\n)(?![ \t]*\r?\n)/;
    let start = 0;
    for (const match of masked.matchAll(/^[ \t]*(⟦[^⟦⟧\n]*⟧)[ \t]*\r?$/gm)) {
      if (!blocks.has(match[1])) continue;
      yield* masked.slice(start, match.index).split(blank);
      yield match[0];
      start = match.index + match[0].length;
    }
    yield* masked.slice(start).split(blank);
  }
  for (const paragraph of paragraphs()) {
    if (paragraph.length <= limit) {
      add(paragraph);
      continue;
    }
    // Long lists, tables and logs split at lines, long lines at punctuation.
    let part = '';
    for (const piece of paragraph.split(/(?<=\n)/).flatMap((line) => cut(line, limit))) {
      if (part && part.length + piece.length > limit) {
        add(part);
        part = '';
      }
      part += piece;
    }
    if (part) add(part);
  }
  return units;
}
function cut(line, limit) {
  const pieces = [];
  while (line.length > limit) {
    let at = 0;
    for (const match of line.slice(0, limit).matchAll(/[。！？；，.!?;,]\s*|\s+/g)) at = match.index + match[0].length;
    if (at < limit / 2) {
      at = limit;
      // Never cut a key or a surrogate pair in half.
      const open = line.lastIndexOf('⟦', at - 1);
      if (open >= 0 && line.indexOf('⟧', open) >= at) at = open || line.indexOf('⟧') + 1;
      if (/[\ud800-\udbff]/.test(line[at - 1])) at--;
    }
    pieces.push(line.slice(0, at));
    line = line.slice(at);
  }
  return line ? [...pieces, line] : pieces;
}

const quoted = /“[^”\n]*”|"[^"\n]*"|'[^'\n]*'|‘[^’\n]*’|「[^」\n]*」|《[^》\n]*》/g;
// Chinese text can quote a foreign letter or name. Japanese, Korean and Russian
// text consists of them.
function notChinese(prose) {
  const text = prose.replace(quoted, ' ');
  const foreign = text.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]/gu) ?? [];
  return foreign.length > (text.match(/\p{Script=Han}/gu) ?? []).length / 2;
}
const english = /^(?:the|this|these|that|those|there|here|and|with|from|for|your|you|our|their|its|they|them|which|what|when|where|why|how|have|will|would|should|could|does|don't|not|please|already|only|without|before|after|then|if|can|must|is|are|it|user)$/i;
const otherLatin = /\b(?:el|los|las|que|por|para|una|favor|der|das|und|nicht|bitte|ist|eine|les|des|une|pour|dans|il|che|sono|uma|com|isso)\b/i;
const otherLetters = /(?![a-zA-Z])\p{L}/u;
function clearlyEnglish(prose) {
  if (otherLetters.test(prose)) return false;
  const list = words(prose);
  if (list.length === 1 && /^(?:ok|okay|yes|continue|thanks|done|proceed|sure|stop)$/i.test(list[0])) return true;
  return list.length >= 2 && list.filter((word) => english.test(word)).length >= Math.ceil(list.length / 5);
}
// A heading or a short list item says little about its language. In a long
// English message, such as a brief from another agent, it is English too.
export function englishMessage(prose) {
  const list = words(prose);
  const typical = list.filter((word) => english.test(word)).length;
  const short = list.filter((word) => /^(?:of|to|in|on|by|or|as|at|be|an|all|any|no)$/i.test(word)).length;
  return list.length >= 20 && typical >= 3 && typical + short >= list.length / 6;
}

export function needsTranslation(core, inbound, modelLanguage, inEnglish = false) {
  const prose = withoutKeys(core);
  if (!/\p{L}/u.test(prose)) return false;
  if (inbound)
    return (
      modelLanguage !== 'en' ||
      (inEnglish ? otherLetters.test(prose) || otherLatin.test(prose) : !clearlyEnglish(prose))
    );
  if (notChinese(prose)) return true;
  return !han.test(prose) || /(?:\b(?:hello|hi|yes|no|thanks|ok)\b|[a-z]{3,}\s+[a-z]{2,})/i.test(prose);
}

const scales = new Map(
  Object.entries({
    k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9,
    十: 10, 百: 100, 千: 1e3, 万: 1e4, 十万: 1e5, 百万: 1e6, 千万: 1e7, 亿: 1e8, 十亿: 1e9, 百亿: 1e10,
  })
);
function numbers(value) {
  const found = [];
  const pattern =
    /(\d+(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)[ \t]*(thousand|million|billion|bn|[kmb](?![a-z])|十亿|百亿|千万|百万|十万|[十百千万亿])?/gi;
  for (const [, digits, unit] of withoutKeys(value).matchAll(pattern)) {
    const number = Number(digits.replaceAll(',', ''));
    found.push(unit ? [number, number * scales.get(unit.toLowerCase())] : [number]);
  }
  return found;
}
// Chinese states a reduced price as what is left of it: "20% off" is 打 8 折 or
// 八折, and 75 折 or 七五折 leaves 75%.
function discounts(source, result) {
  const left = [...withoutKeys(result).matchAll(/(\d+(?:\.\d+)?|[一二三四五六七八九]{1,2})[ \t]*折/g)].map(([, digits]) =>
    Number(digits.replace(/[一二三四五六七八九]/g, (digit) => '一二三四五六七八九'.indexOf(digit) + 1))
  );
  return left.flatMap((value) => {
    const off = 100 - (value < 10 ? value * 10 : value);
    return numbers(source).flat().some((number) => Math.abs(number - off) < 1e-9) ? [off] : [];
  });
}
// Small counts can become words ("2 步" and "two steps"). Other values must
// survive, allowing for 万, million and digit grouping.
function lostNumber(source, result) {
  const kept = [...numbers(result).flat(), ...discounts(source, result)];
  const same = (a, b) => Math.abs(a - b) <= Math.abs(a) * 1e-9;
  return numbers(source).some(
    (options) => !(Number.isInteger(options[0]) && options[0] <= 12) && !options.some((a) => kept.some((b) => same(a, b)))
  );
}
// Line roles that Markdown gives meaning to: headings, rows, lists, quotes.
const role = (line) =>
  /^\s*\|/.test(line)
    ? '|' + line.replace(/\\\|/g, '').split('|').length
    : (/^\s*(#{1,6}(?=\s)|[-*+](?=\s)(?:\s+\[[ xX]\])?|\d+[.)](?=\s)|>)/
        .exec(line)?.[1]
        .replace(/\d+[.)]/, '1')
        .replace(/[*+]/, '-')
        .replace(/\s+/g, '') ?? '');
const shape = (value) => value.split('\n').map(role).filter(Boolean).join(' ');
const rows = (value) => value.split('\n').filter((line) => line.trim());
// Text wrapped at a fixed width can lose its line breaks: Markdown shows the
// same paragraph. Other lines must stay separate.
function sameRows(source, result) {
  const lines = rows(source);
  const wrapped = lines.filter((line, i) => {
    if (!i || role(line)) return false;
    const last = lines[i - 1].trimEnd();
    return last.length >= 50 || (/^\s*[a-z⟦([]/.test(line) && !/[.!?:;|]$/.test(last));
  }).length;
  const count = rows(result).length;
  return count <= lines.length && count >= lines.length - wrapped;
}

// An answer that stops early, or that replies instead of translating, differs
// in length far beyond what the language pair explains.
const letters = (value) => (withoutKeys(value).match(/\p{L}/gu) ?? []).length;
function wrongLength(source, result, inbound) {
  const from = letters(source);
  const to = letters(result);
  if (from > 250 && to < from * 0.12) return true;
  if (!inbound) return to > from + 60;
  const cjk = (withoutKeys(source).match(/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}]/gu) ?? []).length;
  return (cjk > 60 && to < cjk * 0.6) || to > cjk * 14 + (from - cjk) * 3 + 200;
}

// Returns null, or { reason, usable }. A usable result is retried once, and
// shown if the retry is no better. Anything else is never shown or sent.
export function inspect(source, result, { inbound, modelLanguage }) {
  const prose = withoutKeys(result);
  if (!/\p{L}/u.test(prose)) return { reason: 'untranslated reply', usable: false };
  // One line that comes back as several is an answer, not a translation.
  if (rows(source).length === 1 && rows(result).length > 1) return { reason: 'layout mismatch', usable: false };
  if (inbound) {
    if (!['ja', 'ko', 'ru'].includes(modelLanguage)) {
      // Quoted interface text and names can legitimately keep their script.
      const bare = prose.replace(quoted, ' ').replace(/\([^)\n]*\)|（[^）\n]*）/g, ' ');
      const body = /\p{L}/u.test(bare) ? bare : prose;
      const count = (body.match(/(?!\p{Script=Latin})\p{L}/gu) ?? []).length;
      if (count > words(body).length) return { reason: 'untranslated input', usable: false };
      if (count || (source === result && sentence(prose))) return { reason: 'untranslated input', usable: true };
    }
  } else if (notChinese(prose)) {
    return { reason: 'untranslated reply', usable: han.test(prose) && result !== source };
  } else if (!han.test(prose)) {
    const left = words(result);
    if (result.split('\n').some(sentence)) return { reason: 'untranslated reply', usable: false };
    // A product name or an acronym is already in its final form.
    if (left.some((word) => /^[a-z]{3,}$/.test(word))) return { reason: 'untranslated reply', usable: true };
  } else {
    const lines = new Set(source.split('\n').map((line) => line.trim()));
    if (
      result
        .split('\n')
        .some((line) => lines.has(line.trim()) && !han.test(line) && sentence(line.replace(quoted, ' ')))
    )
      return { reason: 'untranslated reply', usable: true };
  }
  if (wrongLength(source, result, inbound)) return { reason: 'length mismatch', usable: true };
  if (lostNumber(source, result)) return { reason: 'number mismatch', usable: true };
  if (!sameRows(source, result) || shape(source) !== shape(result)) return { reason: 'layout mismatch', usable: true };
  return null;
}

// Last attempt for a unit: hide its numbers too, so digits come back exactly.
export function hideNumbers(core) {
  const tag = randomBytes(5).toString('hex');
  const values = [];
  const text = core.replace(/⟦[^⟦⟧\n]*⟧|^\s*\d+[.)](?=\s)|\d+(?:[.,:]\d+)*/gm, (match) => {
    if (match.startsWith('⟦') || /[.)]$/.test(match)) return match;
    values.push(match);
    return '⟦' + tag + '_' + (values.length - 1) + '⟧';
  });
  const own = new RegExp('⟦' + tag + '_(\\d+)⟧', 'g');
  return {
    text,
    count: values.length,
    show(result) {
      const used = keysOf(result).filter((key) => key.startsWith('⟦' + tag));
      if (used.length !== values.length || new Set(used).size !== used.length) throw new Error('lost placeholder');
      return result.replace(own, (_, i) => values[i]);
    },
  };
}

export async function pool(items, size, run) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await run(items[i], i);
      }
    })
  );
}
