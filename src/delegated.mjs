// A T3 message can start with a note about who sent it. Never submit the
// sender metadata to the translator or weaken "not the user".
const id = '"[A-Za-z0-9%._:/-]{1,1024}"';
const note = new RegExp(
  '^\\[T3 Code: (?:the agent in T3 thread ' + id + '(?: on linked environment ' + id + ')? sent this message, not the user\\.' +
    "|this message came through T3 Code's tools, not from the user typing in this chat\\." +
    '|scheduled task ' + id + ' sent this prompt, not the user typing in this chat\\.)\\]\\r?\\n\\r?\\n' +
    '(?:Act as the (?:test|review|design|research|general|implementation) sub-agent for this task\\.\\r?\\n\\r?\\n)?',
  'u'
);
export function delegatedPrefix(text) {
  const prefix = note.exec(text)?.[0] ?? '';
  if (
    prefix &&
    /(?:\[T3 Code:|<external_|<environment_context>|<INSTRUCTIONS>|# AGENTS\.md\b)/iu.test(
      text.slice(prefix.length)
    )
  )
    throw new Error('Nested machine frame');
  return prefix;
}

// T3 forwards a child's displayed final answer as a new user envelope. One
// envelope can report several children, and T3 replaces a long result with a
// pointer to task_status. A header never depends on the child's own text.
const header =
  /Delegated task (?:"([^\r\n]{1,400}?)" )?\[(completed|failed|cancelled|interrupted)\] in child thread (thread:(delegated-task:[A-Za-z0-9%._:-]{1,1024})) \(…([\w-]{4})\)(?::\r?\n|\. Use task_status with taskId [A-Za-z0-9%._:-]{1,1024} to read the result\.(?=\r?\n\r?\n|\s*$))/uy;

// Returns null unless the whole text is a sequence of T3 reports.
export function completions(text) {
  const starts = [];
  for (const { index } of text.matchAll(/(?:^|(?<=\n\n))Delegated task /g)) {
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
// translated safely, hand Claude the pointer. Never pass on an unverified
// translation or the untranslated text, and never lose the notification.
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
