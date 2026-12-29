// T3 matches the untouched tool name and arguments. Only its result is prose.
export const t3Servers = new Set(['t3-code', 't3_code', 't3code', 't3-code-direct', 't3_code_direct']);
const marker = '\nCommand output:\n';

export function failedTool(value) {
  return value?.isError === true || value?.is_error === true || value?._tag === 'OrchestratorMcpFailure' ||
    value?.error != null || value?.success === false || (typeof value?.exit_code === 'number' && value.exit_code !== 0) ||
    ['failed', 'errored', 'cancelled'].includes(value?.status);
}

// Read every copy before translating. Rebuild only changed paths, and discard
// the whole edit if T3 could no longer read one of the serialized envelopes.
export async function displaySentMessage(results, display) {
  let source, shown, invalid = false;
  function envelope(root) {
    let nodes = 128, bytes = 16384;
    // ACP unwraps result, then passes its MCP content directly to readResult.
    const mcp = root?.result;
    function walk(value, depth) {
      if (invalid || depth > 4 || --nodes < 0) {
        invalid = true;
        return value;
      }
      if (typeof value === 'string') {
        if (value.length > bytes || (bytes -= Buffer.byteLength(value)) < 0) {
          invalid = true;
          return value;
        }
        let parsed;
        try {
          parsed = JSON.parse(value);
        } catch {
          return value;
        }
        const next = walk(parsed, depth + 1);
        if (next === parsed) return value;
        const json = value.replace(value.trim(), () => JSON.stringify(next));
        // T3 charges both the outer JSON and any strings parsed inside it.
        bytes += Buffer.byteLength(value) - Buffer.byteLength(json);
        if (bytes < 0) invalid = true;
        return json;
      }
      if (!value || typeof value !== 'object') return value;
      if (failedTool(value) || (Array.isArray(value) && value.length > 32)) {
        invalid = true;
        return value;
      }
      if (Array.isArray(value)) {
        let changed = false;
        const blocks = value.map((block) => {
          const nested = block?.text?.text != null;
          const text = nested ? block.text.text : block?.text;
          const next = walk(text, depth + 1);
          if (next === text) return block;
          changed = true;
          return { ...block, text: nested ? { ...block.text, text: next } : next };
        });
        return changed ? blocks : value;
      }
      let result = value;
      if (typeof value.sentMessage === 'string' && value.sentMessage.trim()) {
        source ??= value.sentMessage;
        if (source !== value.sentMessage) invalid = true;
        if (shown) result = { ...result, sentMessage: shown };
      }
      for (const key of ['structuredContent', 'content', 'result']) {
        if (value[key] == null) continue;
        const next = walk(value[key], value === mcp && key !== 'result' ? 0 : depth + 1);
        if (next !== value[key]) result = { ...result, [key]: next };
      }
      const at = typeof value.output === 'string' ? value.output.indexOf(marker) : -1;
      if (at >= 0) {
        const start = at + marker.length;
        const text = value.output.slice(start);
        const next = walk(text, depth + 1);
        if (next !== text) result = { ...result, output: value.output.slice(0, start) + next };
      }
      return result;
    }
    return walk(root, 0);
  }
  results.forEach(envelope);
  if (!source || invalid) return results;
  shown = await display(source);
  if (typeof shown !== 'string' || !shown.trim() || shown === source || shown.length > 4000) return results;
  try {
    const changed = results.map(envelope);
    return invalid ? results : changed;
  } catch {
    // A deeply nested sibling can prevent JSON serialization.
    return results;
  }
}
