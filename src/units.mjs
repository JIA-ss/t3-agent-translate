import { protect, withoutKeys } from './protect.mjs';

const han = /\p{Script=Han}/u;
const words = (value) => withoutKeys(value).match(/[A-Za-z][A-Za-z']+/g) ?? [];

// Commands, signatures and names can stay as they are. A sentence cannot.
const code = /^\s*\$ |=>|\s=\s|[{};]\s*$/;
const command = /^\s*(?:[-*+]\s+)?\[?(?:npm|pnpm|yarn|git|node|python3?|go|cargo)\s+\S+/;
const signature = /^\s*(?:#+\s*)?\w+\s*\(|^\s*\[[^\]]*\]\[[^\]]*\]\s*$/;
const proseLine = (line) => !code.test(line) && !command.test(line) && !signature.test(line);
const sentence = (line) => words(line.replace(/\([^()]*\)|\]\[[^\]]*\]/g, ' ')).length > 3;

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

// Only retry prose that still reads like the source language. A reply
// remains displayable after a failed retry. A source-language prompt does not.
export function untranslated(source, result, { inbound, modelLanguage }) {
  // Unmatched paths and code spans in the answer are still not prose.
  const text = withoutKeys(result);
  const prose = (/[\x60/\\]/.test(text) ? protect(text).prose : text).replace(quoted, ' ');
  if (!/\p{L}/u.test(prose)) return null;
  const lines = prose.split('\n').filter(proseLine);
  if (inbound) {
    const bare = prose.replace(/\([^)\n]*\)|（[^）\n]*）/g, ' ');
    const body = /\p{L}/u.test(bare) ? bare : prose;
    if (['ja', 'ko', 'ru'].includes(modelLanguage))
      return han.test(body) && !notChinese(body) && source === result ? 'blocked' : null;
    const count = (body.match(/(?!\p{Script=Latin})\p{L}/gu) ?? []).length;
    if (count > words(body).length || (han.test(body) && source === result)) return 'blocked';
    if (count || (source === result && lines.some(sentence))) return 'partial';
    return null;
  }
  if (notChinese(prose)) return han.test(prose) ? 'partial' : 'untranslated';
  if (!han.test(prose)) {
    const englishLine = (line) => {
      const list = words(line);
      if (list.length > 1 && list.every((word) => /^[A-Z]/.test(word))) return false;
      return sentence(line) || clearlyEnglish(line) || list.some((word) => /^[a-z]{3,}$/.test(word) || english.test(word));
    };
    return lines.some(englishLine) ? 'untranslated' : null;
  }
  const originals = new Set(withoutKeys(source).replace(quoted, ' ').split('\n').map((line) => line.trim()));
  return lines.some((line) => originals.has(line.trim()) && !han.test(line) && sentence(line)) ? 'partial' : null;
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
