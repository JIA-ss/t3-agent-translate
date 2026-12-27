// T3 sends quoted replies as JSON after the message. Translate the strings in
// that block one by one, so the JSON around them keeps every byte.
const block = /<assistant_citations>\n[\s\S]*?\n<\/assistant_citations>/;
const field = /("(text|prefix|suffix|comment)"[ \t]*:[ \t]*)("(?:[^"\\\r\n]|\\.)*")/g;
const encode = (value) =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

// Returns null unless the text contains a block with readable strings.
export function splitCitations(text) {
  const match = block.exec(text);
  if (!match) return null;
  const slots = [];
  try {
    for (const [, , name, json] of match[0].matchAll(field))
      // The user's own words must be translated. A quote is only a reference.
      slots.push({ text: JSON.parse(json), own: name === 'comment' });
  } catch {
    return null;
  }
  return {
    head: text.slice(0, match.index),
    tail: text.slice(match.index + match[0].length),
    slots,
    render(values) {
      let i = 0;
      return match[0].replace(field, (whole, key) => {
        const n = i++;
        return values[n] === slots[n].text ? whole : key + encode(values[n]);
      });
    },
  };
}
