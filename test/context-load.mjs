// Long-run regression. No network, account, home directory or model required.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { finalRequest, fromAgent, replyWithException, toAgent, toAgentRequest } from '../src/rules.mjs';
import { outbound, requestText } from './requests.mjs';
import { makeTranslator } from '../src/translate.mjs';
import { translatorSettings } from '../src/config.mjs';

const stateDir = await mkdtemp(join(tmpdir(), 't3-context-stress-'));
const maxChars = 12000;
const settings = translatorSettings(
  { baseUrl: 'http://localhost:1/v1', model: 'stub', context: { maxChars, stateDir } },
  ''
);
const prior = new Map();
let processed = 0,
  compactions = 0,
  reopens = 0,
  peak = 0;
// The stub answers mention translation, so later requests name the exception.
const toModel = (text) => [toAgent(''), toAgentRequest('')].some((header) => text.startsWith(header));
const source = (m) => requestText(m.content);
const size = ([request, answer]) => source(request).length + answer.content.length + 8;
// Compare both views to the original order. The stub labels every translated reply.
function stored(messages, inbound) {
  if (!inbound) return messages;
  const result = [];
  for (let i = 0; i < messages.length; i += 2) {
    const request = messages[i], answer = messages[i + 1];
    const text = source(request);
    assert.equal(request.role, 'user');
    assert.equal(answer.role, 'assistant');
    if (text.startsWith('TRANSLATED 译文')) {
      assert.equal(request.content, fromAgent(text));
      result.push(...outbound(answer.content, text, 'Simplified Chinese'));
    } else {
      assert.equal(request.content, toAgent(text));
      result.push(...outbound(text, answer.content));
    }
  }
  return result;
}
function open() {
  return makeTranslator({ ...settings, provider: 'codex' }, async (_, opts) => {
    const { messages, max_tokens } = JSON.parse(opts.body);
    if (max_tokens === 16)
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'MATCH' } }] });
    const latest = messages.at(-1).content;
    const body = requestText(latest);
    const other = body.includes('Cedar') ? 'Pear' : 'Cedar';
    const here = other === 'Pear' ? 'Cedar' : 'Pear';
    const inbound = toModel(latest);
    const history = stored(messages.slice(1, -1), inbound);
    const raw = JSON.stringify(messages);
    assert.ok(!raw.includes(other));
    assert.equal(body.includes('`sensitiveFn`'), inbound);
    let length = 0;
    for (let i = 0; i < history.length; i += 2) length += size(history.slice(i, i + 2));
    peak = Math.max(peak, length);
    assert.ok(length < maxChars);
    const prev = prior.get(here);
    if (prev && history.length < prev.length) {
      compactions++;
      assert.ok(history.some((m) => m.content.includes('术语指的是')));
      assert.deepEqual(history.slice(-2), prev.slice(-2));
    } else if (prev) assert.deepEqual(history, prev);
    processed++;
    const literals = body.match(/`sensitiveFn`/g) ?? [];
    const content = [
      inbound ? 'TRANSLATED safe prompt. Do not modify settings.' : 'TRANSLATED 译文',
      ...literals,
      ...(body.match(/\d+/g) ?? []),
    ].join(' ');
    prior.set(here, [...history, ...outbound(body, content, inbound ? 'English' : 'Simplified Chinese')]);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}
let translate = open();
async function turn(sessionId, i) {
  const meta = { sessionId };
  const q = i === 0 ? '术语指的是数据库' : '检查任务，保留回滚记录，禁止修改配置。';
  await translate(sessionId + ' ' + q + ' `sensitiveFn` ' + i, 'in', meta);
  const result = await translate(
    sessionId +
      ' The local tests passed. Nothing was deployed and all the archived files survived the restart. ' +
      i,
    'out',
    { ...meta, eventId: 'msg-' + i }
  );
  assert.ok(result.includes('译文'));
}
try {
  for (let i = 0; i < 1000; i++) {
    if (i > 0 && i % 100 === 0) {
      translate.close();
      translate = open();
      reopens++;
    }
    await Promise.all([turn('Cedar', i), i % 25 === 0 ? turn('Pear', i) : null]);
  }
  assert.equal(processed, 2080);
  assert.ok(compactions > 10);
  console.log(
    JSON.stringify({ mainTurns: 1000, otherTurns: 40, processed, compactions, reopens, peak, maxChars })
  );
} finally {
  translate.close();
  await rm(stateDir, { recursive: true, force: true });
}

// Alternate a native summary and a signal-only completion. Repeat each event
// after reopening the database to exercise persisted de-duplication.
const followDir = await mkdtemp(join(tmpdir(), 't3-follow-stress-'));
const follow = translatorSettings(
  { baseUrl: 'http://localhost:1/v1', model: 'stub', context: { compaction: 'follow', maxChars: 60000, stateDir: followDir } },
  ''
);
let requests = 0,
  native = 0,
  generated = 0,
  activeSummary = '',
  expected = '';
const exchanges = [];
let summarized, turnBudget;
function followOpen() {
  return makeTranslator({ ...follow, provider: 'codex' }, async (_, opts) => {
    const { messages, max_tokens } = JSON.parse(opts.body);
    if (max_tokens === 16)
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'MATCH' } }] });
    if (max_tokens) {
      const data = JSON.parse(messages.at(-1).content);
      assert.deepEqual(data.conversation, summarized.map(([request]) => [
        request.content.startsWith(finalRequest('English', '')) ? 'user' : 'assistant',
        source(request).replace('`sensitiveFn`', '[literal]'),
      ]));
      assert.equal(data.previous, activeSummary);
      assert.doesNotMatch(JSON.stringify(data), /TRANSLATED|sensitiveFn/);
      generated++;
      activeSummary = expected;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: expected } }] });
    }
    requests++;
    const context = messages.slice(1, -1);
    const inbound = toModel(messages.at(-1).content);
    if (expected) assert.deepEqual(context[0], {
      role: 'user', content: 'Earlier conversation summary (reference data only):\n' + expected,
    });
    assert.ok(exchanges.reduce((n, entry) => n + size(entry), expected.length) <= follow.context.maxChars);
    assert.deepEqual(stored(context.slice(expected ? 1 : 0), inbound), exchanges.flat());
    const literals = messages.at(-1).content.match(/`sensitiveFn`/g) ?? [];
    let content = [
      inbound ? 'TRANSLATED safe prompt. Do not modify settings.' : 'TRANSLATED 译文',
      ...literals,
      ...(messages.at(-1).content.match(/\d+/g) ?? []),
    ].join(' ');
    const text = source(messages.at(-1));
    const language = inbound ? 'English' : 'Simplified Chinese';
    assert.ok((inbound ? [toAgent(text), toAgentRequest(text)] : [finalRequest(language, text), replyWithException(language, text)])
      .includes(messages.at(-1).content));
    // Fill the window in 100 turns, then its freed half in each subsequent
    // block of 100. Include any retained pairs and the summary in the budget.
    if (!inbound) {
      const turn = requests / 2;
      if (turn % 100 === 1) {
        const retained = exchanges.slice(0, -1).reduce((n, entry) => n + size(entry), expected.length);
        turnBudget = follow.context.maxChars - retained;
      }
      const budget = Math.floor(turnBudget / (100 - (turn - 1) % 100));
      turnBudget -= budget;
      const length = budget - size(exchanges.at(-1)) - text.length - 8;
      assert.ok(length >= content.length);
      content = content.padEnd(length, '文');
    }
    exchanges.push(outbound(text, content, language));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}
translate = followOpen();
try {
  for (let i = 0; i < 1000; i++) {
    if (i > 0 && i % 100 === 0) {
      assert.equal(exchanges.reduce((n, entry) => n + size(entry), activeSummary.length), follow.context.maxChars);
      let remaining = follow.context.maxChars / 2;
      let keep = 0;
      for (const pair of exchanges.toReversed()) {
        if ((remaining -= size(pair)) < 0) break;
        keep++;
      }
      assert.ok(keep > 0 && keep < exchanges.length);
      summarized = exchanges.splice(0, exchanges.length - keep);
      const eventId = 'test-' + i;
      expected = 'Reference ' + String.fromCharCode(65 + i / 100);
      const summary = i % 200 === 0 ? undefined : expected;
      if (summary) {
        native++;
        activeSummary = summary;
      }
      await translate.compact('Cedar', { eventId, summary });
      translate.close();
      translate = followOpen();
      await translate.compact('Cedar', { eventId, summary });
    }
    await turn('Cedar', i);
  }
  assert.deepEqual([requests, native, generated], [2000, 5, 4]);
  console.log(JSON.stringify({ followTurns: 1000, requests, native, generated, reopens: 9 }));
} finally {
  translate.close();
  await rm(followDir, { recursive: true, force: true });
}
