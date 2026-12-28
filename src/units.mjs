const han = /\p{Script=Han}/u;
const words = (value) => value.match(/[A-Za-z][A-Za-z']+/g) ?? [];

// Keep the wire text intact. Only a size limit can introduce a boundary.
export function splitUnits(text, limit = 5000) {
  if (text.length <= limit) return [text];
  const units = [];
  let part = '';
  for (const line of text.split(/(?<=\n)/)) {
    for (const piece of cut(line, limit)) {
      if (part && part.length + piece.length > limit) {
        units.push(part);
        part = '';
      }
      part += piece;
    }
  }
  if (part) units.push(part);
  return units;
}

function cut(line, limit) {
  const pieces = [];
  while (line.length > limit) {
    let at = 0;
    for (const match of line.slice(0, limit).matchAll(/[。！？；，.!?;,]\s*|\s+/g)) at = match.index + match[0].length;
    if (at < limit / 2) {
      at = limit;
      // Keep a media token intact. Ordinary brackets impose no size limit.
      const open = line.lastIndexOf('⟦', at - 1);
      const close = line.indexOf('⟧', at);
      if (open > 0 && close >= at && close - open < 20 && /^⟦[a-f0-9]{10}_\d+⟧$/.test(line.slice(open, close + 1)))
        at = open;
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
function englishMessage(prose) {
  const list = words(prose);
  const typical = list.filter((word) => english.test(word)).length;
  const short = list.filter((word) => /^(?:of|to|in|on|by|or|as|at|be|an|all|any|no)$/i.test(word)).length;
  return list.length >= 20 && typical >= 3 && typical + short >= list.length / 6;
}

export function needsTranslation(prose, inbound, modelLanguage) {
  if (!/\p{L}/u.test(prose)) return false;
  if (inbound)
    return (
      modelLanguage !== 'en' ||
      (englishMessage(prose) ? otherLetters.test(prose) || otherLatin.test(prose) : !clearlyEnglish(prose))
    );
  if (notChinese(prose)) return true;
  return !han.test(prose) || /(?:\b(?:hello|hi|yes|no|thanks|ok)\b|[a-z]{3,}\s+[a-z]{2,})/i.test(prose);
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
