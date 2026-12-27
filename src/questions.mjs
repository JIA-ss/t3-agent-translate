// Claude asks questions and submits plans through permission requests. The user
// reads them in Chinese. The answer must return in Claude's own wording.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const han = /\p{Script=Han}/u;

// Two choices with the same translation could not be told apart afterwards.
function distinct(shown, sources, taken = []) {
  const seen = new Set(taken);
  return shown.map((text, i) => {
    const plain = text.trim() || sources[i];
    let value = plain;
    if (seen.has(value)) value += '（' + sources[i].trim() + '）';
    for (let n = 2; seen.has(value); n++) value = plain + '（' + n + '）';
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

// An agent repeats a whole plan or question when one part of it changes. Reuse
// what is already on the screen, so a step keeps its wording.
const shownFields = new WeakMap();

// Fill in translated display fields. Keep the protocol moving even if the
// translator is stalled, and never apply a late result to a sent frame.
export async function displayFields(translate, fields, sessionId, timeoutMs = 15000) {
  const shown = shownFields.get(translate) ?? new Map();
  shownFields.set(translate, shown);
  const slots = fields.filter(([owner, name]) => {
    const text = owner?.[name];
    if (typeof text !== 'string' || !text.trim()) return false;
    const known = shown.get(JSON.stringify([sessionId, text]));
    if (known !== undefined) owner[name] = known;
    return known === undefined;
  });
  if (!slots.length) return;
  const input = slots.map(([owner, name]) => ({ text: owner[name] }));
  const controller = new AbortController();
  const meta = { sessionId, signal: controller.signal };
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve();
      }, timeoutMs);
    });
    const work = translate.fields
      ? translate.fields(input, 'out', meta)
      : Promise.all(input.map(async ({ text }) => translate(text, 'out', meta)));
    const values = await Promise.race([work, timeout]);
    if (Array.isArray(values) && values.length === slots.length)
      slots.forEach(([owner, name], i) => {
        if (typeof values[i] !== 'string' || !values[i].trim() || values[i] === owner[name]) return;
        if (shown.size >= 256) shown.delete(shown.keys().next().value);
        shown.set(JSON.stringify([sessionId, owner[name]]), values[i]);
        owner[name] = values[i];
      });
  } catch {
    // The original fields are still in place.
  } finally {
    clearTimeout(timer);
  }
}

export async function translateAnswer(text, translate, sessionId) {
  if (typeof text !== 'string' || !han.test(text)) return text;
  try {
    const value = await translate(text, 'in', { sessionId });
    if (typeof value === 'string' && value.trim()) return value;
  } catch {
    // The agent is waiting for a response on this request ID.
  }
  return '[The user wrote an answer, but it could not be translated because the translation service failed. Tell the user and ask for the answer again.]';
}

// Live requests use question IDs. Async messages carry the displayed title
// followed by a newline and the answer instead.
export async function codexQuestions(questions, translate, sessionId, asyncMessage = false, taken = []) {
  const fields = [];
  const title = asyncMessage ? 'title' : 'question';
  const rows = questions.filter(isObject).map((q) => {
    fields.push([q, title]);
    if (!asyncMessage) fields.push([q, 'header']);
    const labels = [];
    if (Array.isArray(q.options))
      q.options.forEach((option, i) => {
        const field = asyncMessage ? [q.options, i] : [option, 'label'];
        const [owner, name] = field;
        if (typeof owner?.[name] === 'string') {
          labels.push({ owner, name, original: owner[name] });
          fields.push(field);
        }
        if (!asyncMessage) fields.push([option, 'description']);
      });
    return { q, original: q[title], labels };
  });
  await displayFields(translate, fields, sessionId);
  const result = new Map();
  const titles = distinct(
    rows.map(({ q }) => String(q[title] ?? '')),
    rows.map(({ original }) => String(original ?? '')),
    taken
  );
  rows.forEach(({ q, original, labels }, i) => {
    if (asyncMessage && typeof original === 'string') q[title] = titles[i];
    const choices = new Map();
    const shown = distinct(
      labels.map(({ owner, name }) => owner[name]),
      labels.map(({ original }) => original)
    );
    labels.forEach(({ owner, name, original }, j) => {
      owner[name] = shown[j];
      choices.set(shown[j], original);
    });
    if (!asyncMessage || typeof original === 'string')
      result.set(asyncMessage ? q[title] : q.id, { original, choices });
  });
  return result;
}
