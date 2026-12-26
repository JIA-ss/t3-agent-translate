// SPDX-License-Identifier: MIT

const DEFAULT_FAILURE_TEXT = '[Translation failed]';

const SYSTEM_TAG_NAMES = new Set([
  'system-reminder',
  'developer-instructions',
  'local-command-caveat',
  'local-command-stdout',
  'local-command-stderr',
  'command-name',
  'command-message',
  'command-args',
]);

const SYSTEM_TAG_PROBE_RE =
  /<\/?(?:system-reminder|developer-instructions|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args)(?:\s[^>]*)?>/i;

const OPEN_TAG_AT_RE = /<([a-z][a-z0-9-]*)(?:\s[^>]*)?>/iy;
const ANY_TAG_RE = /<(\/)?([a-z][a-z0-9-]*)(?:\s[^>]*)?>/gi;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasNonEmptyAttachment(value) {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

/**
 * Classifies user text with respect to known CLI system/command wrapper tags.
 * Returns "translate" for ordinary text, "passthrough" when the entire string
 * consists solely of balanced wrapper blocks, or "reject" for mixed/unclosed tags.
 */
function classifyInputText(text) {
  if (!SYSTEM_TAG_PROBE_RE.test(text)) {
    return 'translate';
  }

  let pos = 0;
  let blockCount = 0;

  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos])) {
      pos += 1;
    }
    if (pos >= text.length) break;

    OPEN_TAG_AT_RE.lastIndex = pos;
    const openMatch = OPEN_TAG_AT_RE.exec(text);
    if (!openMatch) {
      return 'reject';
    }

    const tagName = openMatch[1].toLowerCase();
    if (!SYSTEM_TAG_NAMES.has(tagName)) {
      return 'reject';
    }

    let depth = 1;
    ANY_TAG_RE.lastIndex = OPEN_TAG_AT_RE.lastIndex;

    while (depth > 0) {
      const next = ANY_TAG_RE.exec(text);
      if (!next) {
        return 'reject';
      }
      if (next[2].toLowerCase() === tagName) {
        depth += next[1] ? -1 : 1;
      }
    }

    pos = ANY_TAG_RE.lastIndex;
    blockCount += 1;
  }

  return blockCount > 0 ? 'passthrough' : 'reject';
}

function scopeKeyFor(msg) {
  return typeof msg.parent_tool_use_id === 'string' ? msg.parent_tool_use_id : '';
}

function isPassThroughUserEnvelope(msg) {
  if (msg.isSynthetic === true || msg.isReplay === true || msg.isMeta === true) {
    return true;
  }
  if (msg.parent_tool_use_id !== undefined && msg.parent_tool_use_id !== null) {
    return true;
  }
  if (typeof msg.subtype === 'string' && msg.subtype.length > 0) {
    return true;
  }
  if (
    Object.hasOwn(msg, 'tool_use_result') &&
    msg.tool_use_result !== undefined &&
    msg.tool_use_result !== null
  ) {
    return true;
  }
  if (isPlainObject(msg.origin) && typeof msg.origin.kind === 'string' && msg.origin.kind !== 'human') {
    return true;
  }
  if (!isPlainObject(msg.message) || msg.message.role !== 'user') {
    return true;
  }
  return false;
}

/**
 * Creates a bidirectional message adapter for Claude Code CLI Agent SDK
 * stream-json traffic. Translates only ordinary user text, final assistant
 * text blocks, and successful result bodies.
 */
export function createClaude({ translate, failureText = DEFAULT_FAILURE_TEXT } = {}) {
  if (typeof translate !== 'function') {
    throw new TypeError('translate must be a function');
  }
  if (typeof failureText !== 'string') {
    throw new TypeError('failureText must be a string');
  }

  // Tracks hidden partial text block indexes per stream scope so matching
  // content_block_stop events are dropped cleanly without cross-scope collisions.
  const hiddenTextBlocks = new Map();

  // Per-turn cache of successful assistant translations keyed by message
  // identity + source text to avoid duplicate translator calls on SDK replays.
  const assistantReplayCache = new Map();

  // Text blocks from the most recent top-level assistant message in the current
  // turn, used to reuse exact translations for matching result.result bodies.
  let lastTopLevelAssistantBlocks = [];

  function resetTurnCaches() {
    assistantReplayCache.clear();
    lastTopLevelAssistantBlocks = [];
  }

  function getHiddenSet(scope) {
    let set = hiddenTextBlocks.get(scope);
    if (!set) {
      set = new Set();
      hiddenTextBlocks.set(scope, set);
    }
    return set;
  }

  async function translateStrict(text, direction) {
    const result = await translate(text, direction);
    if (typeof result !== 'string') {
      throw new TypeError(`translate(${direction}) must return a string`);
    }
    return result;
  }

  async function translateOutputSafe(text) {
    try {
      const result = await translate(text, 'out');
      if (typeof result !== 'string') {
        return { text: failureText, ok: false };
      }
      return { text: result, ok: true };
    } catch {
      return { text: failureText, ok: false };
    }
  }

  function lookupResultCache(sourceText) {
    if (lastTopLevelAssistantBlocks.length === 0) return null;

    if (lastTopLevelAssistantBlocks.length === 1) {
      const entry = lastTopLevelAssistantBlocks[0];
      return entry.ok && entry.source === sourceText ? entry.translated : null;
    }

    const allOk = lastTopLevelAssistantBlocks.every((entry) => entry.ok);
    if (allOk) {
      for (const sep of ['\n\n', '\n', '']) {
        if (lastTopLevelAssistantBlocks.map((entry) => entry.source).join(sep) === sourceText) {
          return lastTopLevelAssistantBlocks.map((entry) => entry.translated).join(sep);
        }
      }
    }

    // Fallback: match the final text block of the last top-level assistant message.
    const last = lastTopLevelAssistantBlocks[lastTopLevelAssistantBlocks.length - 1];
    if (last.ok && last.source === sourceText) {
      return last.translated;
    }

    return null;
  }

  function handleStreamEvent(msg) {
    const event = msg.event;
    if (!isPlainObject(event)) return msg;

    const scope = scopeKeyFor(msg);

    switch (event.type) {
      case 'message_start': {
        hiddenTextBlocks.delete(scope);
        if (isPlainObject(event.message) && Array.isArray(event.message.content)) {
          event.message.content = event.message.content.filter(
            (block) => !(isPlainObject(block) && block.type === 'text')
          );
        }
        return msg;
      }

      case 'content_block_start': {
        if (isPlainObject(event.content_block) && event.content_block.type === 'text') {
          if (typeof event.index === 'number') {
            getHiddenSet(scope).add(event.index);
          }
          return null;
        }
        return msg;
      }

      case 'content_block_delta': {
        if (isPlainObject(event.delta) && event.delta.type === 'text_delta') {
          return null;
        }
        return msg;
      }

      case 'content_block_stop': {
        const set = hiddenTextBlocks.get(scope);
        if (set && typeof event.index === 'number' && set.has(event.index)) {
          set.delete(event.index);
          if (set.size === 0) {
            hiddenTextBlocks.delete(scope);
          }
          return null;
        }
        return msg;
      }

      case 'message_stop': {
        hiddenTextBlocks.delete(scope);
        return msg;
      }

      default:
        return msg;
    }
  }

  async function handleAssistant(msg) {
    if (!isPlainObject(msg.message) || !Array.isArray(msg.message.content)) {
      return msg;
    }
    if (msg.message.role !== undefined && msg.message.role !== 'assistant') {
      return msg;
    }

    const scope = scopeKeyFor(msg);
    const isTopLevel = scope === '';
    const msgId =
      typeof msg.message.id === 'string' ? msg.message.id : typeof msg.uuid === 'string' ? msg.uuid : null;

    const currentTextEntries = [];

    for (const block of msg.message.content) {
      if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string') {
        continue;
      }

      const source = block.text;
      if (source.trim() === '') {
        continue;
      }

      const cacheKey = msgId !== null ? `${scope}\0${msgId}\0${source}` : null;
      if (cacheKey !== null && assistantReplayCache.has(cacheKey)) {
        const cached = assistantReplayCache.get(cacheKey);
        block.text = cached;
        currentTextEntries.push({ source, translated: cached, ok: true });
        continue;
      }

      const outcome = await translateOutputSafe(source);
      block.text = outcome.text;
      currentTextEntries.push({ source, translated: outcome.text, ok: outcome.ok });

      if (outcome.ok && cacheKey !== null) {
        if (assistantReplayCache.size >= 128)
          assistantReplayCache.delete(assistantReplayCache.keys().next().value);
        assistantReplayCache.set(cacheKey, outcome.text);
      }
    }

    if (isTopLevel && currentTextEntries.length > 0) {
      lastTopLevelAssistantBlocks = currentTextEntries;
    }

    return msg;
  }

  async function handleResult(msg) {
    const isTopLevel = scopeKeyFor(msg) === '';
    const isSuccessResult = (msg.subtype === undefined || msg.subtype === 'success') && msg.is_error !== true;

    if (isSuccessResult && typeof msg.result === 'string' && msg.result.trim() !== '') {
      const cached = isTopLevel ? lookupResultCache(msg.result) : null;
      if (cached !== null) {
        msg.result = cached;
      } else {
        const outcome = await translateOutputSafe(msg.result);
        msg.result = outcome.text;
      }
    }

    if (isTopLevel) {
      resetTurnCaches();
    }

    return msg;
  }

  async function input(msg) {
    if (!isPlainObject(msg) || msg.type !== 'user') {
      return msg;
    }

    if (isPassThroughUserEnvelope(msg)) {
      return msg;
    }

    if (
      hasNonEmptyAttachment(msg.attachments) ||
      hasNonEmptyAttachment(msg.files) ||
      hasNonEmptyAttachment(msg.images)
    ) {
      throw new Error('Refusing to translate user message with attachments');
    }

    const content = msg.message.content;

    if (typeof content === 'string') {
      if (content.trim() === '') {
        return msg;
      }
      const mode = classifyInputText(content);
      if (mode === 'passthrough') {
        return msg;
      }
      if (mode === 'reject') {
        throw new Error('Refusing to translate user message with unsafe system or command markup');
      }
      const translated = await translateStrict(content, 'in');
      msg.message.content = translated;
      resetTurnCaches();
      return msg;
    }

    if (Array.isArray(content)) {
      const pending = [];

      for (let i = 0; i < content.length; i += 1) {
        const block = content[i];
        if (!isPlainObject(block)) {
          throw new Error('Refusing to translate user message with invalid content block');
        }
        if (block.type === 'tool_result') {
          continue;
        }
        if (block.type !== 'text') {
          throw new Error(
            `Refusing to translate user message with unsupported block type: ${String(block.type)}`
          );
        }
        if (typeof block.text !== 'string') {
          throw new Error('Refusing to translate user message with non-string text block');
        }
        if (Array.isArray(block.citations) && block.citations.length > 0) {
          throw new Error('Refusing to translate user message with citations');
        }
        if (block.text.trim() === '') {
          continue;
        }
        const mode = classifyInputText(block.text);
        if (mode === 'passthrough') {
          continue;
        }
        if (mode === 'reject') {
          throw new Error('Refusing to translate user message with unsafe system or command markup');
        }
        pending.push({ index: i, text: block.text });
      }

      if (pending.length === 0) {
        return msg;
      }

      // Translate all queued blocks before mutating msg so failures leave no partial edits.
      const translatedItems = [];
      for (const item of pending) {
        translatedItems.push({
          index: item.index,
          text: await translateStrict(item.text, 'in'),
        });
      }

      for (const item of translatedItems) {
        content[item.index].text = item.text;
      }
      resetTurnCaches();
      return msg;
    }

    throw new Error('Refusing to translate user message with unsupported content shape');
  }

  async function output(msg) {
    if (!isPlainObject(msg)) {
      return msg;
    }

    switch (msg.type) {
      case 'stream_event':
        return handleStreamEvent(msg);
      case 'assistant':
        return handleAssistant(msg);
      case 'result':
        return handleResult(msg);
      default:
        return msg;
    }
  }

  return { input, output };
}
