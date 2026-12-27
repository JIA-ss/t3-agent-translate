// Claude asks questions and submits plans through permission requests. The user
// reads them in Chinese. The answer must return in Claude's own wording.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const han = /\p{Script=Han}/u;

// Two choices with the same translation could not be told apart afterwards.
function distinct(shown, sources) {
  const seen = new Set();
  return shown.map((text, i) => {
    let value = text.trim() || sources[i];
    if (seen.has(value)) value += '（' + sources[i].trim() + '）';
    seen.add(value);
    return value;
  });
}

// Returns the input to display, and a function that restores the answer.
export async function displayQuestions(input, translateFields) {
  if (!Array.isArray(input?.questions) || !input.questions.every(isObject)) return null;
  const slots = [];
  const field = (owner, name) => {
    if (typeof owner[name] === 'string' && owner[name].trim()) slots.push({ owner, name, text: owner[name] });
  };
  const shown = structuredClone(input);
  for (const question of shown.questions) {
    field(question, 'header');
    field(question, 'question');
    for (const option of Array.isArray(question.options) ? question.options.filter(isObject) : [])
      for (const name of ['label', 'description', 'preview']) field(option, name);
  }
  const values = await translateFields(slots.map(({ text }) => ({ text })));
  slots.forEach(({ owner, name }, i) => (owner[name] = values[i]));

  const asked = input.questions.map((question) => String(question.question ?? ''));
  distinct(shown.questions.map((question) => String(question.question ?? '')), asked).forEach((text, i) => {
    if (asked[i]) shown.questions[i].question = text;
  });
  const choices = input.questions.map((question, i) => {
    const options = Array.isArray(question.options) ? question.options : [];
    const own = options.map((option) => (typeof option?.label === 'string' ? option.label : ''));
    const labels = distinct(
      options.map((_, n) => shown.questions[i].options[n]?.label ?? ''),
      own
    );
    return own.flatMap((label, n) => {
      if (!label) return [];
      shown.questions[i].options[n].label = labels[n];
      return [{ label: label.trim(), shown: labels[n].trim() }];
    });
  });

  // T3 joins several labels with a comma, optionally followed by free text.
  function split(answer, options) {
    const found = [];
    let rest = answer.trim();
    const byLength = options.toSorted((a, b) => b.shown.length - a.shown.length);
    while (rest) {
      const next = byLength.find(({ shown }) => rest === shown || rest.startsWith(shown + ', '));
      if (!next) break;
      found.push(next.label);
      rest = rest.slice(next.shown.length + 2).trim();
    }
    return { found, rest };
  }
  async function answers(given, translate) {
    const out = {};
    for (const [key, value] of Object.entries(given)) {
      const i = shown.questions.findIndex((question) => String(question.question ?? '').trim() === key.trim());
      if (i < 0 || typeof value !== 'string') {
        out[key] = value;
        continue;
      }
      const { found, rest } = split(value, choices[i]);
      if (rest) found.push(han.test(rest) ? await translate(rest) : rest);
      out[asked[i].trim()] = found.join(', ');
    }
    return out;
  }
  return {
    input: shown,
    async restore(updated, translate) {
      const result = { ...updated };
      if ('questions' in updated) result.questions = input.questions;
      if (isObject(updated.answers)) result.answers = await answers(updated.answers, translate);
      if (isObject(updated.annotations)) {
        result.annotations = {};
        for (const [key, value] of Object.entries(updated.annotations)) {
          const i = shown.questions.findIndex((question) => String(question.question ?? '').trim() === key.trim());
          result.annotations[i < 0 ? key : asked[i].trim()] = value;
        }
      }
      return result;
    },
  };
}
