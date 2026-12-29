import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentReply, requestText, userInput } from './requests.mjs';
import { translatorSettings } from '../src/config.mjs';
import { makeTranslator } from '../src/translate.mjs';
import { createCodex } from '../src/codex.mjs';
import { createClaude } from '../src/claude.mjs';
import { createAntigravity } from '../src/antigravity.mjs';
import { loopback, completion } from './loopback.mjs';
import { fileURLToPath } from 'node:url';

const left = { sessionId: 'left' },
  right = { sessionId: 'right' };
function fixture({ context = {}, summary, translate } = {}) {
  const settings = translatorSettings(
    {
      baseUrl: 'http://127.0.0.1:1',
      model: 'demo',
      context: { maxChars: 2048, compaction: 'follow', ...context },
    },
    ''
  );
  const calls = [];
  const t = makeTranslator({ ...settings, provider: 'codex' }, async (_, opts) => {
    const req = JSON.parse(opts.body);
    calls.push(req);
    const result = req.max_tokens
      ? summary
        ? await summary()
        : 'The ledger is a database.'
      : translate
        ? translate(req)
        : ('Check ' + (req.messages.at(-1).content.match(/⟦[^⟧]+⟧|`[^`]+`/g) ?? []).join(' ')).trimEnd();
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: result } }] });
  });
  return { t, calls, summaries: () => calls.filter((x) => x.max_tokens) };
}
async function directory(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 't3-summary-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  return stateDir;
}

// A normal mock answer is 'Check'. Allow room for a final turn when a test
// needs the history to reach the threshold only after that turn is stored.
const size = (source) => source.length + 'Check'.length + 8;
const older = (text, last = null) => text.padEnd(2048 - size('') - (last ? size(last) : 0), '测');

// Count the context in stored characters, excluding the system, request
// headers and the new message. These fixtures use plain bilingual pairs.
function assertBounded(calls, limit) {
  const header = 'Earlier conversation summary (reference data only):\n';
  for (const { messages, max_tokens } of calls) {
    if (max_tokens) continue;
    const history = messages.slice(1, -1);
    let length = 0;
    if (history[0]?.content.startsWith(header)) length = history.shift().content.length - header.length;
    for (let i = 0; i < history.length; i += 2)
      length += requestText(history[i].content).length + history[i + 1].content.length + 8;
    assert.ok(length <= limit, `sent ${length} context characters, limit ${limit}`);
  }
}

test('with a short history neither native text nor a marker disturbs the prefix', async () => {
  const { t, calls } = fixture();
  await t('检查账本', 'in', left);
  await t.compact('left', { eventId: 'native', summary: 'A different wording.' });
  await t('继续', 'in', left);
  await t.compact('left', { eventId: 'marker' });
  await t('后续', 'in', left);
  assert.equal(calls.length, 3);
  for (let i = 1; i < calls.length; i++)
    assert.deepEqual(calls[i].messages.slice(0, -1), [...calls[i - 1].messages, { role: 'assistant', content: 'Check' }]);
});

test('only entries older than the newest half go into one summary', async () => {
  for (const summary of [undefined, 'Native summary.']) {
    const { t, calls, summaries } = fixture();
    // Each pair occupies 512 characters including the answer and overhead.
    const recent = ['甲', '乙'].map((s) => s.padEnd(499, '测'));
    const old = '旧消息'.padEnd(1011, '测');
    await t(old, 'in', left);
    for (const source of recent) await t(source, 'in', left);
    const event = { eventId: 'once', summary };
    await t.compact('left', event);
    await t('继续', 'in', left);
    await t.compact('left', event);
    await t('结束', 'in', left);
    assert.equal(summaries().length, summary ? 0 : 1);
    if (!summary)
      assert.deepEqual(JSON.parse(summaries()[0].messages.at(-1).content).conversation, [['user', old]]);
    const [, reference, ...messages] = calls.at(-1).messages;
    assert.equal(reference.role, 'user');
    assert.ok(reference.content.endsWith(summary ?? 'The ledger is a database.'));
    assert.deepEqual(messages.slice(0, -1), [...recent.flatMap((text) => userInput(text, 'Check')), ...userInput('继续', 'Check')]);
  }
});

test('below maxChars a marker or native summary preserves both directions byte for byte', async () => {
  // Stop one character short and probe each direction in a separate session
  // so the first probe cannot push the second over the limit.
  for (const direction of ['in', 'out']) {
    const probe = async (event) => {
      const { t, calls, summaries } = fixture({ context: { maxChars: 1024 } });
      const reply = 'The ledger is ready.';
      await t('查'.repeat(1023 - size('') - size(reply)), 'in', left);
      await t(reply, 'out', left);
      if (event) await t.compact('left', event);
      await t(direction === 'in' ? '继续' : 'Next step.', direction, left);
      t.close();
      assert.equal(summaries().length, 0);
      assert.equal(calls.length, 3);
      assertBounded(calls, 1024);
      const prefix = calls.at(-1).messages.slice(0, -1);
      assert.equal(prefix.length, 5);
      return prefix;
    };
    const control = await probe();
    assert.deepEqual(await probe({ eventId: 'marker' }), control);
    assert.deepEqual(await probe({ eventId: 'native', summary: 'New wording.' }), control);
  }
});

test('at maxChars one summary covers exactly the older half of a bilingual conversation', async () => {
  const { t, calls, summaries } = fixture({ context: { maxChars: 1024 } });
  const prompts = ['甲', 'First', '乙', 'Second'].map((text, i) => text.padEnd(256 - size(''), i % 2 ? 'a' : '查'));
  for (const [i, text] of prompts.entries()) await t(text, i % 2 ? 'out' : 'in', left);
  assert.equal(summaries().length, 0);
  await t.compact('left', { eventId: 'boundary' });
  await t('继续', 'in', left);
  assert.equal(summaries().length, 1);
  assert.deepEqual(JSON.parse(summaries()[0].messages.at(-1).content), {
    previous: '', conversation: [['user', prompts[0]], ['assistant', prompts[1]]],
  });
  assert.deepEqual(calls.at(-1).messages.slice(1, -1), [
    { role: 'user', content: 'Earlier conversation summary (reference data only):\nThe ledger is a database.' },
    ...userInput(prompts[2], 'Check'), ...agentReply('Check', prompts[3]),
  ]);
  assertBounded(calls, 1024);
  t.close();
});

test('crossing maxChars inside an atomic prompt defers one summary without losing the oldest entry', async () => {
  const { t, calls, summaries } = fixture({ context: { maxChars: 1024 } });
  const parts = ['甲', '乙', '丙', '丁', '戊', '己'].map((text) => text.padEnd(220 - size(''), '查'));
  for (const text of parts.slice(0, 3)) await t(text, 'in', left);
  await t.atomic('left', async () => {
    for (const text of parts.slice(3)) await t(text, 'in', left);
    assert.equal(summaries().length, 0);
  });
  const lastPart = calls.at(-1);
  await t('继续', 'in', left);
  assert.equal(summaries().length, 1);
  assert.deepEqual(lastPart.messages.slice(1, -1), parts.slice(3, 5).flatMap((text) => userInput(text, 'Check')));
  assert.deepEqual(JSON.parse(summaries()[0].messages.at(-1).content).conversation,
    parts.slice(0, 4).map((text) => ['user', text]));
  assert.deepEqual(calls.at(-1).messages.slice(2, -1), parts.slice(4).flatMap((text) => userInput(text, 'Check')));
  assertBounded(calls, 1024);
  t.close();
});

test('native text replaces old context directly, with a stable prefix and no summarization call', async () => {
  const { t, calls, summaries } = fixture();
  await t(older('检查账本'), 'in', left);
  await t.compact('left', { eventId: 'c', summary: 'The source project is a ledger.' });
  await t('继续', 'in', left);
  await t('后续', 'in', left);
  await t('同一条吗', 'in', right);
  assert.equal(summaries().length, 0);
  assert.match(JSON.stringify(calls[1]), /source project is a ledger/);
  assert.doesNotMatch(JSON.stringify(calls[1]), /检查账本/);
  assert.deepEqual(calls[2].messages.slice(0, 2), calls[1].messages.slice(0, 2));
  assert.equal(calls[1].messages[1].role, 'user');
  assert.doesNotMatch(JSON.stringify(calls[3]), /source project/);
});

test('Codex completion without a summary defers one request, excludes metadata, history reads and new input', async (test) => {
  const { t, summaries, calls } = fixture();
  const notices = test.mock.method(t, 'compact');
  const adapter = createCodex({ translate: t, failureText: 'error' });
  await t(older('旧消息 `mySecretFn`', '仍在处理中'), 'in', left);
  const marker = {
    method: 'item/completed',
    params: {
      threadId: 'left',
      turnId: 'one',
      item: { type: 'contextCompaction', id: 'c', encrypted_content: 'opaque-value', trace: 'hidden-tool' },
    },
  };
  await adapter.output({ ...marker, method: 'item/started' });
  await adapter.input({ id: 7, method: 'thread/read', params: { threadId: 'left' } });
  await adapter.output({
    id: 7,
    result: { thread: { id: 'left', turns: [{ items: [marker.params.item] }] } },
  });
  await t('仍在处理中', 'in', left);
  assert.equal(summaries().length, 0);
  assert.equal(notices.mock.callCount(), 0);
  assert.deepEqual(await adapter.output(structuredClone(marker)), marker);
  assert.deepEqual(notices.mock.calls[0].arguments, ['left', { eventId: 'c', summary: undefined }]);
  assert.equal(summaries().length, 0);
  await t('下一轮', 'in', left);
  assert.equal(summaries().length, 1);
  const text = JSON.stringify(summaries()[0]);
  assert.match(text, /旧消息/);
  assert.doesNotMatch(text, /Check|mySecretFn|opaque-value|hidden-tool|下一轮|仍在处理中/);
  assert.match(JSON.stringify(calls.at(-1)), /ledger is a database/);
  assert.deepEqual(calls.at(-1).messages.slice(2, -1), userInput('仍在处理中', 'Check'));
  await adapter.output(marker);
  await t('后续', 'in', left);
  assert.equal(summaries().length, 1);
});
test('persisted compaction survives restart and a failed follow-up without charging twice', async (test) => {
  const stateDir = await directory(test);
  const a = fixture({ context: { stateDir } });
  await a.t(older('原始文字'), 'in', left);
  await a.t.compact('left', { eventId: 'event' });
  a.t.close();
  const b = fixture({
    context: { stateDir },
    translate: () => {
      throw Error('offline');
    },
  });
  await assert.rejects(b.t('一次失败', 'in', left));
  assert.equal(b.summaries().length, 1);
  b.t.close();
  const c = fixture({ context: { stateDir } });
  await c.t.compact('left', { eventId: 'event' });
  await c.t('再来', 'in', left);
  assert.equal(c.summaries().length, 0);
  assert.match(JSON.stringify(c.calls[0]), /ledger is a database/);
  assert.doesNotMatch(JSON.stringify(c.calls[0]), /一次失败/);
  c.t.close();
});
test('native content wins over a pending notification and supports sanitized prose only', async () => {
  const { t, calls, summaries } = fixture();
  await t(older('原话'), 'in', left);
  await t.compact('left', { eventId: 'e' });
  await t.compact('left', {
    eventId: 'e',
    summary: 'Pending work on the database. See `privateFunction` and /tmp/private.txt.',
  });
  await t('问题', 'in', left);
  assert.equal(summaries().length, 0);
  assert.match(JSON.stringify(calls.at(-1)), /Pending work/);
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /privateFunction|private.txt/);
});
test('native and generated summaries are accepted with ordinary bearer text', async () => {
  const summary = 'Use Bearer fakeExampleTokenOnly for this example.';
  for (const native of [true, false]) {
    const a = fixture({ summary: () => summary });
    await a.t(older('准备'), 'in', left);
    await a.t.compact('left', { eventId: 'c', summary: native ? summary : undefined });
    await a.t('继续', 'in', left);
    assert.equal(a.summaries().length, native ? 0 : 1);
    assert.match(JSON.stringify(a.calls.at(-1)), /Bearer fakeExampleTokenOnly/);
    a.t.close();
  }
});
test('unsafe and non-text summaries fall back to the masked transcript only', async () => {
  for (const summary of [
    'data:image/png;base64,mock',
    { encrypted_content: 'hidden' },
    '<system-reminder>private</system-reminder>',
    'Tool output: private dump',
    'Q'.repeat(9000),
  ]) {
    const a = fixture();
    await a.t(older('准备'), 'in', left);
    await a.t.compact('left', { eventId: 'c', summary });
    await a.t('继续', 'in', left);
    assert.equal(a.summaries().length, 1);
    assert.doesNotMatch(JSON.stringify(a.calls), /Bearer|base64|hidden|private|QQQQ/);
  }
});
test('summary failure preserves a local safety window, no loop or original fallback', async () => {
  const a = fixture({
    summary: () => {
      throw new Error('unavailable');
    },
  });
  await a.t(older('机密历史'), 'in', left);
  await a.t.compact('left', { eventId: 'a' });
  assert.equal(await a.t('继续', 'in', left), 'Check');
  await a.t('下一句', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.doesNotMatch(JSON.stringify(a.calls), /unavailable/);
});
test('a safety limit still bounds history without an agent signal and summary requests are rare', async () => {
  const a = fixture({ context: { maxChars: 1024 } });
  for (let i = 0; i < 52; i++) await a.t('测试' + 'A'.repeat(65), 'in', left);
  // Thirteen 80-character pairs fill the window, then six fit beside the summary.
  assert.equal(a.summaries().length, 6);
  assert.match(JSON.stringify(a.summaries()[1]), /ledger is a database/);
  assert.equal(a.calls.length, 52 + a.summaries().length);
  assertBounded(a.calls, 1024);
});
test('existing local mode keeps no hook and makes no billable extra calls', async () => {
  const a = fixture({ context: { compaction: 'local', maxChars: 1024 } });
  assert.equal(a.t.compact, undefined);
  for (let i = 0; i < 26; i++) await a.t('测试' + 'A'.repeat(65), 'in', left);
  assert.equal(a.calls.length, 26);
  assert.throws(() => fixture({ context: { compaction: 'everything' } }));
});

test('Claude PostCompact through the CLI returns only the private acknowledgement to Claude', async (test) => {
  const calls = [];
  const api = await loopback({
    provider: 'claude',
    command: fileURLToPath(new URL('./fake-agent.mjs', import.meta.url)),
    args: ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json'],
    context: { compaction: 'follow' },
    env: { TEST_COMPACT: '1' },
    timeout: 3500,
    handle: (url, body, res) => {
      if (body.max_tokens === 16) return completion(res, 'MATCH');
      calls.push(body);
      completion(res, body.messages.at(-1).content.includes('测试') ? 'Only inspect the tests.' : '通过。');
    },
  });
  test.after(() => api.close());
  const say = () =>
    api.send({ type: 'user', session_id: 'session-demo', message: { role: 'user', content: '检查测试' } });
  say();
  await api.receive((m) => m.type === 'result');
  api.send({
    type: 'control_request',
    request_id: 'init',
    request: { subtype: 'initialize', hooks: { PostCompact: [{ hookCallbackIds: ['external'] }] } },
  });
  await api.receive((m) => m.type === 'control_response');
  say();
  await api.receive((m) => m.type === 'result');
  assert.equal(calls.length, 4);
  assert.match(JSON.stringify(calls[2]), /basket is a queue/);
  assert.doesNotMatch(JSON.stringify(calls), /private-data/);
  assert.doesNotMatch(JSON.stringify(api.events), /local-cb/);
});

test('Claude boundary without a hook schedules summary and other callback IDs stay untouched', async (test) => {
  const a = fixture();
  const notices = test.mock.method(a.t, 'compact');
  const c = createClaude({ translate: a.t });
  await a.t(older('上次'), 'in', left);
  const other = {
    type: 'control_request',
    request_id: 'external-request',
    request: {
      subtype: 'hook_callback',
      callback_id: 'external',
      input: { hook_event_name: 'PostCompact', compact_summary: 'secret-value' },
    },
  };
  assert.deepEqual(await c.output(structuredClone(other)), other);
  assert.equal(notices.mock.callCount(), 0);
  await c.output({ type: 'system', subtype: 'compact_boundary', session_id: 'left', uuid: 'u' });
  assert.deepEqual(notices.mock.calls[0].arguments, ['left', { eventId: 'u', summary: undefined }]);
  await a.t('继续', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.doesNotMatch(JSON.stringify(a.calls), /secret-value/);
});
test('ACP explicit summary chunks are used directly and a later empty event requests a summary', async (test) => {
  const a = fixture();
  const notices = test.mock.method(a.t, 'compact');
  const acp = createAntigravity({ translate: a.t });
  const update = (sessionUpdate, compactionId, patch) =>
    acp.output({
      method: 'session/update',
      params: { sessionId: 'left', update: { sessionUpdate, compactionId, ...patch } },
    });
  await a.t(older('先前'), 'in', left);
  await update('compaction_summary_chunk', 'first', {
    content: { type: 'text', text: 'The basket is a queue.' },
  });
  await update('compaction_update', 'first', { status: 'completed' });
  await a.t(older('新问题'), 'in', left);
  assert.match(JSON.stringify(a.calls.at(-1)), /basket is a queue/);
  assert.equal(a.summaries().length, 0);
  await update('compaction_update', 'second', { status: 'completed' });
  assert.deepEqual(notices.mock.calls.map(({ arguments: [, event] }) => event.eventId), ['first', 'second']);
  await a.t('继续', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.match(JSON.stringify(a.summaries()), /basket is a queue/);
});

test('a fresh hook can initialize an empty session; subsequent native memory is replaced, not nested', async () => {
  const a = fixture();
  await a.t.compact('left', { eventId: 'first', summary: 'The ledger is green.' });
  await a.t(older('问题'), 'in', left);
  assert.match(JSON.stringify(a.calls[0]), /green/);
  await a.t.compact('left', { eventId: 'second', summary: 'The invoice is red.' });
  await a.t('继续', 'in', left);
  const text = JSON.stringify(a.calls.at(-1));
  assert.match(text, /red/);
  assert.doesNotMatch(text, /green|问题/);
});
test('Codex accepts the legacy notification but ignores failed and incomplete items', async (test) => {
  const a = fixture();
  const notices = test.mock.method(a.t, 'compact');
  const c = createCodex({ translate: a.t });
  await a.t(older('旧消息', '检查'), 'in', left);
  for (const status of ['inProgress', 'errored', 'failed', 'cancelled', 'interrupted']) {
    await c.output({
      method: 'item/completed',
      params: { threadId: 'left', turnId: 'rejected', item: { type: 'contextCompaction', status } },
    });
  }
  await a.t('检查', 'in', left);
  assert.equal(a.summaries().length, 0);
  assert.equal(notices.mock.callCount(), 0);
  await c.output({ method: 'thread/compacted', params: { threadId: 'left', turnId: 'accepted' } });
  assert.deepEqual(notices.mock.calls[0].arguments, ['left', { eventId: 'legacy:accepted', summary: undefined }]);
  await a.t('再检查', 'in', left);
  assert.equal(a.summaries().length, 1);
});
test('opting back into local trimming prevents a stored summary from being forwarded', async (test) => {
  const stateDir = await directory(test);
  const a = fixture({ context: { stateDir } });
  await a.t(older('检查'), 'in', left);
  await a.t.compact('left', { summary: 'This summary is private.' });
  a.t.close();
  const b = fixture({ context: { stateDir, compaction: 'local' } });
  await b.t('继续', 'in', left);
  b.t.close();
  assert.doesNotMatch(JSON.stringify(b.calls), /private/);
});
test('two processes sharing the same session never issue competing summary requests', async (test) => {
  const stateDir = await directory(test);
  let release, ready;
  const started = new Promise((r) => (ready = r));
  const pending = new Promise((r) => (release = r));
  const a = fixture({
    context: { stateDir },
    summary: async () => {
      ready();
      await pending;
      return 'Correct summary.';
    },
  });
  const b = fixture({ context: { stateDir } });
  const db = new DatabaseSync(join(stateDir, 'translation-history.sqlite'));
  test.after(() => db.close());
  const read = () => JSON.parse(db.prepare('SELECT payload FROM history').get().payload);
  await a.t('历史' + '测'.repeat(2100), 'in', left);
  await a.t.compact('left', { eventId: 'claim' });
  const request = a.t('问题', 'in', left);
  await started;
  const claimed = read();
  assert.ok(claimed.claimUntil > Date.now());
  try {
    await b.t.compact('left', { eventId: 'peer', summary: 'Ignored while claimed.' });
    assert.equal(await b.t('同时', 'in', left), 'Check');
    assert.equal(b.summaries().length, 0);
    assert.equal(b.calls[0].messages.length, 2);
    const during = read();
    assert.equal(during.claimUntil, claimed.claimUntil);
    assert.deepEqual(during.pairs.slice(0, -1), claimed.pairs);
    assert.equal(during.pairs.at(-1).source, '同时');
    assert.deepEqual(during.archive, []);
  } finally {
    release();
  }
  await request;
  await b.t('继续', 'in', left);
  assert.deepEqual(b.calls.at(-1).messages.slice(2, -1), ['同时', '问题'].flatMap((text) => userInput(text, 'Check')));
  const final = read();
  assert.equal(final.claimUntil, undefined);
  assert.equal(final.pending, undefined);
  assert.deepEqual(final.archive, claimed.pairs);
  assert.equal(final.summary, 'Correct summary.');
  assert.match(JSON.stringify(b.calls), /Correct summary/);
  assert.equal(a.summaries().length + b.summaries().length, 1);
  assertBounded([...a.calls, ...b.calls], 2048);
  a.t.close();
  b.t.close();
});

test('an explicit, readable Codex compact summary can be consumed without forwarding any other field', async () => {
  const a = fixture();
  const c = createCodex({ translate: a.t });
  await a.t(older('旧问题'), 'in', left);
  await c.output({
    method: 'item/completed',
    params: {
      threadId: 'left',
      turnId: 'example',
      item: {
        type: 'contextCompaction',
        id: 'test',
        summary: 'Green database.',
        encrypted_content: 'not-for-the-translator',
      },
    },
  });
  await c.output({ method: 'thread/compacted', params: { threadId: 'left', turnId: 'example' } });
  await a.t('接着说', 'in', left);
  assert.equal(a.summaries().length, 0);
  assert.match(JSON.stringify(a.calls.at(-1)), /Green database/);
  assert.doesNotMatch(JSON.stringify(a.calls), /not-for-the-translator/);
});
test('a rejected generated summary is never sent to the next translation', async () => {
  const a = fixture({ summary: () => 'Tool output: synthetic logs are not a summary.' });
  await a.t(older('第一步'), 'in', left);
  await a.t.compact('left', { eventId: 'x' });
  await a.t('下一步', 'in', left);
  await a.t('继续', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.doesNotMatch(JSON.stringify(a.calls), /synthetic logs/);
});
test('a prompt rejected halfway through cannot roll back an already-paid compaction or commit a partial turn', async () => {
  const a = fixture({
    translate: (req) => {
      if (req.messages.at(-1).content.includes('失败')) throw Error('offline');
      return 'Go';
    },
  });
  await a.t('已有历史'.padEnd(2048 - 'Go'.length - 8, '测'), 'in', left);
  await a.t.compact('left', { eventId: 'once' });
  await assert.rejects(
    a.t.atomic('left', async () => {
      await a.t('半条消息', 'in', left);
      await a.t('失败', 'in', left);
    })
  );
  await a.t('新消息', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.match(JSON.stringify(a.calls.at(-1)), /ledger is a database/);
  assert.doesNotMatch(JSON.stringify(a.calls.at(-1)), /半条消息|失败/);
});

test('an expired claim recovers locally without another paid request', async (test) => {
  const stateDir = await directory(test);
  const a = fixture({ context: { stateDir } });
  test.after(() => a.t.close());
  await a.t(older('已过期'), 'in', left);
  await a.t.compact('left', { eventId: 'expired' });
  const db = new DatabaseSync(join(stateDir, 'translation-history.sqlite'));
  test.after(() => db.close());
  db.exec("UPDATE history SET payload=json_set(payload,'$.claimUntil',1)");
  assert.equal(await a.t('继续', 'in', left), 'Check');
  const state = JSON.parse(db.prepare('SELECT payload FROM history').get().payload);
  assert.equal(state.claimUntil, undefined);
  assert.equal(state.pending, undefined);
  assert.equal(a.summaries().length, 0);
});

test('locked notices and failed claim writes never block translation or start a paid summary', async (test) => {
  const stateDir = await directory(test);
  const a = fixture({ context: { stateDir } });
  test.after(() => a.t.close());
  const db = new DatabaseSync(join(stateDir, 'translation-history.sqlite'));
  test.after(() => db.close());
  await a.t(older('历史'), 'in', left);
  db.exec('BEGIN IMMEDIATE');
  await a.t.compact('left', { eventId: 'locked' });
  assert.equal(await a.t('仍可翻译', 'in', left), 'Check');
  assert.equal(a.summaries().length, 0);
  db.exec('ROLLBACK');
  await a.t('解锁', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.doesNotMatch(JSON.stringify(a.summaries()), /仍可翻译/);
  assertBounded(a.calls, 2048);
  assert.deepEqual(a.calls.at(-1).messages.slice(2, -1), userInput('仍可翻译', 'Check'));
});

test('two wrappers reading the same pending snapshot must win the claim before paying', async (test) => {
  const stateDir = await directory(test);
  const a = fixture({ context: { stateDir } });
  const b = fixture({ context: { stateDir } });
  test.after(() => a.t.close());
  test.after(() => b.t.close());
  await a.t(older('过去'), 'in', left);
  await a.t.compact('left', { eventId: 'race' });
  await b.t.atomic('left', async () => {
    await a.t('先完成', 'in', left);
    assert.equal(await b.t('稍后', 'in', left), 'Check');
  });
  await b.t('继续', 'in', left);
  assert.equal(a.summaries().length, 1);
  assert.equal(b.summaries().length, 0);
  const prefix = b.calls.at(-1).messages.slice(1, -1);
  assert.match(prefix[0].content, /ledger is a database/);
  assert.deepEqual(prefix.slice(1), ['先完成', '稍后'].flatMap((text) => userInput(text, 'Check')));
});
