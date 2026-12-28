// Long-run regression. No network, account, home directory or model required.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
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
const source = (m) => m.content.slice(m.content.indexOf('\n') + 1);
const size = ([request, answer]) => source(request).length + answer.content.length + 8;
function open() {
  return makeTranslator({ ...settings, provider: 'codex' }, async (_, opts) => {
    const { messages, max_tokens } = JSON.parse(opts.body);
    if (max_tokens === 16)
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'MATCH' } }] });
    const latest = messages.at(-1).content;
    const body = latest.slice(latest.indexOf('\n') + 1);
    const other = body.includes('Cedar') ? 'Pear' : 'Cedar';
    const here = other === 'Pear' ? 'Cedar' : 'Pear';
    const history = messages.slice(1, -1);
    const raw = JSON.stringify(messages);
    assert.ok(!raw.includes(other));
    assert.equal(body.includes('`sensitiveFn`'), latest.includes('Translate into English'));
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
    const inbound = latest.includes('Translate into English');
    processed++;
    const literals = body.match(/`sensitiveFn`/g) ?? [];
    const content = [
      inbound ? 'TRANSLATED safe prompt. Do not modify settings.' : 'TRANSLATED 译文',
      ...literals,
      ...(body.match(/\d+/g) ?? []),
    ].join(' ');
    prior.set(here, [...messages.slice(1), { role: 'assistant', content }]);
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
  { baseUrl: 'http://localhost:1/v1', model: 'stub', context: { compaction: 'follow', stateDir: followDir } },
  ''
);
let requests = 0,
  native = 0,
  generated = 0,
  activeSummary = '',
  expected = '';
const exchanges = [];
let summarized;
function followOpen() {
  return makeTranslator({ ...follow, provider: 'codex' }, async (_, opts) => {
    const { messages, max_tokens } = JSON.parse(opts.body);
    if (max_tokens === 16)
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'MATCH' } }] });
    if (max_tokens) {
      const data = JSON.parse(messages.at(-1).content);
      assert.deepEqual(data.conversation, summarized.map(([request]) => [
        request.content.startsWith('Translate into English') ? 'user' : 'assistant',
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
    const inbound = messages.at(-1).content.includes('Translate into English');
    if (expected) assert.ok(context[0].content.endsWith(expected));
    assert.deepEqual(context.slice(expected ? 1 : 0), exchanges.flat());
    const literals = messages.at(-1).content.match(/`sensitiveFn`/g) ?? [];
    const content = [
      inbound ? 'TRANSLATED safe prompt. Do not modify settings.' : 'TRANSLATED 译文',
      ...literals,
      ...(messages.at(-1).content.match(/\d+/g) ?? []),
    ].join(' ');
    exchanges.push([messages.at(-1), { role: 'assistant', content }]);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}
translate = followOpen();
try {
  for (let i = 0; i < 1000; i++) {
    if (i > 0 && i % 100 === 0) {
      let remaining = follow.context.maxChars / 4;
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
