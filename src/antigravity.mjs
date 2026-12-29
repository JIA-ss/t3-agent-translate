import { displaySentMessage, failedTool, t3Servers } from './sent-message.mjs';
import { displayFields, translateAnswer } from './questions.mjs';
import { translatePrompt, translateSection } from './delegated.mjs';
import { evidenceOnly } from './envelope.mjs';
import { PartialDisplayError } from './protect.mjs';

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

function monitorRecord(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return (
    /^<monitor-event\s[^>]*(?:\/>|>(?:(?!<\/monitor-event>)[\s\S])*<\/monitor-event>)$/i.test(text) ||
    /^Monitor\s+(["']?)[0-9a-f-]{8,}\1\s+ended\b[^\r\n]*$/i.test(text)
  );
}

const helperPrompt =
  'Use only the input below. Do not use tools, read or write files, run commands, or ask questions.\nReturn only the requested JSON object.\n\n';
const feedback = [
  'Use `t3_feedback` only when the user asks you to send T3 feedback.',
  "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
];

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

function splitWhitespace(text) {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  // Indentation belongs to the first code line.
  if (/(?:^|\n)(?: {4}|\t)/.test(match[1])) return { lead: '', core: text.trimEnd(), trail: match[3] };
  return {
    lead: match[1],
    core: match[2],
    trail: match[3],
  };
}

// Match only T3's known sections. A new or malformed section remains ordinary input.
async function promptText(text, translate) {
  if (evidenceOnly(text)) return text;
  const wrapper =
    /^(<t3_code(_orchestration)?_instructions>[\s\S]*?<\/t3_code\2_instructions>\s*<user_request>)([\s\S]*)<\/user_request>([\s\S]*)$/.exec(
      text
    );
  const runtimeText = async (value) => {
    const runtime =
      /<runtime_info>[^\r\n]*?<\/runtime_info>(?:\s*<pull_request_linking>[\s\S]*?<\/pull_request_linking>)?/.exec(
        value
      );
    if (!runtime) return translate(value);
    let end = runtime.index + runtime[0].length;
    const rest = value.slice(end).trimStart();
    const line = feedback.find((item) => rest.startsWith(item));
    if (line) end = value.length - rest.length + line.length;
    const workspace = /^\s*<workspace_folders>[\s\S]*?<\/workspace_folders>/.exec(value.slice(end));
    if (workspace) end += workspace[0].length;
    return (
      (await translateSection(value.slice(0, runtime.index), translate)) +
      value.slice(runtime.index, end) +
      (await translateSection(value.slice(end), translate))
    );
  };
  const body = (value) => translatePrompt(value, runtimeText);
  if (!wrapper) return body(text);
  return wrapper[1] + (await translateSection(wrapper[3], body)) + '</user_request>' + (await translateSection(wrapper[4], body));
}

function createMessageState() {
  return {
    cache: new Map(), // coreText -> translatedCore
    mergedCache: new Map(), // accumulated rawStream -> translatedStream
    inFlight: new Map(), // scope+mode+coreText -> Promise<string>
    rawStream: '',
    translatedStream: '',
    streamCanReplayMerged: true,
    epoch: 0,
  };
}

function terminalSend(command) {
  if (Array.isArray(command)) command = command.filter((part) => typeof part === 'string').join(' ');
  if (typeof command !== 'string') return false;
  let end;
  for (const line of command.split('\n')) {
    if (end) {
      if (line.trim() === end) end = undefined;
      continue;
    }
    if (line.trimStart().startsWith('#')) continue;
    end = /<<-?\s*['"\\]?([^\s'"\\<>;&|()]+)/.exec(line)?.[1];
    const call = /(?:^|[\s"'=])acp-mcp-call[\s"']+([\w.-]+)(?!\S)/.exec(line);
    if (call) return call[1] === 'send_to_user';
  }
  return false;
}

function displayToolName({ title, kind, rawInput, command }) {
  if (title === 'Run update_steps' && (kind == null || kind === 'other')) return 'steps';
  const direct = /^Run(?:ning)? mcp_(t3[-_]?code)_(send_to_user|tool_call)\??$/.exec(title);
  const tool = direct?.[2] ?? rawInput?.ToolName;
  if (tool) {
    if (!t3Servers.has(direct?.[1] ?? rawInput.ServerName)) return;
    const input = direct ? rawInput : rawInput.Arguments;
    if (tool === 'send_to_user' || (tool === 'tool_call' && input?.name === 'send_to_user')) return 'send';
  } else if ([rawInput?.CommandLine, rawInput?.command, command, title].some(terminalSend)) return 'send';
}

function createSessionState() {
  return {
    tools: new Map(),
    terminals: new Map(),
    display: createMessageState(),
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
  msgState.upsert = false;
  msgState.rawStream = '';
  msgState.translatedStream = '';
  msgState.streamCanReplayMerged = true;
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

  const forms = new Map();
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
    session.helper = false;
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

  // Show the parts that were translated. Never keep them as the translation.
  const failed = (core, error) => ({ ok: false, text: error instanceof PartialDisplayError ? error.display : core });

  async function translateCoreIn(core, sessionId) {
    const result = await translate(core, 'in', { sessionId });
    if (typeof result !== 'string' || result.trim().length === 0) {
      throw new Error('Translator returned an invalid input translation');
    }
    return result;
  }

  async function translateCoreOutCached(msgState, core, sessionId, replay, piece) {
    const useCache = sessionId !== undefined && (!piece || replay);
    if (useCache) {
      const cached = lruGet(msgState.cache, core);
      if (cached !== undefined) {
        return { ok: true, text: cached };
      }
    }

    const startEpoch = msgState.epoch;
    const options = replay ? { sessionId, replay: true } : { sessionId };

    if (piece) Object.assign(options, { signal: piece.signal, piece });
    if (!useCache) {
      try {
        const result = await translate(core, 'out', options);
        if (typeof result !== 'string' || result.trim().length === 0) {
          throw new Error('Translator returned an invalid output translation');
        }
        return { ok: true, text: result };
      } catch (error) {
        return failed(core, error);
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
        return result;
      })();
      msgState.inFlight.set(inFlightKey, pending);
    }

    try {
      const translated = await pending;
      if (msgState.epoch === startEpoch) {
        lruSet(msgState.cache, core, translated, MAX_CACHE_ENTRIES_PER_MESSAGE);
      }
      return { ok: true, text: translated };
    } catch (error) {
      return failed(core, error);
    } finally {
      if (msgState.inFlight.get(inFlightKey) === pending) {
        msgState.inFlight.delete(inFlightKey);
      }
    }
  }

  async function translateOutputTextBlock(msgState, rawText, { isChunk, sessionId, replay, piece }) {
    const useCache = sessionId !== undefined;
    const startEpoch = msgState.epoch;

    if (typeof rawText !== 'string') {
      if (msgState.epoch === startEpoch) {
        msgState.streamCanReplayMerged = false;
      }
      return rawText;
    }

    let shown = rawText;
    if (rawText.trim()) {
      const { lead, core, trail } = splitWhitespace(rawText);
      if (piece) piece.lead = lead;
      const res = await translateCoreOutCached(msgState, core, sessionId, replay, piece);
      if (piece?.signal.aborted) return rawText;
      if (!res.ok && msgState.epoch === startEpoch) msgState.streamCanReplayMerged = false;
      shown = lead + res.text + (piece?.sentence && res.ok && /[。！？]$/.test(res.text) ? '' : trail);
    }
    if (isChunk && useCache && msgState.epoch === startEpoch && (piece || msgState.streamCanReplayMerged)) {
      if (msgState.rawStream.length + rawText.length > 64000) {
        resetStreamState(msgState);
        msgState.streamCanReplayMerged = false;
        return shown;
      }
      msgState.rawStream += rawText;
      msgState.translatedStream += shown;
      if (piece) {
        // The immediate upsert repeats even a fallback. Never persist a failure.
        msgState.upsert = true;
        if (!replay && msgState.streamCanReplayMerged)
          piece.remember = () => translate.remember?.(sessionId, null, msgState.rawStream, msgState.translatedStream);
      } else if (msgState.rawStream) {
        lruSet(msgState.mergedCache, msgState.rawStream, msgState.translatedStream, MAX_CACHE_ENTRIES_PER_MESSAGE);
      }
    }
    return shown;
  }

  async function showTool(update, sessionId, replay) {
    const { toolCallId: id, rawInput, rawOutput } = update;
    if (typeof id !== 'string' || !id) return;
    const child = /^([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}):.+/i.exec(id)?.[1];
    if (child && child.toLowerCase() !== sessionId?.toLowerCase()) return;
    const session = getSession(sessionId ?? UNSCOPED_SESSION);
    const previous = update.sessionUpdate === 'tool_call_update' && lruGet(session.tools, id);
    const name = displayToolName(update) ?? previous?.name;
    const linked = Array.isArray(update.content) ? update.content.filter((part) => part?.type === 'terminal') : [];
    const terminals = linked.length ? linked.map((part) => part.terminalId) : previous?.terminals;
    if (name || terminals?.length) lruSet(session.tools, id, { name, terminals }, 256);
    else session.tools.delete(id);
    const tool = name ?? (terminals?.some((key) => session.terminals.has(key)) ? 'send' : undefined);
    if (failedTool(update)) return;
    if (tool === 'steps' && Array.isArray(rawInput?.steps)) {
      await displayFields(translate, rawInput.steps.map((step) => [step, 'title']), sessionId);
    } else if (tool === 'send' && rawOutput != null) {
      [update.rawOutput] = await displaySentMessage([rawOutput], async (text) =>
        (await translateCoreOutCached(session.display, text, sessionId, replay)).text);
    }
  }

  async function showForm(msg) {
    const p = msg.params;
    const properties = p?.requestedSchema?.properties;
    if (p?.mode !== 'form' || !isPlainObject(properties)) return;
    const fields = [[p, 'message']];
    const free = new Set();
    const addLabel = (field) => {
      if (field?.title !== 'Other') fields.push([field, 'title']);
      fields.push([field, 'description']);
    };
    for (const [name, property] of Object.entries(properties)) {
      if (!isPlainObject(property)) continue;
      addLabel(property);
      const choices = property.oneOf ?? property.items?.anyOf;
      if (Array.isArray(choices)) choices.forEach(addLabel);
      else if (property.type === 'string' && !property.enum && !('const' in property)) free.add(name);
    }
    const sessionId = readSessionId(p);
    if (free.size && msg.id != null) lruSet(forms, msg.id, { free, sessionId }, MAX_PENDING_PROMPTS);
    await displayFields(translate, fields, sessionId);
  }

  async function input(msg) {
    if (msg?.method === undefined && forms.has(msg?.id)) {
      const { free, sessionId } = forms.get(msg.id);
      forms.delete(msg.id);
      const answer = msg.result?.content;
      if (msg.result?.action === 'accept' && isPlainObject(answer))
        for (const name of free)
          if (Object.hasOwn(answer, name)) answer[name] = await translateAnswer(answer[name], translate, sessionId);
      return msg;
    }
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

    const prompt = msg.params?.prompt;
    if (!Array.isArray(prompt)) return msg;
    const sessionId = readSessionId(msg.params);
    const sessionKey = sessionId ?? UNSCOPED_SESSION;
    const helper =
      prompt.length === 1 &&
      prompt[0]?.type === 'text' &&
      typeof prompt[0].text === 'string' &&
      prompt[0].text.startsWith(helperPrompt);
    const changes = [];
    if (!helper) {
      for (const block of prompt) {
        if (block?.type !== 'text' || typeof block.text !== 'string') continue;
        const text = await promptText(block.text, (core) => translateCoreIn(core, sessionId));
        changes.push([block, text]);
      }
    }
    for (const [block, text] of changes) block.text = text;

    // A new prompt starts a new turn for this session.
    const session = getSession(sessionKey);
    session.helper = helper;
    resetTurnState(session.unnamed);
    session.messages.clear();
    recordPendingPrompt(msg.id, sessionKey);

    return msg;
  }

  async function output(msg, piece) {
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

    if (passthrough(msg)) return msg;
    if (msg.method === 'session/request_permission') {
      const { toolCall, options } = msg.params ?? {};
      if (
        typeof toolCall?.toolCallId === 'string' &&
        toolCall.toolCallId.startsWith('interaction_') &&
        Array.isArray(options)
      ) {
        const fields = [[toolCall, 'title']];
        for (const option of options) if (option?.name !== 'Other') fields.push([option, 'name']);
        await displayFields(translate, fields, readSessionId(msg.params));
      }
      return msg;
    }
    if (msg.method === 'elicitation/create') {
      await showForm(msg);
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

    // A terminal link can precede its command. Retain only the matching ids.
    if (kind === 'terminal_update' && typeof update.terminalId === 'string' && update.command !== undefined) {
      const { terminals } = getSession(sessionKey);
      if (terminalSend(update.command)) lruSet(terminals, update.terminalId, true, 256);
      else terminals.delete(update.terminalId);
      return msg;
    }

    if (kind === 'plan' || kind === 'plan_update') {
      if (kind === 'plan_update' && update.plan?.type === 'markdown' && typeof update.plan.content === 'string') {
        update.plan.content = await translateOutputTextBlock(getSession(sessionKey).display, update.plan.content,
          { sessionId, replay });
        return msg;
      }
      const entries = kind === 'plan_update' ? update.plan?.entries : update.entries;
      if (Array.isArray(entries))
        await displayFields(
          translate,
          entries.map((entry) => [entry, 'content']),
          sessionId
        );
      return msg;
    }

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
      if (kind === 'tool_call' || kind === 'tool_call_update') await showTool(update, sessionId, replay);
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
        return msg;
      }

      if (useCache && typeof content.text === 'string') {
        const mergedHit = lruGet(msgState.mergedCache, content.text);
        if (mergedHit !== undefined) {
          content.text = mergedHit;
          return msg;
        }
      }

      content.text = await translateOutputTextBlock(msgState, content.text, { isChunk: true, sessionId, replay, piece });
      return piece?.signal.aborted ? null : msg;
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
      const mergedHit = msgState.upsert && msgState.rawStream === update.content[0].text
        ? msgState.translatedStream : lruGet(msgState.mergedCache, update.content[0].text);
      if (mergedHit !== undefined) {
        update.content[0].text = mergedHit;
        return msg;
      }
    }

    // An upsert replaces previously accumulated message content.
    resetTurnState(msgState);

    for (let i = 0; i < update.content.length; i += 1) {
      const block = update.content[i];
      if (!isPlainObject(block) || block.type !== 'text' || monitorRecord(block.text)) {
        continue;
      }
      block.text = await translateOutputTextBlock(msgState, block.text, { isChunk: false, sessionId, replay });
    }

    return msg;
  }

  function passthrough(msg) {
    const update = msg.params?.update;
    return (
      sessions.get(readSessionId(msg.params) ?? UNSCOPED_SESSION)?.helper === true ||
      (update?.sessionUpdate === 'agent_message_chunk' &&
        update.content?.type === 'text' &&
        monitorRecord(update.content.text))
    );
  }

  return { input, output, passthrough };
}
