// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { paragraphEnd } from './chunks.mjs';
import { delegatedPrefix, deliverCompletions, translatePrompt } from './delegated.mjs';
import { Batch, LocalReply } from './framing.mjs';
import { PartialDisplayError } from './protect.mjs';
import { displaySentMessage, failedTool, t3Servers } from './sent-message.mjs';
import { displayFields, displayQuestions } from './questions.mjs';
import { offerable } from './suggestions.mjs';

const DEFAULT_FAILURE_TEXT = '[Translation failed]';
const MAX_TURN_SESSIONS = 16;
const UNSCOPED_SESSION = Symbol('unscoped');

const han = /\p{Script=Han}/u;
// T3 recognizes these CLI messages by their exact English wording.
const statusText = /^\s*(?:API Error\b|Goal set: |Goal active: |Goal cleared\b|No goal set\b|Stop says: )/;
const accountFaults = {
  balance: '翻译服务的账户余额不足，回复先显示英文原文。充值后会自动恢复翻译。',
  access: '翻译服务拒绝访问，密钥无效或没有权限，回复先显示英文原文。请检查插件配置。',
};
const untranslatedAnswer =
  '[The user wrote an answer, but it could not be translated because the translation service failed. Tell the user and ask for the answer again.]';
// The wrapping that Claude Code adds around the report of a subagent.
const reportHead = /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/;
const handBack = /^\[Subagent hand-back\] [^\n]* The report follows:\n/;
const reportTail =
  /(?:(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*)?(?:(?:^|\n)<usage>[^<]*<\/usage>\s*)?$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function scopeKeyFor(msg) {
  const parent = typeof msg.parent_tool_use_id === 'string' ? msg.parent_tool_use_id : '';
  return (readSessionId(msg) ?? '') + '\0' + parent;
}

// The same rule as T3: since Claude 5.1, the second of two thinking blocks in
// a message is a public progress update when a tool call follows it.
function writesUpdatesAsThinking(model) {
  const version = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(model ?? '');
  return !!version && (version[1] > 5 || (version[1] === '5' && Number(version[2] ?? 0) >= 1));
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

// Any text that travels to the model as user text is translated, whatever
// metadata surrounds it. Only results of tools stay as they are.
function carriesUserText(msg) {
  return (
    isPlainObject(msg) &&
    msg.type === 'user' &&
    isPlainObject(msg.message) &&
    msg.message.role === 'user' &&
    (msg.tool_use_result === undefined || msg.tool_use_result === null)
  );
}

// Machine text without Chinese needs no work and is no part of the dialogue.
function machineText(msg) {
  const marked =
    msg.isSynthetic === true ||
    msg.isReplay === true ||
    msg.isMeta === true ||
    hasParentToolUse(msg) ||
    !!msg.subtype ||
    (isPlainObject(msg.origin) && typeof msg.origin.kind === 'string' && msg.origin.kind !== 'human');
  return marked && !han.test(JSON.stringify(msg.message.content));
}

function echoedPrompts(msg) {
  if (Array.isArray(msg.user_message_uuids)) return msg.user_message_uuids.filter((id) => typeof id === 'string');
  return typeof msg.user_message_uuid === 'string' ? [msg.user_message_uuid] : [];
}

function boundedAdd(set, value, limit = 512) {
  if (set.size >= limit) set.delete(set.keys().next().value);
  set.add(value);
}

/**
 * Creates a bidirectional message adapter for Claude Code CLI Agent SDK
 * stream-json traffic. Translates user text on its way to the model, and on
 * its way to the user: replies, progress updates, subagent reports, questions,
 * plans, notices and successful results. Other tool traffic and errors stay as is.
 */
export function createClaude({
  translate,
  failureText = DEFAULT_FAILURE_TEXT,
  directSuggestion = false,
  sessionHint,
  partialMessages = true,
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

  // Session of this process. The launch arguments name it before `system/init`
  // does. Used for messages without `session_id` until a conflicting one appears.
  let initSessionId = sessionHint;
  const localSessionId = sessionHint || randomUUID();
  // Prompts sent to the CLI that have no result yet.
  const outstanding = new Set();
  let replying = false;
  // An interrupt also withdraws prompts that are still being translated.
  const arriving = new Set();
  const withdrawn = new WeakSet();
  let held;
  const questions = new Map();
  const agentCalls = new Set();
  const displayCalls = new Map();
  const agentTasks = new Map();
  const reports = new Map();
  let lastBlock = null;
  // A fault that only the user can remove, and the one already reported.
  let fault, told;
  const hookId = translate.compact ? 'translation-compact-' + randomUUID() : null;
  let registered = false;
  // Records of prompts sent before the CLI has named its first session.
  let unbound = null;
  let opened = false;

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
      seenMessages: new Set(),
      snapshots: new Set(),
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
    state.stream = undefined;
    state.seenMessages.clear();
    state.snapshots.clear();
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

  // Deliver one user text. A T3 note about the sender and the header of a
  // delegated result are T3's own statements and stay verbatim.
  async function deliver(text, sessionId, signal) {
    const note = delegatedPrefix(text);
    if (note) return note + (note.length < text.length ? await deliver(text.slice(note.length), sessionId, signal) : '');
    const send = async (part) => {
      const result = await (unbound && sessionId === undefined
        ? unbound.translate(part, { signal, prompt: held?.prompt })
        : translate(part, 'in', { sessionId, signal }));
      if (typeof result !== 'string' || (part.trim() && !result.trim()))
        throw new TypeError('translate(in) must return a string');
      return result;
    };
    const delivered = await deliverCompletions(text, failureText, send);
    return delivered ?? translatePrompt(text, send);
  }

  async function translateOutputSafe(text, sessionId, eventId, piece) {
    if (!text.trim()) return { text, ok: true };
    try {
      const meta = eventId ? { sessionId, eventId } : { sessionId };
      if (piece) Object.assign(meta, { signal: piece.signal, piece });
      const result = await translate(text, 'out', meta);
      if (typeof result !== 'string' || !result.trim() || result === failureText) {
        return { text, ok: false };
      }
      fault = told = undefined;
      return { text: result, ok: true };
    } catch (error) {
      if (!piece?.signal.aborted) fault = accountFaults[error?.reason];
      if (error instanceof PartialDisplayError) return { text: error.display, ok: false, partial: true };
      return { text, ok: false };
    }
  }

  // Reports and plans can reach T3 through several messages. T3 drops a repeat
  // only if it is the same text, so show one translation everywhere.
  async function display(text, sessionId) {
    // Copies can differ in their spacing, but never inside code.
    const key = text
      .trim()
      .split('`')
      .map((part, i) => (i % 2 ? part : part.replace(/\s+/g, ' ')))
      .join('`');
    if (!key) return text;
    if (!reports.has(key)) {
      const { text: shown } = await translateOutputSafe(text, sessionId);
      if (reports.size >= 64) reports.delete(reports.keys().next().value);
      reports.set(key, shown);
    }
    return reports.get(key);
  }

  async function displayReport(text) {
    if (text.startsWith('Async agent launched successfully.')) return text;
    const tail = reportTail.exec(text)[0];
    let body = tail ? text.slice(0, -tail.length) : text;
    let head = reportHead.exec(body)?.[0] ?? '';
    body = body.slice(head.length);
    const mark = handBack.exec(body)?.[0];
    if (!mark) return head + (await display(body)) + tail;
    head += mark;
    const shown = await display(body.slice(mark.length).replace(/^ {2}/gm, ''));
    return head + shown.replace(/^(?=.)/gm, '  ') + tail;
  }

  async function displayReports(value) {
    if (typeof value === 'string') return displayReport(value);
    if (!Array.isArray(value)) return value;
    const blocks = [];
    for (const block of value)
      blocks.push(
        block?.type === 'text' && typeof block.text === 'string'
          ? { ...block, text: await displayReport(block.text) }
          : block
      );
    return blocks;
  }

  async function displayTool(block, msg, sessionId) {
    const { name, input, id } = block;
    const main = hasParentToolUse(msg) ? initSessionId ?? readSessionId(msg) : sessionId;
    const server = /^mcp__(.+)__send_to_user$/.exec(name)?.[1];
    const call = { name, sessionId: main };
    if (t3Servers.has(server)) {
      call.name = 'send_to_user';
      const parent = readSessionId(msg) ?? initSessionId;
      if (hasParentToolUse(msg)) call.sessionId = parent && parent + '/' + msg.parent_tool_use_id;
    } else if (name === 'SendUserMessage' && !hasParentToolUse(msg) && typeof input?.message === 'string') {
      call.message = await display(input.message, sessionId);
      block.input = { ...input, message: call.message };
    } else if (name === 'TodoWrite' && Array.isArray(input?.todos)) {
      await displayFields(translate, input.todos.map((todo) => [todo, 'content']), main);
      return;
    } else if (name === 'TaskCreate' || name === 'TaskUpdate') {
      await displayFields(translate, [[input, 'subject']], main);
    } else if (name !== 'TaskList') return;
    if (id) cacheDisplay(displayCalls, id, call);
  }

  // Claude shares the task store with its children. T3 parses the English
  // prefix of a text-only creation result and compares subjects verbatim.
  async function displayTasks(block, structured, call) {
    const subjects = new Map();
    const edits = [];
    function add(owner, key, prefix = '') {
      const value = owner?.[key];
      if (typeof value !== 'string') return;
      const subject = value.slice(prefix.length);
      if (!subjects.has(subject)) subjects.set(subject, { text: subject });
      edits.push(() => { owner[key] = prefix + subjects.get(subject).text; });
    }
    add(structured?.task, 'subject');
    if (Array.isArray(structured?.tasks)) for (const task of structured.tasks) add(task, 'subject');
    const echo = { value: structured };
    if (call.name === 'TaskCreate') {
      const created = (owner, key) => {
        const text = owner[key];
        const prefix = typeof text === 'string' && /^Task #\S+ created successfully: (?=.)/s.exec(text)?.[0];
        if (prefix) add(owner, key, prefix);
      };
      created(block, 'content');
      if (Array.isArray(block.content))
        for (const part of block.content) if (part?.type === 'text') created(part, 'text');
      created(echo, 'value');
    }
    await displayFields(translate, [...subjects.values()].map((slot) => [slot, 'text']), call.sessionId);
    for (const edit of edits) edit();
    return echo.value;
  }

  async function handleToolResult(msg) {
    const content = msg.message?.content;
    if (!Array.isArray(content)) return msg;
    const results = content.filter((block) => block?.type === 'tool_result');
    const reports = results.filter((block) => agentCalls.has(block.tool_use_id) && !failedTool(block));
    for (const block of results) {
      // Keep the SDK's separate report echo even beside unrelated tool results.
      const single = results.length === 1 || (reports.length === 1 && reports[0] === block);
      const structured = single ? msg.tool_use_result : undefined;
      if (failedTool(block)) continue;
      // The report of a subagent that failed or was stopped is still prose.
      const call = failedTool(structured) ? undefined : displayCalls.get(block.tool_use_id);
      if (call?.name === 'send_to_user') {
        const copies = await displaySentMessage([block.content, structured], (text) => display(text, call.sessionId));
        if (copies[0] !== block.content) block.content = copies[0];
        if (copies[1] !== structured) msg.tool_use_result = copies[1];
      } else if (call?.name === 'SendUserMessage') {
        if (typeof structured?.message === 'string') structured.message = call.message;
      } else if (call) {
        const shown = await displayTasks(block, structured, call);
        if (shown !== structured) msg.tool_use_result = shown;
      } else if (agentCalls.has(block.tool_use_id)) {
        block.content = await displayReports(block.content);
        if (isPlainObject(structured)) {
          if (structured.content !== undefined) structured.content = await displayReports(structured.content);
          if (typeof structured.result === 'string') structured.result = await displayReport(structured.result);
        }
      }
    }
    return msg;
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

  // Include any text from the start in the first Markdown scan.
  function takeInitial(msg) {
    if (hasParentToolUse(msg)) return;
    const key = readSessionId(msg) ?? initSessionId ?? UNSCOPED_SESSION;
    const block = turnStates.get(key)?.stream?.block;
    if (!block?.buffer || block.index !== msg.event.index) return;
    const initial = block.buffer;
    block.buffer = '';
    return initial;
  }

  async function handleStreamEvent(msg, piece) {
    const event = msg.event;
    if (!isPlainObject(event)) return msg;

    const scope = scopeKeyFor(msg);
    const sessionId = readSessionId(msg) ?? initSessionId;
    const turn = partialMessages && !hasParentToolUse(msg) ? getTurnState(sessionId ?? UNSCOPED_SESSION) : null;
    const stream = turn?.stream;
    const block = stream?.block;
    const index = event.index;
    switch (event.type) {
      case 'message_start': {
        hiddenTextBlocks.delete(scope);
        const id = event.message?.id;
        if (turn) {
          turn.stream = undefined;
          if (typeof id === 'string' && id.trim() && event.message.model !== '<synthetic>' && !turn.seenMessages.has(id)) {
            turn.stream = { id, starts: 0, snapshots: 0 };
            boundedAdd(turn.seenMessages, id);
          }
        }
        if (isPlainObject(event.message) && Array.isArray(event.message.content)) {
          event.message.content = event.message.content.filter(
            (block) => !(isPlainObject(block) && block.type === 'text')
          );
        }
        return msg;
      }

      case 'content_block_start': {
        if (event.content_block?.type !== 'text') return msg;
        if (!stream || !Number.isInteger(index) || index < 0) {
          if (typeof index === 'number') getHiddenSet(scope).add(index);
          return null;
        }
        const initial = event.content_block.text;
        event.content_block.text = '';
        // T3 numbers starts and snapshots separately. Reserve even an empty
        // block, but don't stream past a missing snapshot.
        const ordinal = stream.starts++;
        if (ordinal === stream.snapshots) {
          const text = typeof initial === 'string' ? initial : '';
          stream.block = {
            index, id: stream.id + ':text:' + ordinal, received: '', shown: '',
            buffer: text.length > 64000 ? null : text,
          };
        }
        return msg;
      }

      case 'content_block_delta': {
        if (hiddenTextBlocks.get(scope)?.has(index)) return null;
        if (event.delta?.type !== 'text_delta') return msg;
        const text = event.delta.text;
        if (!block || block.index !== index || block.buffer === null || typeof text !== 'string') return null;
        if (block.received.length + block.buffer.length + text.length > 64000) {
          block.buffer = null;
          return null;
        }
        block.buffer += text;
        const end = piece ? block.buffer.length : paragraphEnd(block.buffer);
        if (!end) return null;
        const part = block.buffer.slice(0, end);
        block.buffer = block.buffer.slice(end);
        const result = await translateOutputSafe(part, sessionId, block.id + ':' + (block.received.length + part.length), piece);
        if (piece?.signal.aborted) return null;
        block.received += part;
        if (!result.ok) block.failed = true;
        if (piece?.sentence && result.ok) result.text = result.text.replace(/(?<=[。！？]) +$/, '');
        if (turn.stream !== stream) return null;
        block.shown += result.text;
        event.delta.text = result.text;
        return msg;
      }

      case 'content_block_stop': {
        // The snapshot may follow the stop. Keep the displayed prefix for it.
        if (block && block.index === index) block.buffer = null;
        const set = hiddenTextBlocks.get(scope);
        if (!set?.delete(index)) return msg;
        if (!set.size) hiddenTextBlocks.delete(scope);
        return null;
      }

      case 'message_stop':
        hiddenTextBlocks.delete(scope);
        if (turn) turn.stream = undefined;
        return msg;

      default:
        return msg;
    }
  }

  async function displayNarration(msg, cache) {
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
      indexes.every(
        (i) =>
          Number.isInteger(i) &&
          i >= 0 &&
          i < content.length &&
          content[i]?.type === 'thinking' &&
          typeof content[i].thinking === 'string' &&
          content[i].thinking.trim()
      )
    ) {
      const projected = content.slice();
      for (const i of indexes) {
        const source = content[i].thinking;
        const key = msg.uuid && JSON.stringify(['narration', msg.uuid, i, source]);
        let text = key && cache.get(key);
        if (!text) {
          text = (await translateOutputSafe(source, resolveSessionId(msg))).text;
          if (key) cacheDisplay(cache, key, text);
        }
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

  async function settle(sessionId, accepted, prompts, ongoing) {
    try {
      await translate.endClaude?.(sessionId, accepted, prompts, ongoing);
      return true;
    } catch {
      process.stderr.write('t3-agent-translate: could not save confirmed dialogue.\n');
      return false;
    }
  }

  function cacheDisplay(cache, key, text) {
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(key, text);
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
    // A malformed snapshot without an id can only be associated by an
    // already visible, nonblank prefix from this session.
    const current = turnState.stream;
    if (isTopLevel && !msg.message.id && current?.block?.received.trim() &&
        msg.message.content.some((b) => b?.type === 'text' && typeof b.text === 'string' &&
          b.text.startsWith(current.block.received))) {
      msg.message.id = current.id;
    }
    const msgId =
      typeof msg.message.id === 'string' ? msg.message.id : typeof msg.uuid === 'string' ? msg.uuid : null;

    const currentTextEntries = [];
    const id = msg.message.id;
    const stream = isTopLevel && turnState.stream?.id === id ? turnState.stream : undefined;
    const repeated = isTopLevel && !!msg.uuid && turnState.snapshots.has(msg.uuid);
    if (isTopLevel && msg.uuid) boundedAdd(turnState.snapshots, msg.uuid);
    const synthetic = msg.message.model === '<synthetic>';
    // Claude is answering, so these prompts are part of its conversation. An
    // interrupt or a crash later in the turn no longer removes them from ours.
    const answered = echoedPrompts(msg);
    if (isTopLevel && !synthetic && answered.length) await settle(sessionId, true, answered, true);

    for (const block of msg.message.content) {
      if (!isPlainObject(block)) continue;
      if (block.type === 'tool_use') {
        await displayTool(block, msg, sessionId);
        if (['Agent', 'Task'].includes(block.name)) boundedAdd(agentCalls, block.id);
        if (block.name === 'ExitPlanMode' && typeof block.input?.plan === 'string')
          block.input = { ...block.input, plan: await display(block.input.plan, sessionId) };
      }
      if (isTopLevel) {
        if (
          block.type === 'thinking' &&
          id &&
          lastBlock?.id === id &&
          lastBlock.thinking &&
          !msg.narration_block_indexes &&
          writesUpdatesAsThinking(msg.message.model) &&
          typeof block.thinking === 'string'
        )
          block.thinking = await display(block.thinking, sessionId);
        lastBlock = { id, thinking: block.type === 'thinking' };
      }
      if (block.type !== 'text' || typeof block.text !== 'string') {
        continue;
      }

      // T3 counts whitespace and synthetic text too, but skips a repeated UUID.
      let partial;
      if (isTopLevel && !repeated && id) {
        boundedAdd(turnState.seenMessages, id);
        if (stream) {
          partial = stream.block;
          stream.block = undefined;
          if (++stream.snapshots > stream.starts) turnState.stream = undefined;
        }
      }
      const source = block.text;
      if (source.trim() === '') {
        continue;
      }
      if (synthetic && statusText.test(source)) {
        currentTextEntries.push({ source, translated: source });
        continue;
      }
      if (isSubagent) {
        // A subagent has a conversation of its own.
        const parent = readSessionId(msg) ?? initSessionId;
        block.text = await display(source, parent && parent + '/' + msg.parent_tool_use_id);
        continue;
      }

      const cacheKey = canUseReplayCache && msgId !== null ? `${scope}\0${msgId}\0${source}` : null;
      if (cacheKey !== null && turnState.assistantReplayCache.has(cacheKey)) {
        const cached = turnState.assistantReplayCache.get(cacheKey);
        block.text = cached;
        currentTextEntries.push({ source, translated: cached });
        continue;
      }

      const matches = partial && source.startsWith(partial.received);
      const rest = matches ? source.slice(partial.received.length) : source;
      const eventId = partial?.received ? partial.id : translate.remember && msgId;
      const outcome = await translateOutputSafe(rest, sessionId, eventId);
      block.text = matches ? partial.shown + outcome.text : outcome.text;
      if (matches && partial.received && !partial.failed && outcome.ok)
        await translate.remember?.(sessionId, msgId, source, block.text);
      currentTextEntries.push({ source, translated: block.text });

      if (cacheKey !== null && turnState.epoch === startEpoch)
        cacheDisplay(turnState.assistantReplayCache, cacheKey, block.text);
    }

    if (isTopLevel && currentTextEntries.length > 0 && turnState.epoch === startEpoch) {
      if (stream && !repeated) {
        stream.entries ??= [];
        stream.entries.push(...currentTextEntries);
        if (stream.entries.length > 128) stream.entries.splice(0, stream.entries.length - 128);
      }
      turnState.lastTopLevelAssistantBlocks = stream?.entries ?? currentTextEntries;
    }

    const projected = await displayNarration(msg, turnState.assistantReplayCache);
    // A projected thinking block advances only T3's snapshot counter.
    if (isTopLevel && projected !== msg && id) {
      boundedAdd(turnState.seenMessages, id);
      if (stream) turnState.stream = undefined;
    }
    return projected;
  }

  async function handleResult(msg) {
    const isSubagent = hasParentToolUse(msg);
    const isTopLevel = !isSubagent;
    const sessionId = resolveSessionId(msg);
    const sessionKey = isSubagent ? undefined : (sessionId ?? UNSCOPED_SESSION);
    const isSuccessResult = (msg.subtype === undefined || msg.subtype === 'success') && msg.is_error !== true;
    const background = msg.origin?.kind === 'task-notification';
    const prompts = echoedPrompts(msg);
    if (isTopLevel) {
      replying = false;
      lastBlock = null;
      if (prompts.length) for (const id of prompts) outstanding.delete(id);
      else if (!background) outstanding.clear();
    }

    if (isSuccessResult && typeof msg.result === 'string' && msg.result.trim() !== '') {
      const cached = isTopLevel ? lookupResultCache(sessionKey, msg.result) : null;
      if (cached !== null) {
        msg.result = cached;
      } else if (msg.terminal_reason !== 'api_error' && !statusText.test(msg.result)) {
        const outcome = await translateOutputSafe(msg.result, sessionId);
        msg.result = outcome.text;
      }
    }

    if (isTopLevel) {
      resetTurnCaches(sessionKey);
      if (!(await settle(sessionId, isSuccessResult, prompts.length || background ? prompts : undefined))) return msg;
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

  async function translateInput(msg, signal) {
    const content = msg.message.content;
    const sessionId = resolveSessionId(msg);
    if (typeof content === 'string') {
      if (content.trim()) msg.message.content = await deliver(content, sessionId, signal);
    } else if (Array.isArray(content)) {
      // Images, documents and tool results belong to the CLI only.
      const texts = content.filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim());
      const translateAll = async () => {
        const values = [];
        for (const block of texts) values.push(await deliver(block.text, sessionId, signal));
        return values;
      };
      const values = translate.atomic ? await translate.atomic(sessionId, translateAll) : await translateAll();
      // Edit only when every block succeeded, so a failure leaves no half.
      if (!signal?.aborted) texts.forEach((block, i) => (block.text = values[i]));
    }
    resetTurnCaches(sessionId ?? UNSCOPED_SESSION);
    return msg;
  }

  function notice(content, session_id) {
    return { type: 'system', subtype: 'informational', level: 'warning', content, uuid: randomUUID(), session_id };
  }

  function rejectInput(msg, reason) {
    if (!carriesUserText(msg)) throw Error('input blocked');
    const session_id = readSessionId(msg) ?? initSessionId ?? localSessionId;
    const prompt = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : null;
    const interrupted = reason === null;
    // T3 steers an existing turn using the same input stream. Never emit a
    // terminal result for a rejected steer and end the active task. T3 drops a
    // refused steer without a word, so a notice names the reason.
    if (outstanding.size || replying) {
      const lifecycle = {
        type: 'command_lifecycle',
        command_uuid: prompt,
        state: interrupted ? 'cancelled' : 'refused',
        ...(interrupted ? {} : { reason }),
        uuid: randomUUID(),
        session_id,
      };
      const messages = [...(prompt ? [lifecycle] : []), ...(interrupted ? [] : [notice(reason, session_id)])];
      return messages.length ? new LocalReply(...messages) : null;
    }
    // The SDK correlates results with the original prompt UUID. Keep this
    // response local: no fake request, no model cost, no history commit.
    return new LocalReply({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: [interrupted ? 'Interrupted before the message was sent.' : reason],
      ...(interrupted ? { terminal_reason: 'aborted_streaming' } : {}),
      session_id,
      uuid: randomUUID(),
      ...(prompt ? { user_message_uuid: prompt, user_message_uuids: [prompt] } : {}),
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 0,
      total_cost_usd: 0,
      stop_reason: null,
      permission_denials: [],
      modelUsage: {},
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
  }

  // Called for frames that arrive while an earlier one is being translated.
  // Returns true for those that must not wait for it.
  function urgentInput(msg) {
    const kind = msg.type === 'control_request' ? msg.request?.subtype : null;
    if (kind === 'interrupt') {
      for (const state of turnStates.values()) state.stream = undefined;
      for (const prompt of arriving) withdrawn.add(prompt);
      arriving.clear();
      held?.abort();
      return true;
    }
    if (carriesUserText(msg)) arriving.add(msg);
    if (msg.type === 'control_response') return !answersUser(msg);
    return kind === 'stop_task' || ['control_cancel_request', 'keep_alive'].includes(msg.type);
  }

  const answersUser = (msg) =>
    questions.has(msg.response?.request_id) || !!msg.response?.response?.message;

  // Return the answer to a question in Claude's own wording. Claude waits for
  // it, so without a translation the reply says so instead of staying away.
  async function handleAnswer(msg) {
    const { restore, child } = questions.get(msg.response?.request_id) ?? {};
    questions.delete(msg.response?.request_id);
    const answer = msg.response?.response;
    const translateAnswer = async (text) => {
      try {
        const meta = { sessionId: child ?? initSessionId };
        const send = () => translate(text, 'in', meta);
        return await (translate.stageClaude && !child ? translate.stageClaude(initSessionId, send) : send());
      } catch {
        return untranslatedAnswer;
      }
    };
    if (!isPlainObject(answer)) return msg;
    if (typeof answer.message === 'string' && answer.message.trim())
      answer.message = await translateAnswer(answer.message);
    if (restore && isPlainObject(answer.updatedInput))
      answer.updatedInput = await restore(answer.updatedInput, translateAnswer);
    return msg;
  }

  // Claude asks the user and submits plans through a permission request.
  async function handlePermission(msg) {
    const { tool_name: tool, input } = msg.request;
    const parent = readSessionId(msg) ?? initSessionId;
    const child = msg.request.agent_id && parent ? parent + '/' + msg.request.agent_id : undefined;
    const sessionId = msg.request.agent_id ? child : parent;
    let shown, restore;
    if (tool === 'AskUserQuestion') {
      const question = await displayQuestions(input, async (slots) => {
        try {
          if (translate.fields) return await translate.fields(slots, 'out', { sessionId });
        } catch {
          return slots.map((slot) => slot.text);
        }
        return Promise.all(slots.map((slot) => display(slot.text, sessionId)));
      });
      if (!question) return msg;
      ({ input: shown, restore } = question);
    } else if (tool === 'ExitPlanMode' && typeof input?.plan === 'string') {
      const plan = await display(input.plan, sessionId);
      shown = { ...input, plan };
      restore = (updated) => (updated.plan === plan ? { ...updated, plan: input.plan } : updated);
    } else return msg;
    if (questions.size >= 64) questions.delete(questions.keys().next().value);
    questions.set(msg.request_id, { restore, child });
    return { ...msg, request: { ...msg.request, input: shown } };
  }

  async function handleSystem(msg) {
    if (hasParentToolUse(msg)) return msg;
    switch (msg.subtype) {
      case 'compact_boundary': {
        const id = readSessionId(msg) ?? initSessionId;
        if (id)
          await translate.compact?.(id, {
            eventId: msg.uuid,
            summary: msg.compact_metadata?.compact_summary,
          });
        return msg;
      }
      case 'init': {
        const id = readSessionId(msg);
        if (id && initSessionId && id !== initSessionId) translate.moveClaude?.(initSessionId, id);
        initSessionId = id;
        const initial = unbound;
        unbound = null;
        opened = true;
        if (initial && id) await initial.commit(id);
        return msg;
      }
      case 'task_started':
        if (/agent|workflow/.test(msg.task_type ?? '') || agentCalls.has(msg.tool_use_id)) {
          if (agentTasks.size >= 256) agentTasks.delete(agentTasks.keys().next().value);
          agentTasks.set(msg.task_id, msg.description);
        }
        return msg;
      case 'task_notification':
        // T3 ignores a summary that only repeats the title.
        if (typeof msg.summary === 'string' && agentTasks.has(msg.task_id) && msg.summary !== agentTasks.get(msg.task_id))
          msg.summary = await displayReport(msg.summary);
        return msg;
      case 'notification':
        if (msg.key === 'fast-mode-overage-rejected' && typeof msg.text === 'string')
          msg.text = await display(msg.text);
        return msg;
      case 'informational':
      case 'model_refusal_fallback':
        if (typeof msg.content === 'string' && msg.level !== 'info' && !statusText.test(msg.content))
          msg.content = await display(msg.content);
        return msg;
      default:
        return msg;
    }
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
    if (msg?.type === 'control_request' && msg.request?.subtype === 'interrupt') urgentInput(msg);
    arriving.delete(msg);
    if (msg?.type === 'control_response') return handleAnswer(msg);
    if (!carriesUserText(msg) || machineText(msg)) return msg;

    const prompt = typeof msg.uuid === 'string' && msg.uuid ? msg.uuid : Symbol('prompt');
    if (withdrawn.has(msg)) return rejectInput(msg, null);
    cancelSuggestion();
    const known = readSessionId(msg) ?? initSessionId;
    // The CLI may announce its first session only after reading this input.
    const stage = unbound;
    const mark = stage?.length;
    if (!known && !opened) unbound ??= translate.stageInitial?.() ?? null;
    const controller = new AbortController();
    held = { prompt, abort: () => controller.abort() };
    const stopped = new Promise((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    const work = async () => {
      const value = await translateInput(msg, controller.signal);
      if (controller.signal.aborted) throw Error('interrupted');
      return value;
    };
    try {
      const value = await Promise.race([
        translate.stageClaude ? translate.stageClaude(known, work, prompt) : work(),
        stopped,
      ]);
      if (value === null) return rejectInput(msg, null);
      outstanding.add(prompt);
      return value;
    } catch (error) {
      if (!known && unbound) {
        unbound = stage;
        stage?.truncate(mark);
      }
      if (controller.signal.aborted) return rejectInput(msg, null);
      throw error;
    } finally {
      held = undefined;
    }
  }
  // Replies stay in English during such a fault. Say why, once.
  async function output(msg, piece) {
    const shown = await rewrite(msg, piece);
    const delta = msg?.type === 'stream_event' && msg.event?.delta?.type === 'text_delta';
    if (!fault || fault === told || !shown || (!delta && msg.type !== 'assistant')) return shown;
    told = fault;
    return new Batch([notice(fault, readSessionId(msg) ?? initSessionId ?? localSessionId), shown]);
  }
  async function rewrite(msg, piece) {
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
        return handleSystem(msg);
      case 'user':
        return handleToolResult(msg);
      case 'control_request':
        return req?.subtype === 'can_use_tool' ? handlePermission(msg) : msg;
      case 'control_cancel_request':
        questions.delete(msg.request_id);
        return msg;
      case 'prompt_suggestion': {
        if (directSuggestion) return null;
        if (typeof msg.suggestion !== 'string' || !msg.suggestion.trim()) return msg;
        if (!offerable(msg.suggestion)) return null;
        const translated = await translateOutputSafe(msg.suggestion, undefined);
        return translated.ok ? { ...msg, suggestion: translated.text } : null;
      }
      case 'stream_event':
        if (msg.event?.type === 'message_start' && !hasParentToolUse(msg)) replying = true;
        return handleStreamEvent(msg, piece);
      case 'assistant':
        unbound = null;
        opened = true;
        if (!hasParentToolUse(msg)) replying = true;
        return handleAssistant(msg);
      case 'result':
        unbound = null;
        opened = true;
        return handleResult(msg);
      default:
        return msg;
    }
  }

  return { input, output, takeInitial, rejectInput, urgentInput, close: cancelSuggestion };
}
