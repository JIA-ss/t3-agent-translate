// ACP v1/v2 message translator for local Antigravity (`agy acp`) sessions.
//
// Supported scope:
// - Input (`input(msg)`):
//   - Translates only ordinary `type: "text"` blocks inside `session/prompt`.
//   - Preserves T3-injected instruction wrapper blocks (`<t3_code_instructions>`,
//     `<t3_code_orchestration_instructions>`, `<user_request>`, `<runtime_info>`,
//     `<pull_request_linking>`, `<workspace_folders>`) verbatim without sending
//     them to `translate`.
//   - Fails closed (throws) on attachment blocks (`image`, `audio`, `resource`,
//     `resource_link`), unknown content block types, malformed prompt payloads,
//     and malformed or ambiguous T3 wrapper tags (including trailing unlabeled
//     injected text after `</runtime_info>`).
//   - Passes through all non-`session/prompt` messages untouched, preserving
//     authentication, permission, MCP, tool, session lifecycle, and metadata
//     fields (`_meta`, `annotations`, `idempotencyKey`, etc.).
// - Output (`output(msg)`):
//   - Translates assistant reply text inside `session/update` notifications for
//     both ACP v1/v2 `agent_message_chunk` (single `content` block, optional
//     `messageId` in v1) and ACP v2 `agent_message` (upsert with `content[]`).
//   - Handles session replay (`session/load`, `session/resume`) using a bounded
//     per-session/per-message cache, including accumulated chunk replay as an
//     `agent_message` upsert.
//   - Translates streaming chunks chunk-by-chunk while preserving leading and
//     trailing whitespace and skipping whitespace-only chunks. It does not
//     buffer across chunks to merge mid-word/mid-sentence boundaries or parse
//     multi-chunk fenced code blocks; callers should ensure `translate` preserves
//     inline code, paths, and identifiers.
//   - Never leaks untranslated assistant English when `translate` fails or
//     returns an invalid value: emits `failureText` once for the failing chunk
//     (suppressing subsequent chunks of the same failed message stream until a
//     replay, upsert replacement, or turn boundary resets it).
//   - Tracks ACP v1/v2 `compaction_update` and `compaction_summary_chunk`
//     notifications per `(sessionId, compactionId)` and invokes
//     `translate.compact?.(sessionId, { eventId, summary })` once per live
//     completed compaction, skipping `session/load`/`session/resume` replay,
//     incomplete/failed/cancelled/unknown statuses, and updates without a
//     reliable `sessionId` or `compactionId`. Passes compaction messages through
//     unchanged and does not infer compaction or summaries from ordinary chat,
//     thoughts, tool outputs, or `/compact` prompt text.
//   - Passes through chain-of-thought (`agent_thought*`), tool calls
//     (`tool_call*`), user echoes (`user_message*`), and all other updates,
//     requests, and responses untouched.
//
// No process spawning, networking, or CLI logic lives in this module.

const DEFAULT_FAILURE_TEXT = '[translation failed]';
const MAX_SESSIONS = 12;
const MAX_MESSAGES_PER_SESSION = 8;
const MAX_CACHE_ENTRIES_PER_MESSAGE = 8;
const MAX_PENDING_PROMPTS = 500;
const MAX_PENDING_REPLAYS = 100;
const MAX_COMPACTIONS_PER_SESSION = 64;
const MAX_COMPACTED_IDS_PER_SESSION = 256;
const MAX_COMPACTION_SUMMARY_CHARS = 128 * 1024;
const TERMINAL_FAILURE_COMPACTION_STATUSES = new Set(['failed', 'cancelled']);
const UNSCOPED_SESSION = Symbol('unscoped');

const LEADING_INSTRUCTION_TAGS = ['t3_code_instructions', 't3_code_orchestration_instructions'];

const RESERVED_WRAPPER_TAGS = [
  '<t3_code_instructions>',
  '</t3_code_instructions>',
  '<t3_code_orchestration_instructions>',
  '</t3_code_orchestration_instructions>',
  '<user_request>',
  '</user_request>',
  '<runtime_info>',
  '</runtime_info>',
  '<pull_request_linking>',
  '</pull_request_linking>',
  '<workspace_folders>',
  '</workspace_folders>',
];

const TRAILING_SECTION_TAGS = ['pull_request_linking', 'workspace_folders'];

const TURN_BOUNDARY_UPDATES = new Set([
  'tool_call',
  'tool_call_update',
  'user_message_chunk',
  'user_message',
  'usage_update',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSessionId(params) {
  if (isPlainObject(params) && typeof params.sessionId === 'string' && params.sessionId.trim().length > 0) {
    return params.sessionId;
  }
  return undefined;
}

function rpcIdKey(id) {
  if (id === undefined || id === null) return undefined;
  return typeof id === 'string' ? `s:${id}` : `n:${String(id)}`;
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function containsReservedTag(text) {
  for (const tag of RESERVED_WRAPPER_TAGS) {
    if (text.includes(tag)) return true;
  }
  return false;
}

function splitWhitespace(text) {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return {
    lead: match[1],
    core: match[2],
    trail: match[3],
  };
}

function stripOuterSingleNewline(text) {
  let lead = '';
  let trail = '';
  let inner = text;
  if (inner.startsWith('\r\n')) {
    lead = '\r\n';
    inner = inner.slice(2);
  } else if (inner.startsWith('\n')) {
    lead = '\n';
    inner = inner.slice(1);
  }
  if (inner.endsWith('\r\n')) {
    trail = '\r\n';
    inner = inner.slice(0, -2);
  } else if (inner.endsWith('\n')) {
    trail = '\n';
    inner = inner.slice(0, -1);
  }
  return { lead, inner, trail };
}

function hasAnyTrailingTag(text) {
  return (
    text.includes('<runtime_info>') ||
    text.includes('</runtime_info>') ||
    text.includes('<pull_request_linking>') ||
    text.includes('</pull_request_linking>') ||
    text.includes('<workspace_folders>') ||
    text.includes('</workspace_folders>')
  );
}

function skipWhitespaceIndex(text, start) {
  let idx = start;
  while (idx < text.length && /\s/.test(text[idx])) {
    idx += 1;
  }
  return idx;
}

/**
 * Validates that `text.slice(start)` consists exclusively of:
 * - `<runtime_info>single-line content</runtime_info>`
 * - optional `<pull_request_linking>...</pull_request_linking>`
 * - optional `<workspace_folders>...</workspace_folders>`
 * - optional trailing whitespace.
 * Returns true if valid, false otherwise.
 */
function isValidTrailingRuntimeBlock(text, start) {
  const openRuntime = '<runtime_info>';
  const closeRuntime = '</runtime_info>';
  if (!text.startsWith(openRuntime, start)) return false;

  const runtimeBodyStart = start + openRuntime.length;
  const runtimeCloseIdx = text.indexOf(closeRuntime, runtimeBodyStart);
  if (runtimeCloseIdx === -1) return false;

  const runtimeBody = text.slice(runtimeBodyStart, runtimeCloseIdx);
  if (/[\r\n]/.test(runtimeBody) || containsReservedTag(runtimeBody)) {
    return false;
  }

  let cursor = skipWhitespaceIndex(text, runtimeCloseIdx + closeRuntime.length);
  for (const tag of TRAILING_SECTION_TAGS) {
    const openTag = `<${tag}>`;
    const closeTag = `</${tag}>`;
    if (text.startsWith(openTag, cursor)) {
      const bodyStart = cursor + openTag.length;
      const closeIdx = text.indexOf(closeTag, bodyStart);
      if (closeIdx === -1) return false;
      const body = text.slice(bodyStart, closeIdx);
      if (containsReservedTag(body)) return false;
      cursor = skipWhitespaceIndex(text, closeIdx + closeTag.length);
    }
  }

  return cursor === text.length;
}

function splitTrailingRuntimeSuffix(text) {
  if (!hasAnyTrailingTag(text)) {
    return { body: text, suffix: '' };
  }

  const runtimeIdx = text.lastIndexOf('<runtime_info>');
  if (runtimeIdx === -1 || !isValidTrailingRuntimeBlock(text, runtimeIdx)) {
    throw new Error('Cannot safely isolate trailing T3 runtime metadata');
  }

  const bodyWithGap = text.slice(0, runtimeIdx);
  if (hasAnyTrailingTag(bodyWithGap)) {
    throw new Error('Ambiguous or duplicate T3 runtime metadata tags');
  }

  // Keep whitespace directly preceding `<runtime_info>` in suffix for exact round-trip.
  const trimmedEnd = bodyWithGap.replace(/\s+$/, '').length;
  return {
    body: bodyWithGap.slice(0, trimmedEnd),
    suffix: text.slice(trimmedEnd),
  };
}

/**
 * Splits a prompt text block into `{ prefix, userText, suffix }` such that
 * `prefix + userText + suffix === text`, ensuring T3-injected wrapper blocks
 * are never placed into `userText`.
 *
 * Throws if wrapper tags are malformed, unclosed, nested, duplicated, or
 * accompanied by unrecognized trailing content.
 */
function splitT3PromptText(text) {
  const leadingTag = LEADING_INSTRUCTION_TAGS.find((tag) => text.startsWith(`<${tag}>`));

  if (leadingTag !== undefined) {
    const openTag = `<${leadingTag}>`;
    const closeTag = `</${leadingTag}>`;
    const headerCloseIdx = text.indexOf(closeTag, openTag.length);
    if (headerCloseIdx === -1) {
      throw new Error(`Unclosed <${leadingTag}> wrapper`);
    }

    const afterHeader = skipWhitespaceIndex(text, headerCloseIdx + closeTag.length);
    const openUserTag = '<user_request>';
    const closeUserTag = '</user_request>';
    if (!text.startsWith(openUserTag, afterHeader)) {
      throw new Error(`Expected <user_request> after </${leadingTag}>`);
    }

    const innerStart = afterHeader + openUserTag.length;
    const afterOpenUser = text.slice(innerStart);
    const closeUserIdx = afterOpenUser.lastIndexOf(closeUserTag);
    if (closeUserIdx === -1) {
      throw new Error('Unclosed <user_request> wrapper');
    }

    const rawInner = afterOpenUser.slice(0, closeUserIdx);
    const afterCloseUser = afterOpenUser.slice(closeUserIdx + closeUserTag.length);

    let trailingSuffix = afterCloseUser;
    if (afterCloseUser.trim().length > 0) {
      const firstNonWs = skipWhitespaceIndex(afterCloseUser, 0);
      if (!isValidTrailingRuntimeBlock(afterCloseUser, firstNonWs)) {
        throw new Error('Unexpected trailing content after </user_request>');
      }
    }

    // Some T3/ACP paths place `<runtime_info>` inside `</user_request>`.
    let innerBody = rawInner;
    let innerRuntimeSuffix = '';
    if (hasAnyTrailingTag(rawInner)) {
      if (afterCloseUser.trim().length > 0) {
        throw new Error('Duplicate T3 runtime metadata inside and after <user_request>');
      }
      const splitInner = splitTrailingRuntimeSuffix(rawInner);
      innerBody = splitInner.body;
      innerRuntimeSuffix = splitInner.suffix;
    }

    if (containsReservedTag(innerBody)) {
      throw new Error('Nested or ambiguous T3 wrapper tags inside <user_request>');
    }

    const { lead, inner, trail } = stripOuterSingleNewline(innerBody);
    const prefix = text.slice(0, innerStart) + lead;
    const suffix = trail + innerRuntimeSuffix + closeUserTag + trailingSuffix;
    return { prefix, userText: inner, suffix };
  }

  if (
    text.includes('<t3_code_instructions>') ||
    text.includes('</t3_code_instructions>') ||
    text.includes('<t3_code_orchestration_instructions>') ||
    text.includes('</t3_code_orchestration_instructions>') ||
    text.includes('<user_request>') ||
    text.includes('</user_request>')
  ) {
    throw new Error('Unexpected or unanchored T3 wrapper tags in user prompt');
  }

  if (hasAnyTrailingTag(text)) {
    const { body, suffix } = splitTrailingRuntimeSuffix(text);
    if (containsReservedTag(body)) {
      throw new Error('Ambiguous T3 wrapper tags in user prompt');
    }
    return { prefix: '', userText: body, suffix };
  }

  return { prefix: '', userText: text, suffix: '' };
}

function createMessageState() {
  return {
    cache: new Map(), // coreText -> translatedCore
    mergedCache: new Map(), // accumulated rawStream -> translatedStream
    inFlight: new Map(), // scope+mode+coreText -> Promise<string>
    rawStream: '',
    translatedStream: '',
    streamCanReplayMerged: true,
    failed: false,
    epoch: 0,
  };
}

function createSessionState() {
  return {
    messages: new Map(), // messageId -> messageState
    unnamed: createMessageState(),
    compactions: new Map(), // compactionId -> compactionState
    compactedEventIds: new Map(), // compactionId -> true (bounded LRU dedup set)
  };
}

function createCompactionState() {
  return {
    status: 'in_progress',
    summaryParts: [],
    summaryChars: 0,
    summaryUnusable: false,
  };
}

function clearCompactionSummary(compaction, unusable = false) {
  compaction.summaryParts = [];
  compaction.summaryChars = 0;
  compaction.summaryUnusable = unusable;
}

function appendCompactionSummaryBlock(compaction, block) {
  if (compaction.summaryUnusable) return;
  if (!isPlainObject(block) || typeof block.type !== 'string') {
    clearCompactionSummary(compaction, true);
    return;
  }
  if (block.type !== 'text') return;
  if (typeof block.text !== 'string') {
    clearCompactionSummary(compaction, true);
    return;
  }
  if (compaction.summaryChars + block.text.length > MAX_COMPACTION_SUMMARY_CHARS) {
    clearCompactionSummary(compaction, true);
    return;
  }
  compaction.summaryParts.push(block.text);
  compaction.summaryChars += block.text.length;
}

function extractCompactionSummary(compaction) {
  if (compaction.summaryUnusable || compaction.summaryParts.length === 0) {
    return undefined;
  }
  const joined = compaction.summaryParts.join('').trim();
  return joined.length > 0 ? joined : undefined;
}

function resetStreamState(msgState) {
  msgState.rawStream = '';
  msgState.translatedStream = '';
  msgState.streamCanReplayMerged = true;
  msgState.failed = false;
}

function resetTurnState(msgState) {
  resetStreamState(msgState);
  msgState.cache.clear();
  msgState.mergedCache.clear();
  msgState.inFlight.clear();
  msgState.epoch += 1;
}

/**
 * Creates a bidirectional ACP v1/v2 message translator for local Antigravity.
 *
 * @param {object} options
 * @param {(text: string, direction: 'in' | 'out', context: { sessionId: string | undefined, replay?: true }) => Promise<string> & { compact?: (sessionId: string, event: { eventId: string | undefined, summary: string | undefined }) => Promise<unknown> | unknown }} options.translate
 * @param {string} [options.failureText]
 * @returns {{ input(msg: unknown): Promise<unknown>, output(msg: unknown): Promise<unknown> }}
 */
export function createAntigravity({ translate, failureText = DEFAULT_FAILURE_TEXT } = {}) {
  if (typeof translate !== 'function') {
    throw new TypeError('translate must be a function');
  }
  if (typeof failureText !== 'string' || failureText.length === 0) {
    throw new TypeError('failureText must be a non-empty string');
  }

  const sessions = new Map(); // sessionId | UNSCOPED_SESSION -> sessionState
  const pendingPrompts = new Map(); // rpcIdKey -> sessionId | UNSCOPED_SESSION
  const pendingReplays = new Map(); // rpcIdKey -> sessionId
  const activeReplaysBySession = new Map(); // sessionId -> Set<rpcIdKey>

  function getSession(sessionKey) {
    let state = lruGet(sessions, sessionKey);
    if (!state) {
      state = createSessionState();
      lruSet(sessions, sessionKey, state, MAX_SESSIONS);
    }
    return state;
  }

  function getMessageState(session, messageId) {
    if (messageId === null) return session.unnamed;
    let state = lruGet(session.messages, messageId);
    if (!state) {
      state = createMessageState();
      lruSet(session.messages, messageId, state, MAX_MESSAGES_PER_SESSION);
    }
    return state;
  }

  function getCompactionState(session, compactionId) {
    let state = lruGet(session.compactions, compactionId);
    if (!state) {
      state = createCompactionState();
      lruSet(session.compactions, compactionId, state, MAX_COMPACTIONS_PER_SESSION);
    }
    return state;
  }

  async function handleCompactionUpdate(sessionId, update, replay) {
    if (sessionId === undefined || !translate.compact) return;
    if (typeof update.compactionId !== 'string' || update.compactionId.trim().length === 0) {
      return;
    }

    const compactionId = update.compactionId;

    if (getSession(sessionId).compactedEventIds.has(compactionId)) return;
    if (update.sessionUpdate === 'compaction_summary_chunk') {
      const session = getSession(sessionId);
      const compaction = getCompactionState(session, compactionId);
      appendCompactionSummaryBlock(compaction, update.content);
      return;
    }

    // ACP v1 requires `status`; ACP v2 treats omitted `status` as unchanged
    // and `null` as resetting to `in_progress`. Unknown enum values remain
    // opaque and never trigger compaction. Validate before mutating state.
    const hasStatusPatch = Object.hasOwn(update, 'status') && update.status !== undefined;
    let nextStatus;
    if (hasStatusPatch) {
      if (update.status === null) {
        nextStatus = 'in_progress';
      } else if (typeof update.status === 'string' && update.status.trim().length > 0) {
        nextStatus = update.status;
      } else {
        return;
      }
    }

    const session = getSession(sessionId);
    const compaction = getCompactionState(session, compactionId);

    // Apply `summary` patch before checking completion status so a single
    // completed notification with `summary` forwards the authoritative text.
    if (Object.hasOwn(update, 'summary') && update.summary !== undefined) {
      if (update.summary === null) {
        clearCompactionSummary(compaction, false);
      } else if (Array.isArray(update.summary)) {
        clearCompactionSummary(compaction, false);
        for (const block of update.summary) {
          appendCompactionSummaryBlock(compaction, block);
        }
      } else {
        clearCompactionSummary(compaction, true);
      }
    }

    if (
      hasStatusPatch &&
      !TERMINAL_FAILURE_COMPACTION_STATUSES.has(compaction.status) &&
      compaction.status !== 'completed'
    ) {
      compaction.status = nextStatus;
    }

    if (compaction.status !== 'completed') {
      return;
    }
    session.compactions.delete(compactionId);
    lruSet(session.compactedEventIds, compactionId, true, MAX_COMPACTED_IDS_PER_SESSION);
    if (replay) {
      return;
    }

    const summary = extractCompactionSummary(compaction);
    try {
      await translate.compact?.(sessionId, { eventId: compactionId, summary });
    } catch {
      // Never drop or corrupt protocol notifications if translator compaction fails.
    }
  }

  function clearSessionFailures(sessionKey) {
    const session = lruGet(sessions, sessionKey);
    if (!session) return;
    resetStreamState(session.unnamed);
    for (const msgState of session.messages.values()) {
      resetStreamState(msgState);
    }
  }

  function clearSessionTurn(sessionKey) {
    const session = lruGet(sessions, sessionKey);
    if (!session) return;
    resetTurnState(session.unnamed);
    session.messages.clear();
  }

  function removeActiveReplayKey(sessionId, key) {
    const keys = activeReplaysBySession.get(sessionId);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) {
      activeReplaysBySession.delete(sessionId);
    }
  }

  function recordPendingReplay(id, sessionId) {
    const key = rpcIdKey(id);
    if (key === undefined || sessionId === undefined) return;
    if (pendingReplays.has(key)) {
      removeActiveReplayKey(pendingReplays.get(key), key);
      pendingReplays.delete(key);
    } else if (pendingReplays.size >= MAX_PENDING_REPLAYS) {
      const oldestKey = pendingReplays.keys().next().value;
      removeActiveReplayKey(pendingReplays.get(oldestKey), oldestKey);
      pendingReplays.delete(oldestKey);
    }
    pendingReplays.set(key, sessionId);
    let keys = activeReplaysBySession.get(sessionId);
    if (!keys) {
      keys = new Set();
      activeReplaysBySession.set(sessionId, keys);
    }
    keys.add(key);
  }

  function consumePendingReplay(id) {
    const key = rpcIdKey(id);
    if (key === undefined) return undefined;
    const sessionId = pendingReplays.get(key);
    if (sessionId !== undefined) {
      pendingReplays.delete(key);
      removeActiveReplayKey(sessionId, key);
    }
    return sessionId;
  }

  function isReplayingSession(sessionId) {
    if (sessionId === undefined) return false;
    const keys = activeReplaysBySession.get(sessionId);
    return keys !== undefined && keys.size > 0;
  }

  function recordPendingPrompt(id, sessionKey) {
    const key = rpcIdKey(id);
    if (key === undefined) return;
    if (pendingReplays.has(key)) {
      removeActiveReplayKey(pendingReplays.get(key), key);
      pendingReplays.delete(key);
    }
    lruSet(pendingPrompts, key, sessionKey, MAX_PENDING_PROMPTS);
  }

  function consumePendingPrompt(id) {
    const key = rpcIdKey(id);
    if (key === undefined) return undefined;
    const sessionKey = pendingPrompts.get(key);
    if (sessionKey !== undefined) {
      pendingPrompts.delete(key);
    }
    return sessionKey;
  }

  async function translateCoreIn(core, sessionId) {
    const result = await translate(core, 'in', { sessionId });
    if (typeof result !== 'string' || result.trim().length === 0) {
      throw new Error('Translator returned an invalid input translation');
    }
    return result.trim();
  }

  async function translateCoreOutCached(msgState, core, sessionId, replay) {
    const useCache = sessionId !== undefined;
    if (useCache) {
      const cached = lruGet(msgState.cache, core);
      if (cached !== undefined) {
        return { ok: true, text: cached };
      }
    }

    const startEpoch = msgState.epoch;
    const options = replay ? { sessionId, replay: true } : { sessionId };

    if (!useCache) {
      try {
        const result = await translate(core, 'out', options);
        if (typeof result !== 'string' || result.trim().length === 0) {
          throw new Error('Translator returned an invalid output translation');
        }
        return { ok: true, text: result.trim() };
      } catch {
        return { ok: false, text: failureText };
      }
    }

    const inFlightKey = `${replay ? 'r' : 'l'}\0${core}`;
    let pending = msgState.inFlight.get(inFlightKey);
    if (!pending) {
      pending = (async () => {
        const result = await translate(core, 'out', options);
        if (typeof result !== 'string' || result.trim().length === 0) {
          throw new Error('Translator returned an invalid output translation');
        }
        return result.trim();
      })();
      msgState.inFlight.set(inFlightKey, pending);
    }

    try {
      const translated = await pending;
      if (msgState.epoch === startEpoch) {
        lruSet(msgState.cache, core, translated, MAX_CACHE_ENTRIES_PER_MESSAGE);
      }
      return { ok: true, text: translated };
    } catch {
      return { ok: false, text: failureText };
    } finally {
      if (msgState.inFlight.get(inFlightKey) === pending) {
        msgState.inFlight.delete(inFlightKey);
      }
    }
  }

  async function translateOutputTextBlock(msgState, rawText, { isChunk, sessionId, replay }) {
    const useCache = sessionId !== undefined;
    const startEpoch = msgState.epoch;

    if (typeof rawText !== 'string') {
      msgState.streamCanReplayMerged = false;
      msgState.failed = true;
      return failureText;
    }

    if (rawText.trim().length === 0) {
      if (isChunk && useCache) {
        msgState.rawStream += rawText;
        msgState.translatedStream += rawText;
        if (msgState.streamCanReplayMerged && msgState.rawStream.length > 0) {
          lruSet(
            msgState.mergedCache,
            msgState.rawStream,
            msgState.translatedStream,
            MAX_CACHE_ENTRIES_PER_MESSAGE
          );
        }
      }
      return rawText;
    }

    const { lead, core, trail } = splitWhitespace(rawText);
    const res = await translateCoreOutCached(msgState, core, sessionId, replay);
    if (!res.ok) {
      if (msgState.epoch === startEpoch) {
        msgState.streamCanReplayMerged = false;
        msgState.failed = true;
      }
      return failureText;
    }

    const fullTranslated = lead + res.text + trail;
    if (isChunk && useCache && msgState.epoch === startEpoch) {
      if (msgState.rawStream.length + rawText.length > 32000) resetStreamState(msgState);
      msgState.rawStream += rawText;
      msgState.translatedStream += fullTranslated;
      if (msgState.streamCanReplayMerged && msgState.rawStream.length > 0) {
        lruSet(
          msgState.mergedCache,
          msgState.rawStream,
          msgState.translatedStream,
          MAX_CACHE_ENTRIES_PER_MESSAGE
        );
      }
    }
    return fullTranslated;
  }

  async function input(msg) {
    if (!isPlainObject(msg) || typeof msg.method !== 'string') {
      return msg;
    }

    if (msg.method === 'session/load' || msg.method === 'session/resume') {
      const sessionId = readSessionId(msg.params);
      if (sessionId !== undefined) {
        clearSessionFailures(sessionId);
        recordPendingReplay(msg.id, sessionId);
      }
      return msg;
    }

    if (msg.method !== 'session/prompt') {
      return msg;
    }

    if (!isPlainObject(msg.params) || !Array.isArray(msg.params.prompt)) {
      throw new Error('Invalid session/prompt params: expected params.prompt array');
    }

    const sessionId = readSessionId(msg.params);
    const sessionKey = sessionId ?? UNSCOPED_SESSION;

    const prompt = msg.params.prompt;
    const translatedTexts = new Array(prompt.length);

    // Validate and translate all blocks before mutating the message in place.
    for (let i = 0; i < prompt.length; i += 1) {
      const block = prompt[i];
      if (!isPlainObject(block) || typeof block.type !== 'string') {
        throw new Error(`Unsupported prompt content block at index ${i}`);
      }
      if (block.type !== 'text') {
        throw new Error(`Unsupported prompt content type: ${block.type}`);
      }
      if (typeof block.text !== 'string') {
        throw new Error(`Invalid text prompt content block at index ${i}`);
      }
    }
    const split = prompt.map((block) => splitT3PromptText(block.text));
    for (let i = 0; i < prompt.length; i += 1) {
      const block = prompt[i];
      const { prefix, userText, suffix } = split[i];
      if (userText.trim().length === 0) {
        translatedTexts[i] = block.text;
        continue;
      }

      const { lead, core, trail } = splitWhitespace(userText);
      const translatedCore = await translateCoreIn(core, sessionId);
      translatedTexts[i] = prefix + lead + translatedCore + trail + suffix;
    }

    for (let i = 0; i < prompt.length; i += 1) {
      prompt[i].text = translatedTexts[i];
    }

    // A new prompt starts a new turn for this session.
    const session = getSession(sessionKey);
    resetTurnState(session.unnamed);
    session.messages.clear();
    recordPendingPrompt(msg.id, sessionKey);

    return msg;
  }

  async function output(msg) {
    if (!isPlainObject(msg)) {
      return msg;
    }

    // JSON-RPC response ends tracked `session/prompt` turns and `session/load`/`session/resume` replays.
    if (msg.method === undefined && ('result' in msg || 'error' in msg)) {
      const promptSessionKey = consumePendingPrompt(msg.id);
      if (promptSessionKey !== undefined) {
        clearSessionTurn(promptSessionKey);
      }
      const replaySessionId = consumePendingReplay(msg.id);
      if (replaySessionId !== undefined && !isReplayingSession(replaySessionId)) {
        clearSessionTurn(replaySessionId);
      }
      return msg;
    }

    if (msg.method !== 'session/update') {
      return msg;
    }
    if (!isPlainObject(msg.params) || !isPlainObject(msg.params.update)) {
      return msg;
    }

    const sessionId = readSessionId(msg.params);
    const sessionKey = sessionId ?? UNSCOPED_SESSION;
    const replay = isReplayingSession(sessionId);
    const update = msg.params.update;
    const kind = update.sessionUpdate;

    if (kind === 'compaction_update' || kind === 'compaction_summary_chunk') {
      await handleCompactionUpdate(sessionId, update, replay);
      return msg;
    }

    if (TURN_BOUNDARY_UPDATES.has(kind) || (kind === 'state_update' && update.state === 'idle')) {
      const session = lruGet(sessions, sessionKey);
      if (session) {
        resetTurnState(session.unnamed);
        if (kind === 'state_update' && update.state === 'idle') {
          session.messages.clear();
        }
      }
      return msg;
    }

    if (kind !== 'agent_message_chunk' && kind !== 'agent_message') {
      return msg;
    }

    const messageId =
      typeof update.messageId === 'string' && update.messageId.length > 0 ? update.messageId : null;
    const session = getSession(sessionKey);
    const msgState = getMessageState(session, messageId);
    const useCache = sessionId !== undefined;

    if (kind === 'agent_message_chunk') {
      const content = update.content;
      if (!isPlainObject(content)) {
        return msg;
      }
      if (content.type !== 'text') {
        if (msgState.failed) return null;
        return msg;
      }

      if (msgState.failed) {
        return null;
      }

      if (useCache && typeof content.text === 'string') {
        const mergedHit = lruGet(msgState.mergedCache, content.text);
        if (mergedHit !== undefined) {
          content.text = mergedHit;
          return msg;
        }
      }

      content.text = await translateOutputTextBlock(msgState, content.text, {
        isChunk: true,
        sessionId,
        replay,
      });
      return msg;
    }

    // ACP v2 `agent_message` upsert: `content` omitted leaves unchanged;
    // `null` or `[]` clears the message.
    if (update.content === undefined) {
      return msg;
    }
    if (update.content === null) {
      resetTurnState(msgState);
      return msg;
    }
    if (!Array.isArray(update.content)) {
      return msg;
    }

    if (update.content.length === 0) {
      resetTurnState(msgState);
      return msg;
    }

    // Replay shortcut: single text block matching accumulated streamed chunks.
    if (
      useCache &&
      update.content.length === 1 &&
      isPlainObject(update.content[0]) &&
      update.content[0].type === 'text' &&
      typeof update.content[0].text === 'string'
    ) {
      const mergedHit = lruGet(msgState.mergedCache, update.content[0].text);
      if (mergedHit !== undefined) {
        msgState.failed = false;
        update.content[0].text = mergedHit;
        return msg;
      }
    }

    // An upsert replaces previously accumulated message content.
    resetTurnState(msgState);

    let failedAny = false;
    for (let i = 0; i < update.content.length; i += 1) {
      const block = update.content[i];
      if (!isPlainObject(block) || block.type !== 'text') {
        continue;
      }
      const prevFailed = msgState.failed;
      block.text = await translateOutputTextBlock(msgState, block.text, {
        isChunk: false,
        sessionId,
        replay,
      });
      if (msgState.failed && !prevFailed) {
        failedAny = true;
      }
    }

    if (failedAny) {
      msgState.failed = true;
    }
    return msg;
  }

  return { input, output };
}
