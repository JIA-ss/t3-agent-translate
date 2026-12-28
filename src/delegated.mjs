import { openFence } from './stream.mjs';
import { evidence } from './envelope.mjs';

// A T3 message can start with a note about who sent it. That is T3's own
// statement, so it stays exactly as written. A note with a Chinese title is
// ordinary text: its wording must still reach the model in its language.
const note =
  /^\s*\[T3 Code: [^\r\n]*\](?:\r?\n\r?\n|\s*$)(?:Act as the [a-z]+ sub-agent for this task\.\r?\n\r?\n)?/;
export function delegatedPrefix(text) {
  const prefix = note.exec(text)?.[0] ?? '';
  return /\p{Script=Han}/u.test(prefix) ? '' : prefix;
}

// T3 forwards a child's displayed final answer as a new user envelope. One
// envelope can report several children, and T3 replaces a long result with a
// pointer to task_status. A header never depends on the child's own text.
const header =
  /Delegated task (?:"([^\r\n]{1,400}?)" )?\[(completed|failed|cancelled|interrupted)\] in child thread (thread:(delegated-task:[A-Za-z0-9%._:-]{1,1024})) \(…([\w-]{4})\)(?::\r?\n|\. Use task_status with taskId [A-Za-z0-9%._:-]{1,1024} to read the result\.(?=\r?\n\r?\n|\s*$))/uy;

// Returns null unless the whole text is a sequence of T3 reports.
export function completions(text) {
  const starts = [];
  for (const { index } of text.matchAll(/(?:^|(?<=\n\r?\n))Delegated task /g)) {
    header.lastIndex = index;
    const match = header.exec(text);
    // The displayed suffix must belong to the same task as the thread.
    if (match && match[4].endsWith(match[5])) starts.push({ index, match });
  }
  if (starts[0]?.index !== 0) return null;
  return starts.map(({ index, match }, i) => {
    const [whole, title, status, thread, task, suffix] = match;
    const name = title && !/\p{Script=Han}/u.test(title) ? '"' + title + '" ' : '';
    const lead = 'Delegated task ' + name + '[' + status + '] in child thread ' + thread + ' (…' + suffix + ')';
    const from = index + whole.length;
    const chunk = text.slice(from, starts[i + 1]?.index);
    const body = chunk.trimEnd();
    return {
      // Keep T3's own bytes unless a Chinese title has to be left out.
      prefix: title && !name ? lead + whole.slice(whole.indexOf('(…' + suffix + ')') + suffix.length + 3) : whole,
      body,
      tail: chunk.slice(body.length),
      // T3 uses this exact form for results that do not fit in a message.
      pointer: lead + '. Use task_status with taskId node:' + task + ' to read the result.',
    };
  });
}

// A child result is a report, not a request from the user. If it cannot be
// translated, deliver T3's pointer without sending the original report.
export async function deliverCompletions(text, marker, translate) {
  const reports = completions(text);
  if (!reports) return null;
  let out = '';
  for (const { prefix, body, tail, pointer } of reports) {
    let value;
    // Never interpret the wrapper's own failure marker as a request to retry.
    if (marker && body === marker) value = prefix + '[Child reply translation unavailable.]';
    else {
      try {
        value = prefix + (body.trim() ? await translate(body) : body);
      } catch {
        value = pointer;
      }
    }
    out += value + tail;
  }
  return out;
}

// T3 can carry several steers into one user turn, separated by blank lines.
const quoted = /"(?:[^"\r\n\\]|\\.)*"/.source;
const sender = [
  `the agent in T3 thread ${quoted}(?: on linked environment ${quoted})? sent this message, not the user\\.`,
  `scheduled task ${quoted} sent this prompt, not the user typing in this chat\\.`,
  /this message came through T3 Code's tools, not from the user typing in this chat\./.source,
].join('|');

const records = new RegExp(
  /(?:^|(?<=\n\r?\n))/.source +
    '(?:' +
    [
      String.raw`\[T3 Code: (?:${sender})\](?:\r?\n\r?\n|\s*$)(?:Act as the [a-z]+ sub-agent for this task\.\r?\n\r?\n)?`,
      /User message:\r?\n/.source,
    ].join('|') +
    ')',
  'g'
);

export async function translateSection(value, translate) {
  const core = value.trim();
  if (!core) return value;
  const translated = await translate(core);
  return value.replace(core, () => translated);
}

export async function translatePrompt(text, translate) {
  const prose = (value) => translateSection(value, translate);
  let out = '';
  let start = 0;
  // Only T3's own envelopes delimit records. Preserve the original bytes
  // of an ordinary prompt, including indentation and trailing whitespace.
  if (!text.includes('User message:') && !text.includes('[T3 Code:')) return text.trim() ? translate(text) : text;
  const held = evidence(text);
  let next = 0, end = 0, scanned = 0, open;
  for (const match of text.matchAll(records)) {
    while (held[next]?.start <= match.index) end = Math.max(end, held[next++].end);
    // A note with a Chinese title is translated like any other text.
    open = openFence(text.slice(scanned, match.index), open);
    scanned = match.index;
    if (match.index < end || open || /\p{Script=Han}/u.test(match[0])) continue;
    out += (await prose(text.slice(start, match.index))) + match[0];
    start = match.index + match[0].length;
  }
  return start ? out + (await prose(text.slice(start))) : translate(text);
}
