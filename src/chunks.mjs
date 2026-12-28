import { streamOutput } from './stream.mjs';

export function groupChunks(adapter) {
  return { input: adapter.input, ...streamOutput('antigravity', adapter) };
}

// A blank line inside a fence belongs to the code, including in lists and quotes.
export function paragraphEnd(text) {
  if (!/\n[ \t]*\r?\n/.test(text)) return 0;
  let fence = '', end = 0;
  const lines = /^(?:[ \t]*\r?|[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t][ \t>]*)?(`{3,}|~{3,})([^\n]*))\n/gm;
  for (const match of text.matchAll(lines)) {
    const [line, marker, info] = match;
    if (!marker) {
      if (!fence && match.index) end = match.index + line.length;
    } else if (fence) {
      if (marker.startsWith(fence) && !info.trim()) fence = '';
    } else if (!marker.startsWith('`') || !info.includes('`')) fence = marker;
  }
  return end;
}

// A tool notification or the size limit can flush half of a code block. Leave
// such a half untouched and remember its delimiter until a line closes it.
// Everything between goes to the translator once, with its own blocks masked.
export async function renderChunk(state, text, render) {
  if (typeof text !== 'string') return text;
  let from = state.fence ? text.length : 0;
  let to = text.length;
  let carried = !!state.fence;
  for (const match of text.matchAll(/^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})([^\n]*)(?:\n|$)/gm)) {
    const [line, marker, info] = match;
    if (state.fence) {
      if (!marker.startsWith(state.fence) || info.trim()) continue;
      state.fence = '';
      to = text.length;
      if (carried) from = match.index + line.length;
      carried = false;
    } else if (!marker.startsWith('`') || !info.includes('`')) {
      state.fence = marker;
      to = match.index;
    }
  }
  return text.slice(0, from) + (to > from ? await render(text.slice(from, to)) + text.slice(to) : text.slice(from));
}
