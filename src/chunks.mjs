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
