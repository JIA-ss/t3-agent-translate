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
