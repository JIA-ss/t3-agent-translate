// SPDX-License-Identifier: MIT
import { delegatedPrefix } from './delegated.mjs';
import { randomUUID } from 'node:crypto';
import { Batch, LocalReply } from './framing.mjs';

const DEFAULT_FAILURE_TEXT = '[Translation failed]';
const MAX_TURN_SESSIONS = 16;
const UNSCOPED_SESSION = Symbol('unscoped');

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

function hasParentToolUse(msg) {
  return (
    msg.parent_tool_use_id !== undefined && msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== ''
  );
}

function readSessionId(msg) {
  if (isPlainObject(msg) && typeof msg.session_id === 'string' && msg.session_id.trim().length > 0) {
    return msg.session_id;
  }
  return undefined;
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
export function createClaude({
  translate,
  failureText = DEFAULT_FAILURE_TEXT,
  directSuggestion = false,
} = {}) {
  let suggestion;
  const cancelSuggestion = () => suggestion?.abort();
  if (typeof translate !== 'function') {
    throw new TypeError('translate must be a function');
  }
  if (typeof failureText !== 'string') {
    throw new TypeError('failureText must be a string');
  }

  // Tracks hidden partial text block indexes per stream scope so matching
  // content_block_stop events are dropped cleanly without cross-scope collisions.
  const hiddenTextBlocks = new Map();

  // Current process session announced by `system/init`. Used as fallback for
  // messages missing `session_id` until a conflicting top-level session appears.
  let initSessionId = undefined;
  const hookId = translate.compact ? 'translation-compact-' + randomUUID() : null;
  let registered = false;
  let firstInput = true;
  let unbound = null;

  // Per-session turn caches so different sessions or ID-less messages never
  // reuse each other's assistant or result translations.
  const turnStates = new Map();

  function getTurnState(sessionKey) {
    let state = turnStates.get(sessionKey);
    if (state) {
      turnStates.delete(sessionKey);
      turnStates.set(sessionKey, state);
      return state;
    }
    state = {
      assistantReplayCache: new Map(),
      lastTopLevelAssistantBlocks: [],
      epoch: 0,
    };
    if (turnStates.size >= MAX_TURN_SESSIONS) {
      turnStates.delete(turnStates.keys().next().value);
    }
    turnStates.set(sessionKey, state);
    return state;
  }

  function resetTurnCaches(sessionKey) {
    const state = turnStates.get(sessionKey);
    if (!state) return;
    state.assistantReplayCache.clear();
    state.lastTopLevelAssistantBlocks = [];
    state.epoch += 1;
  }

  function resolveSessionId(msg) {
    if (hasParentToolUse(msg)) {
      return undefined;
    }
    const explicit = readSessionId(msg);
    if (explicit !== undefined) {
      if (initSessionId !== undefined && explicit !== initSessionId) {
        initSessionId = undefined;
      }
      return explicit;
    }
    return initSessionId;
  }

  function getHiddenSet(scope) {
    let set = hiddenTextBlocks.get(scope);
    if (!set) {
      set = new Set();
      hiddenTextBlocks.set(scope, set);
    }
    return set;
  }

  async function translateStrict(text, direction, sessionId) {
    const prefix = delegatedPrefix(text);
    if (prefix) return prefix + (await translate(text.slice(prefix.length), direction, {}));
    if (/^\s*\[T3 Code:/i.test(text)) {
      if (/\p{Script=Han}/u.test(text)) throw Error('Unsupported machine frame');
      return text;
    }
    const result =
      unbound && sessionId === undefined
        ? await unbound.translate(text)
        : await translate(text, direction, { sessionId });
    if (typeof result !== 'string') {
      throw new TypeError(`translate(${direction}) must return a string`);
    }
    return result;
  }

  async function translateOutputSafe(text, sessionId) {
    try {
      const result = await translate(text, 'out', { sessionId });
      if (typeof result !== 'string') {
        return { text: failureText, ok: false };
      }
      return { text: result, ok: true };
    } catch {
      return { text: failureText, ok: false };
    }
  }

  function lookupResultCache(sessionKey, sourceText) {
    const state = turnStates.get(sessionKey);
    if (!state || state.lastTopLevelAssistantBlocks.length === 0) return null;

    const blocks = state.lastTopLevelAssistantBlocks;
    if (blocks.length === 1) {
      const entry = blocks[0];
      return entry.ok && entry.source === sourceText ? entry.translated : null;
    }

    const allOk = blocks.every((entry) => entry.ok);
    if (allOk) {
      for (const sep of ['\n\n', '\n', '']) {
        if (blocks.map((entry) => entry.source).join(sep) === sourceText) {
          return blocks.map((entry) => entry.translated).join(sep);
        }
      }
    }

    // Fallback: match the final text block of the last top-level assistant message.
    const last = blocks[blocks.length - 1];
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
    const isSubagent = hasParentToolUse(msg);
    const isTopLevel = !isSubagent;
    const sessionId = resolveSessionId(msg);
    const cacheSessionKey = isSubagent
      ? (readSessionId(msg) ?? UNSCOPED_SESSION)
      : (sessionId ?? UNSCOPED_SESSION);
    const canUseReplayCache = !isSubagent || typeof msg.parent_tool_use_id === 'string';
    const turnState = getTurnState(cacheSessionKey);
    const startEpoch = turnState.epoch;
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

      const cacheKey = canUseReplayCache && msgId !== null ? `${scope}\0${msgId}\0${source}` : null;
      if (cacheKey !== null && turnState.assistantReplayCache.has(cacheKey)) {
        const cached = turnState.assistantReplayCache.get(cacheKey);
        block.text = cached;
        currentTextEntries.push({ source, translated: cached, ok: true });
        continue;
      }

      const outcome = await translateOutputSafe(source, sessionId);
      block.text = outcome.text;
      currentTextEntries.push({ source, translated: outcome.text, ok: outcome.ok });

      if (outcome.ok && cacheKey !== null && turnState.epoch === startEpoch) {
        if (turnState.assistantReplayCache.size >= 128) {
          turnState.assistantReplayCache.delete(turnState.assistantReplayCache.keys().next().value);
        }
        turnState.assistantReplayCache.set(cacheKey, outcome.text);
      }
    }

    if (isTopLevel && currentTextEntries.length > 0 && turnState.epoch === startEpoch) {
      turnState.lastTopLevelAssistantBlocks = currentTextEntries;
    }

    return msg;
  }

  async function handleResult(msg) {
    const isSubagent = hasParentToolUse(msg);
    const isTopLevel = !isSubagent;
    const sessionId = resolveSessionId(msg);
    const sessionKey = isSubagent ? undefined : (sessionId ?? UNSCOPED_SESSION);
    const isSuccessResult = (msg.subtype === undefined || msg.subtype === 'success') && msg.is_error !== true;

    if (isSuccessResult && typeof msg.result === 'string' && msg.result.trim() !== '') {
      const cached = isTopLevel ? lookupResultCache(sessionKey, msg.result) : null;
      if (cached !== null) {
        msg.result = cached;
      } else {
        const outcome = await translateOutputSafe(msg.result, sessionId);
        msg.result = outcome.text;
      }
    }

    if (isTopLevel) {
      resetTurnCaches(sessionKey);
      try {
        await translate.endClaude?.(sessionId, isSuccessResult);
      } catch {
        process.stderr.write('t3-agent-translate: could not save confirmed dialogue.\n');
        return msg;
      }
      if (isSuccessResult && directSuggestion && translate.suggest && sessionId) {
        cancelSuggestion();
        const controller = (suggestion = new AbortController());
        const draft = translate.suggest(sessionId, controller.signal).then(
          (text) =>
            text && !controller.signal.aborted
              ? { type: 'prompt_suggestion', suggestion: text, uuid: randomUUID(), session_id: sessionId }
              : null,
          () => null
        );
        return new Batch([msg], draft);
      }
    }

    return msg;
  }

  async function translateInput(msg) {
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

    unbound = firstInput && !initSessionId && !readSessionId(msg) ? translate.stageInitial?.() : null;
    firstInput = false;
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
      const sessionId = resolveSessionId(msg);
      const translated = await translateStrict(content, 'in', sessionId);
      msg.message.content = translated;
      resetTurnCaches(sessionId ?? UNSCOPED_SESSION);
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
      const sessionId = resolveSessionId(msg);
      const translateAll = async () => {
        const translatedItems = [];
        for (const item of pending) {
          translatedItems.push({
            index: item.index,
            text: await translateStrict(item.text, 'in', sessionId),
          });
        }

        return translatedItems;
      };
      const translatedItems = translate.atomic
        ? await translate.atomic(sessionId, translateAll)
        : await translateAll();
      for (const item of translatedItems) {
        content[item.index].text = item.text;
      }
      resetTurnCaches(sessionId ?? UNSCOPED_SESSION);
      return msg;
    }

    throw new Error('Refusing to translate user message with unsupported content shape');
  }

  async function input(msg) {
    // Register an SDK observer for this process only. Keep all other hooks
    // intact. No files in Claude's configuration are changed.
    if (hookId && msg?.type === 'control_request' && msg.request?.subtype === 'initialize') {
      const hooks = msg.request.hooks ?? {};
      const existing = hooks.PostCompact ?? [];
      if (isPlainObject(hooks) && Array.isArray(existing)) {
        if (!existing.some((h) => h?.hookCallbackIds?.includes(hookId))) {
          msg.request.hooks = { ...hooks, PostCompact: [...existing, { hookCallbackIds: [hookId] }] };
        }
        registered = true;
      }
      return msg;
    }
    try {
      if (msg?.type === 'user' && !isPassThroughUserEnvelope(msg)) {
        cancelSuggestion();
        if (translate.stageClaude)
          return await translate.stageClaude(readSessionId(msg) ?? initSessionId, () => translateInput(msg));
      }
      return await translateInput(msg);
    } catch (error) {
      unbound = null;
      throw error;
    }
  }
  async function output(msg) {
    if (!isPlainObject(msg)) {
      return msg;
    }

    const req = msg.request;
    if (
      registered &&
      msg.type === 'control_request' &&
      req?.subtype === 'hook_callback' &&
      req.callback_id === hookId &&
      typeof msg.request_id === 'string'
    ) {
      const info = req.input;
      const id = readSessionId(info);
      if (
        id &&
        info.hook_event_name === 'PostCompact' &&
        !info.agent_id &&
        !hasParentToolUse(msg) &&
        (!initSessionId || id === initSessionId)
      ) {
        await translate.compact(id, { eventId: msg.request_id, summary: info.compact_summary });
      }
      return new LocalReply({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response: {} },
      });
    }
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'compact_boundary' && !hasParentToolUse(msg)) {
          const id = readSessionId(msg) ?? initSessionId;
          if (id)
            await translate.compact?.(id, {
              eventId: msg.uuid,
              summary: msg.compact_metadata?.compact_summary,
            });
        }
        if (msg.subtype === 'init' && !hasParentToolUse(msg)) {
          firstInput = false;
          initSessionId = readSessionId(msg);
          const initial = unbound;
          unbound = null;
          if (initial && initSessionId) await initial.commit(initSessionId);
        }
        return msg;
      case 'prompt_suggestion': {
        if (directSuggestion) return null;
        if (typeof msg.suggestion !== 'string' || !msg.suggestion.trim()) return msg;
        const translated = await translateOutputSafe(msg.suggestion, undefined);
        return translated.ok ? { ...msg, suggestion: translated.text } : null;
      }
      case 'stream_event':
        return handleStreamEvent(msg);
      case 'assistant':
        unbound = null;
        firstInput = false;
        return handleAssistant(msg);
      case 'result':
        unbound = null;
        firstInput = false;
        return handleResult(msg);
      default:
        return msg;
    }
  }

  return { input, output, close: cancelSuggestion };
}
