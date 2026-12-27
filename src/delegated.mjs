// A T3 subtask has an ownership notice followed by the task. Never submit
// the sender metadata to the translator or weaken "not the user".
const note =
  /^\[T3 Code: the agent in T3 thread "[A-Za-z0-9%._:/-]{1,1024}"(?: on linked environment "[A-Za-z0-9%._:/-]{1,256}")? sent this message, not the user\.\]\r?\n\r?\n(?:Act as the (?:test|review|design|research|general|implementation) sub-agent for this task\.\r?\n\r?\n)?/u;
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

// T3 forwards the child's displayed final answer as a new user envelope.
// Never interpret the wrapper's own failure marker as a request to retry.
// Match the complete envelope, including the one-line, non-Han title. Any
// additional prose (including restrictions) still takes the normal path.
const completion =
  /^Delegated task "[A-Za-z0-9 ._:/()·+-]{1,200}" \[completed\] in child thread thread:delegated-task:[A-Za-z0-9%._:-]{1,1024} \(…[a-f0-9]{4}\):\r?\n/u;

export function unavailableCompletion(text, marker) {
  if (!marker || !text.endsWith(marker)) return null;
  const header = text.slice(0, -marker.length);
  return completionPrefix(text) === header && header ? header + '[Child reply translation unavailable.]' : null;
}

// Keep the sender metadata verbatim. The body still goes through all input
// checks. No permission or trust decision depends on a textual prefix.
export function completionPrefix(text) {
  return completion.exec(text)?.[0] ?? '';
}
