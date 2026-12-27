// SPDX-License-Identifier: MIT
import { completionPrefix, delegatedPrefix, unavailableCompletion } from './delegated.mjs';
import { randomUUID } from 'node:crypto';
import { Batch, LocalReply } from './framing.mjs';
import { PartialDisplayError } from './protect.mjs';

const DEFAULT_FAILURE_TEXT = '[Translation failed]';
const MAX_TURN_SESSIONS = 16;
const UNSCOPED_SESSION = Symbol('unscoped');

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// T3 supplies local screenshots as inline image blocks. Opaque image bytes
// belong only to the selected Claude CLI, never to the text translator.
function isInlineImage(block) {
  const src = block.source;
  if (block.type !== 'image' || !isPlainObject(src) || src.type !== 'base64' ||
      !imageTypes.has(src.media_type) || typeof src.data !== 'string') return false;
  const { data } = src;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return data.length > 0 && data.length % 4 === 0 &&
    !/[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding)) &&
    Object.keys(block).every((key) => key === 'type' || key === 'source') &&
    Object.keys(src).every((key) => ['type', 'media_type', 'data'].includes(key));
}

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
 * text blocks, explicitly marked public narration and successful result bodies.
 */
export function createClaude({
  translate,
  failureText = DEFAULT_FAILURE_TEXT,
  directSuggestion = false,
  sessionHint,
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
  let awaitingResult = false;
  const localSessionId = sessionHint || randomUUID();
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
    const status = unavailableCompletion(text, failureText);
    if (status) return translate(status, direction, {});
    const prefix = delegatedPrefix(text) || completionPrefix(text);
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

  async function translateOutputSafe(text, sessionId, narration = false) {
    try {
      const result = await translate(text, 'out', { sessionId });
      if (typeof result !== 'string' || !result.trim() || result === failureText) {
        return { text, ok: false };
      }
      return { text: result, ok: true };
    } catch (error) {
      if (error instanceof PartialDisplayError)
        return { text: error.display, ok: false, partial: true };
      // Never promote a potentially sensitive reasoning block. Ordinary
      // public replies are already intended for display, even on an outage.
      if (narration && error?.message === 'possible secret') return { text: failureText, ok: false };
      return { text, ok: false };
    }
  }

  function lookupResultCache(sessionKey, sourceText) {
    const state = turnStates.get(sessionKey);
    if (!state || state.lastTopLevelAssistantBlocks.length === 0) return null;

    const blocks = state.lastTopLevelAssistantBlocks;
    // Reuse the displayed answer for the matching terminal echo, including
    // a fallback. Never retry an outage just because the SDK repeated text.
    for (const sep of ['\n\n', '\n', '']) {
      if (blocks.map((entry) => entry.source).join(sep) === sourceText) {
        return blocks.map((entry) => entry.translated).join(sep);
      }
    }

    // Fallback: match the final text block of the last top-level assistant message.
    const last = blocks[blocks.length - 1];
    if (last.source === sourceText) {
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

  async function displayNarration(msg) {
    // Claude can encode a public progress update as a signed thinking block.
    // Only the SDK's explicit narration indexes identify displayable text.
    // Project a fresh display block, never attach a signature to translated
    // text or add the update to the session transcript or final-result cache.
    const indexes = msg.narration_block_indexes;
    const content = msg.message.content;
    if (
      msg.thinking_display === 'summarized' &&
      Array.isArray(indexes) &&
      indexes.length > 0 &&
      indexes.length <= content.length &&
      new Set(indexes).size === indexes.length &&
      indexes.every((i) => Number.isInteger(i) && i >= 0 && i < content.length &&
        content[i]?.type === 'thinking' && typeof content[i].thinking === 'string' &&
        content[i].thinking.trim())
    ) {
      const projected = content.slice();
      for (const i of indexes) {
        const { text } = await translateOutputSafe(content[i].thinking, undefined, true);
        projected[i] = { type: 'text', text };
      }
      msg = { ...msg, message: { ...msg.message, content: projected } };
      delete msg.narration_block_indexes;
      if (!projected.some((block) => block?.type === 'thinking')) {
        delete msg.thinking_display;
        delete msg.thinking_duration_ms;
      }
    }

    return msg;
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
        currentTextEntries.push({ source, translated: cached });
        continue;
      }

      const outcome = await translateOutputSafe(source, sessionId);
      block.text = outcome.text;
      currentTextEntries.push({ source, translated: outcome.text });

      if (cacheKey !== null && turnState.epoch === startEpoch) {
        if (turnState.assistantReplayCache.size >= 128) {
          turnState.assistantReplayCache.delete(turnState.assistantReplayCache.keys().next().value);
        }
        turnState.assistantReplayCache.set(cacheKey, outcome.text);
      }
    }

    if (isTopLevel && currentTextEntries.length > 0 && turnState.epoch === startEpoch) {
      turnState.lastTopLevelAssistantBlocks = currentTextEntries;
    }

    return displayNarration(msg);
  }

  async function handleResult(msg) {
    const isSubagent = hasParentToolUse(msg);
    const isTopLevel = !isSubagent;
    const sessionId = resolveSessionId(msg);
    const sessionKey = isSubagent ? undefined : (sessionId ?? UNSCOPED_SESSION);
    const isSuccessResult = (msg.subtype === undefined || msg.subtype === 'success') && msg.is_error !== true;
    if (isTopLevel && msg.origin?.kind !== 'task-notification') awaitingResult = false;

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
        if (block.type === 'tool_result' || isInlineImage(block)) {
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

  function rejectInput(msg, reason) {
    if (msg?.type !== 'user' || isPassThroughUserEnvelope(msg)) throw Error('input blocked');
    const session_id = readSessionId(msg) ?? initSessionId ?? localSessionId;
    const uuid = randomUUID();
    const prompt = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
    // T3 steers an existing turn using the same input stream. Never emit
    // a terminal result for a rejected steer and end the active task.
    if (awaitingResult && prompt) {
      return new LocalReply({
        type: 'command_lifecycle', command_uuid: prompt, state: 'refused', uuid, session_id,
      });
    }
    // The SDK correlates results with the original prompt UUID. Keep this
    // response local: no fake request, no model cost, no history commit.
    return new LocalReply({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: [reason], session_id, uuid,
      ...(prompt ? { user_message_uuid: prompt, user_message_uuids: [prompt] } : {}),
      duration_ms: 0, duration_api_ms: 0, num_turns: 0, total_cost_usd: 0,
      stop_reason: null, permission_denials: [], modelUsage: {},
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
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
    const wasFirst = firstInput;
    const staged = unbound;
    try {
      if (msg?.type === 'user' && !isPassThroughUserEnvelope(msg)) {
        cancelSuggestion();
        const value = translate.stageClaude
          ? await translate.stageClaude(readSessionId(msg) ?? initSessionId, () => translateInput(msg))
          : await translateInput(msg);
        awaitingResult = true;
        return value;
      }
      return await translateInput(msg);
    } catch (error) {
      firstInput = wasFirst;
      unbound = staged;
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

  return { input, output, rejectInput, close: cancelSuggestion };
}
