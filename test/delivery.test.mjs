import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdapter } from '../src/launch.mjs';
import { translatorSettings } from '../src/config.mjs';
import { usageReport } from '../src/usage.mjs';

function fixture(provider, options = {}) {
  const calls = [];
  const settings = translatorSettings(
    {
      baseUrl: 'http://localhost:1/v1',
      model: 'fake',
      context: { compaction: 'follow', stateDir: options.dir },
      usageDir: options.dir,
    },
    ''
  );
  const a = createAdapter(provider, settings, async (_, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    const last = body.messages.at(-1).content;
    const q = last.slice(last.indexOf('\n') + 1);
    if (options.offline) throw new TypeError('fetch failed');
    const content =
      { 开始: 'Start', 结束: 'Finish', 'Done.': '完成。', 'Next?': '继续吗？' }[q] ??
      options.candidate ??
      'Do not deploy.';
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content } }],
      usage: { prompt_tokens: 100, completion_tokens: 2, prompt_cache_hit_tokens: 64 },
    });
  });
  const ask = (id, text, session = 's') =>
    a.rewriteInput(
      provider === 'codex'
        ? { id, method: 'turn/start', params: { threadId: session, input: [{ type: 'text', text }] } }
        : { id, method: 'session/prompt', params: { sessionId: session, prompt: [{ type: 'text', text }] } }
    );
  const settle = (id, ok = true) =>
    a.rewriteOutput(
      ok
        ? { id, result: provider === 'codex' ? { turn: { id: 't' } } : { stopReason: 'end_turn' } }
        : { id, error: { code: -32600, message: 'rejected' } }
    );
  return { ...a, ask, settle, calls };
}
for (const provider of ['codex', 'antigravity']) {
  test(provider + ' translates negatives and action words once without a reviewer', async () => {
    for (const [source, candidate] of [
      ['暂不可用', 'Temporarily unavailable.'],
      ['禁止部署，只读检查', 'Deployment prohibited. Read-only inspection.'],
      ['暂停升级', 'Updates paused.'],
      ['确认付款，提交申请', 'Confirm payment and submit the application.'],
      ['无需切换，先不提交', 'Switching is unnecessary. Defer the commit.'],
    ]) {
      const a = fixture(provider, { candidate });
      const delivered = await a.ask(1, source);
      assert.equal((delivered.params.input ?? delivered.params.prompt)[0].text, candidate);
      assert.equal(a.calls.length, 1);
      assert.equal(a.calls[0].max_tokens, undefined);
      a.close();
    }
  });
  test(provider + ' keeps an unavailable prompt intact for explicit retry only', async () => {
    const options = { offline: true };
    const a = fixture(provider, options);
    const res = await a.ask(1, '不要部署');
    assert.equal(res.message.error.code, -32008);
    assert.match(res.message.error.message, /翻译服务暂不可用.*未发送.*重试/);
    assert.equal(a.calls.length, 1);
    options.offline = false;
    const retry = await a.ask(2, '不要部署');
    assert.equal((retry.params.input ?? retry.params.prompt)[0].text, 'Do not deploy.');
    assert.equal(a.calls.length, 2);
    assert.equal(a.calls.at(-1).messages.length, 2);
    a.close();
  });
  test(provider + ' stores only acknowledged inputs across a restart', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'delivery-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let a = fixture(provider, { dir });
    await a.ask(1, '开始');
    await a.settle(1, false);
    await a.ask(2, '不要部署');
    assert.ok(a.calls.at(-1).messages.at(-1).content.endsWith('不要部署'));
    await a.settle(2);
    await a.ask(3, '开始');
    a.close();
    a = fixture(provider, { dir });
    await a.ask(4, '结束');
    assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), [{ role: 'user', content: '不要部署' }]);
    a.close();
    const report = usageReport(dir);
    assert.equal(report.totals.cacheHitRatio, 0.64);
    assert.ok(!report.rows.some((r) => r.kind === 'verify'));
    assert.doesNotMatch(JSON.stringify(report), /开始|部署|Finish/);
  });
  test(provider + ' leaves published reasoning events untouched and out of translation history', async () => {
    const a = fixture(provider);
    const event =
      provider === 'codex'
        ? { method: 'item/reasoning/summaryTextDelta', params: { threadId: 's', delta: 'fixture thought' } }
        : {
            method: 'session/update',
            params: {
              sessionId: 's',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'fixture thought' },
              },
            },
          };
    assert.deepEqual(await a.rewriteOutput(structuredClone(event)), event);
    await a.ask(1, '开始');
    assert.equal(a.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(a.calls), /fixture thought/);
    a.close();
  });
}
test('ACP rejection also discards provisionally translated streaming replies', async () => {
  const a = fixture('antigravity');
  await a.ask(1, '开始');
  await a.rewriteOutput({
    method: 'session/update',
    params: {
      sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
    },
  });
  await a.settle(1, false);
  assert.equal(a.calls[1].messages[1].content, '开始');
  await a.ask(2, '结束');
  assert.equal(a.calls.at(-1).messages.length, 2);
  a.close();
});
test('Codex sampled suggestion is translated outside history and other samples stay untouched', async () => {
  const a = fixture('codex');
  for (const [id, prompt] of [
    [
      1,
      "Predict the human user's next message in their own words, under 20 words. Output only the message. Do not use tools.",
    ],
    [2, 'Generate JSON'],
  ]) {
    await a.rewriteInput({
      id,
      method: 'thread/sample',
      params: { threadId: 's', turnTrigger: 'automation', expectedTurnId: 't', prompt },
    });
    const res = await a.rewriteOutput({ id, result: { text: 'Next?', usage: { n: 2 } } });
    assert.equal(res.result.text, id === 1 ? '继续吗？' : 'Next?');
    assert.equal(res.result.usage.n, 2);
  }
  await a.ask(3, '开始');
  assert.equal(a.calls.length, 2);
  assert.equal(a.calls.at(-1).messages.length, 2);
  a.close();
});
test('Codex failed steer cannot leak through an echo or contaminate an accepted simultaneous request', async () => {
  const a = fixture('codex');
  await a.rewriteInput({
    id: '1',
    method: 'turn/steer',
    params: { threadId: 's', expectedTurnId: 'wrong', input: [{ type: 'text', text: '开始' }] },
  });
  await a.ask(1, '结束');
  assert.equal(a.calls[1].messages.length, 2);
  await a.settle(1);
  await a.settle('1', false);
  const before = a.calls.length;
  const replay = await a.rewriteOutput({
    method: 'item/completed',
    params: { threadId: 's', item: { type: 'userMessage', content: [{ type: 'text', text: 'Start' }] } },
  });
  assert.equal(a.calls.length, before + 1);
  assert.notEqual(replay.params.item.content[0].text, '开始');
  await a.ask(4, '开始');
  assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), [{ role: 'user', content: '结束' }]);
  a.close();
});
test('ACP cancelled and refused turns leave no committed input', async () => {
  const a = fixture('antigravity');
  for (const [i, stopReason] of ['refusal', 'cancelled'].entries()) {
    await a.ask(i, '开始');
    await a.rewriteOutput({ id: i, result: { stopReason } });
  }
  await a.ask(5, '结束');
  assert.equal(a.calls.at(-1).messages.length, 2);
  a.close();
});
const claudeUser = (text, id = 's') => ({
  type: 'user',
  session_id: id,
  message: { role: 'user', content: text },
});
test('Claude translates status words and negations once including the first unbound input', async () => {
  for (const id of ['', 's']) {
    const a = fixture('claude', { candidate: 'Temporarily unavailable.' });
    assert.equal(
      (await a.rewriteInput(claudeUser('暂不可用', id))).message.content,
      'Temporarily unavailable.'
    );
    assert.equal(a.calls.length, 1);
    a.close();
  }
});
test('Claude drops rejected inputs and partial answers without passing thinking, error or tool text to translator', async () => {
  for (const id of ['', 's']) {
    const a = fixture('claude');
    await a.rewriteInput(claudeUser('开始', id));
    await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
    const blocks = [
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'tool_use', name: 'tool', input: { log: 'private log' } },
    ];
    const response = await a.rewriteOutput({
      type: 'assistant',
      session_id: 's',
      message: {
        id: 'msg',
        role: 'assistant',
        content: [...structuredClone(blocks), { type: 'text', text: 'Done.' }],
      },
    });
    assert.deepEqual(response.message.content.slice(0, 2), blocks);
    assert.equal(a.calls[1].messages[1].content, '开始');
    await a.rewriteOutput({
      type: 'result',
      session_id: 's',
      is_error: true,
      subtype: 'error_during_execution',
      result: 'custom error',
    });
    await a.rewriteInput(claudeUser('结束'));
    assert.equal(a.calls.at(-1).messages.length, 2);
    assert.doesNotMatch(JSON.stringify(a.calls), /private reasoning|private log|custom error/);
    a.close();
  }
});
test('Claude success stores the input and final answer once across restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-ack-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  let a = fixture('claude', { dir });
  await a.rewriteInput(claudeUser('开始'));
  await a.rewriteOutput({
    type: 'assistant',
    session_id: 's',
    message: { role: 'assistant', id: 'a', content: [{ type: 'text', text: 'Done.' }] },
  });
  await a.rewriteOutput({
    type: 'result',
    session_id: 's',
    is_error: false,
    subtype: 'success',
    result: 'Done.',
  });
  a.close();
  a = fixture('claude', { dir });
  await a.rewriteInput(claudeUser('结束'));
  assert.deepEqual(a.calls[0].messages.slice(1, -1), [
    { role: 'user', content: '开始' },
    { role: 'assistant', content: 'Done.' },
  ]);
  a.close();
});
test('a T3 delegation keeps its machine prefix but never submits it for translation', async () => {
  for (const provider of ['codex', 'claude']) {
    const a = fixture(provider);
    const note =
      '[T3 Code: the agent in T3 thread "fixture-identifier" sent this message, not the user.]\n\nAct as the test sub-agent for this task.\n\n';
    const text = note + '开始';
    const out = await a.rewriteInput(
      provider === 'claude'
        ? claudeUser(text)
        : {
            method: 'turn/start',
            id: 4,
            params: { turnTrigger: 'agent', threadId: 's', input: [{ type: 'text', text }] },
          }
    );
    assert.equal(provider === 'claude' ? out.message.content : out.params.input[0].text, note + 'Start');
    assert.doesNotMatch(JSON.stringify(a.calls), /fixture-identifier|sub-agent|T3 Code/);
    a.close();
  }
});
test('untrusted and nested sender notes fail closed', async () => {
  const a = fixture('codex');
  const note = '[T3 Code: the agent in T3 thread "fixture" sent this message, not the user.]\n\n';
  assert.equal((await a.ask(1, note + '开始')).message.error.code, -32008);
  const x = await a.rewriteInput({
    method: 'turn/start',
    id: 3,
    params: { turnTrigger: 'agent', threadId: 's', input: [{ type: 'text', text: note + note + '开始' }] },
  });
  assert.equal(x.message.error.code, -32008);
  assert.equal(a.calls.length, 0);
  a.close();
});

const completionHeader =
  'Delegated task "Demo · Report" [completed] in child thread thread:delegated-task:command%3Amcp%3Ademo%3Adelegate-task%3Atest1234 (…1234):\n';
const unavailable = '【译文暂不可用，请稍后重试】';

test('a delegated translation failure is a status, not a new instruction or a reason to stop Claude', async () => {
  const a = fixture('claude', { candidate: 'Translation temporarily unavailable. Please try again later.' });
  const delivered = await a.rewriteInput(claudeUser(completionHeader + unavailable));
  assert.equal(delivered.message.content, completionHeader + '[Child reply translation unavailable.]');
  assert.equal(a.calls.length, 0);
  const next = await a.rewriteInput(claudeUser('开始'));
  assert.equal(next.message.content, 'Start');
  assert.doesNotMatch(JSON.stringify(a.calls), /thread:delegated|translation unavailable|暂不可用/);
  a.close();
});

test('extra text is translated normally and never dropped as a status marker', async () => {
  for (const content of ['暂不修改文件\n' + completionHeader + unavailable, '暂不修改文件']) {
    const a = fixture('claude', { offline: true });
    assert.match((await a.rewriteInput(claudeUser(content))).message.errors[0], /翻译服务暂不可用/);
    assert.equal(a.calls.length, 1);
    a.close();
  }
});

test('Claude translates only SDK-marked public narration, without signatures, history or duplicate result text', async () => {
  const a = fixture('claude', { candidate: '正在测试。' });
  await a.rewriteInput(claudeUser('开始'));
  const block = { type: 'thinking', thinking: 'Testing now.', signature: 'opaque-signature' };
  const envelope = {
    type: 'assistant',
    session_id: 's',
    thinking_display: 'summarized',
    narration_block_indexes: [0],
    message: { id: 'm', role: 'assistant', content: [block] },
  };
  for (const patch of [
    { narration_block_indexes: undefined },
    { narration_block_indexes: [1] },
    { narration_block_indexes: [0, 0] },
    { narration_block_indexes: ['0'] },
    { narration_block_indexes: [0, 1] },
    { thinking_display: 'omitted' },
    { thinking_display: undefined },
  ]) {
    const frame = { ...envelope, ...patch };
    assert.deepEqual(await a.rewriteOutput(structuredClone(frame)), frame);
  }
  assert.equal(a.calls.length, 1);
  const projected = await a.rewriteOutput(structuredClone(envelope));
  assert.deepEqual(projected.message.content, [{ type: 'text', text: '正在测试。' }]);
  assert.equal(projected.narration_block_indexes, undefined);
  assert.equal(a.calls.length, 2);
  assert.equal(a.calls[1].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(a.calls[1]), /opaque-signature|开始/);
  await a.rewriteOutput({ type: 'result', subtype: 'success', session_id: 's', result: 'Done.' });
  await a.rewriteInput(claudeUser('结束'));
  assert.doesNotMatch(JSON.stringify(a.calls.slice(2)), /Testing now|opaque-signature|正在测试/);
  a.close();
});

test('usage separates validation retries and rejections from backend outages without retaining either text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'validation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = fixture('claude', { dir, candidate: '译文缺少标记' });
  const failed = await a.rewriteOutput({
    type: 'assistant',
    session_id: 's',
    message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'Look at `hidden-call`.' }] },
  });
  assert.equal(failed.message.content[0].text, 'Look at `hidden-call`.');
  a.close();
  const report = usageReport(dir);
  assert.equal(report.totals.requests, 2);
  assert.equal(report.totals.failures, 0);
  assert.deepEqual(
    report.validation.map(({ kind, reason, action, count }) => [kind, reason, action, count]),
    [
      ['output', 'lost_placeholder', 'blocked', 1],
      ['output', 'lost_placeholder', 'retry', 1],
    ]
  );
  assert.doesNotMatch(JSON.stringify(report), /hidden-call|译文缺少|Look at/);
});

test('public narration is isolated from adjacent unmarked reasoning, tools, and errors', async () => {
  const a = fixture('claude', { candidate: '检查中。' });
  const hidden = { type: 'thinking', thinking: 'private marker', signature: 'keep' },
    tool = { type: 'tool_use', name: 'fixture', input: { test: 'private tool' } };
  const event = {
    type: 'assistant',
    thinking_display: 'summarized',
    narration_block_indexes: [1],
    session_id: 's',
    message: {
      id: 'm',
      role: 'assistant',
      content: [hidden, { type: 'thinking', thinking: 'Checking now.', signature: 'do not send' }, tool],
    },
  };
  const out = await a.rewriteOutput(structuredClone(event));
  assert.deepEqual(out.message.content, [hidden, { type: 'text', text: '检查中。' }, tool]);
  assert.equal(a.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(a.calls), /private|do not send/);
  event.message.content[1].thinking = 'Check Bearer ' + 'x'.repeat(26);
  const blocked = await a.rewriteOutput(structuredClone(event));
  assert.deepEqual(blocked.message.content[1], { type: 'text', text: event.message.content[1].thinking });
  assert.doesNotMatch(JSON.stringify(a.calls), /Bearer|xxxxxxxx/);
  a.close();
});

test('Claude restores an invalid paragraph from source while keeping validated translations out of the failed turn cache', async () => {
  const a = fixture('claude', { candidate: '第一段正常。\n\n丢失文件名的段落。\n\n最后一段。' });
  const source = 'Ready.\n\nChecked `privateName`.\n\nDone.';
  const response = await a.rewriteOutput({
    type: 'assistant',
    session_id: 's',
    message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: source }] },
  });
  const display = response.message.content[0].text;
  assert.equal(display, '第一段正常。\n\nChecked `privateName`.\n\n最后一段。');
  const final = await a.rewriteOutput({
    type: 'result',
    subtype: 'success',
    session_id: 's',
    result: source,
  });
  assert.equal(final.result, display);
  assert.equal(a.calls.length, 2);
  await a.rewriteInput(claudeUser('开始'));
  assert.doesNotMatch(JSON.stringify(a.calls.at(-1)), /第一段|丢失文件名|privateName|Checked/);
  a.close();
});

const task = 'command%3Amcp%3Ademo%3Adelegate-task%3Atest1234';
const heading = (status, title = '') =>
  `Delegated task ${title}[${status}] in child thread thread:delegated-task:${task} (…1234)`;
const pointer = (status, title) =>
  heading(status, title) + `. Use task_status with taskId node:delegated-task:${task} to read the result.`;

test('every T3 completion status keeps its metadata local and only the report is translated', async () => {
  for (const status of ['completed', 'failed', 'cancelled', 'interrupted']) {
    for (const title of ['', '"Demo · Report" ', '"Quote "x" [completed]" ']) {
      const a = fixture('claude');
      const out = await a.rewriteInput(claudeUser(heading(status, title) + ':\n开始'));
      assert.equal(out.message.content, heading(status, title) + ':\nStart');
      assert.doesNotMatch(JSON.stringify(a.calls), /Delegated|child thread|1234/);
      a.close();
    }
  }
});

test('a Chinese task title is dropped without losing the report or a T3 pointer', async () => {
  const a = fixture('claude');
  const out = await a.rewriteInput(claudeUser(heading('completed', '"核对报告" ') + ':\n开始'));
  assert.equal(out.message.content, heading('completed') + ':\nStart');
  const long = await a.rewriteInput(claudeUser(pointer('failed', '"核对报告" ')));
  assert.equal(long.message.content, pointer('failed'));
  assert.equal(a.calls.length, 1);
  a.close();
});

test('a report that cannot be translated becomes a task_status pointer and the session continues', async () => {
  const cases = [
    ['见 `中文标识` 的结果', 'Missing literal.', 1],
    ['密钥 sk-' + 'x'.repeat(24), 'Missing literal.', 1],
    ['长'.repeat(32001), undefined, 0],
    ['```\n没有结束', undefined, 0],
    ['暂不修改文件', '未翻译', 1],
    [unavailable + '\n暂不修改文件', '未翻译', 1],
  ];
  for (const [body, candidate, calls] of cases) {
    const a = fixture('claude', { candidate });
    const out = await a.rewriteInput(claudeUser(heading('completed', '"Demo" ') + ':\n' + body));
    assert.equal(out.message.content, pointer('completed', '"Demo" '));
    assert.ok(calls ? a.calls.length > 0 : a.calls.length === 0);
    assert.doesNotMatch(out.message.content, /\p{Script=Han}|Modify/u);
    a.close();
  }
});

test('one envelope with several reports isolates the report that fails', async () => {
  const a = fixture('claude');
  const text = [
    heading('completed', '"A" ') + ':\n开始\n\n开始',
    heading('failed', '"B" ') + ':\n缺少 `中文`',
    pointer('cancelled', '"C" '),
    heading('completed') + ':\n' + unavailable,
  ].join('\n\n');
  const out = await a.rewriteInput(claudeUser(text));
  const parts = out.message.content.split(/\n\n(?=Delegated task)/);
  assert.equal(parts.length, 4);
  assert.ok(parts[0].startsWith(heading('completed', '"A" ') + ':\n'));
  assert.equal(parts[1], pointer('failed', '"B" '));
  assert.equal(parts[2], pointer('cancelled', '"C" '));
  assert.equal(parts[3], heading('completed') + ':\n[Child reply translation unavailable.]');
  a.close();
});

test('a header with a mismatched task suffix is ordinary input', async () => {
  const a = fixture('claude', { offline: true });
  const text = heading('completed').replace('(…1234)', '(…9999)') + ':\n暂不修改文件';
  assert.match((await a.rewriteInput(claudeUser(text))).message.errors[0], /未发送/);
  a.close();
});

test('scheduled tasks and T3 tool messages keep their sender note', async () => {
  for (const note of [
    '[T3 Code: scheduled task "scheduled-task:abc" sent this prompt, not the user typing in this chat.]\n\n',
    "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n",
  ]) {
    const a = fixture('claude');
    assert.equal((await a.rewriteInput(claudeUser(note + '开始'))).message.content, note + 'Start');
    assert.doesNotMatch(JSON.stringify(a.calls), /T3 Code/);
    a.close();
  }
});

test('a blocked prompt names its cause without quoting the message', async () => {
  for (const [text, reason] of [
    ['```\n开始', /代码块/],
    ['长'.repeat(32001), /32000/],
  ]) {
    const a = fixture('claude');
    const [message] = (await a.rewriteInput(claudeUser(text))).message.errors;
    assert.match(message, reason);
    assert.doesNotMatch(message, /xxx|中文标识|长长/);
    assert.equal(a.calls.length, 0);
    a.close();
  }
});

test('Claude retains the exact user envelope across an outage and accepts an explicit retry only once', async () => {
  for (const id of ['', 's']) {
    const opts = { offline: true };
    const a = fixture('claude', opts);
    const input = { ...claudeUser('不要部署', id), uuid: 'retained-prompt' };
    const original = structuredClone(input);
    const error = (await a.rewriteInput(input)).message;
    assert.equal(error.type, 'result');
    assert.equal(error.is_error, true);
    assert.equal(error.num_turns, 0);
    assert.match(error.errors[0], /翻译服务暂不可用.*未发送.*重试/);
    assert.doesNotMatch(JSON.stringify(error), /不要部署|fetch failed/);
    assert.deepEqual(error.user_message_uuids, [input.uuid]);
    assert.deepEqual(input, original);
    assert.equal(a.calls.length, 1);
    opts.offline = false;
    const retry = await a.rewriteInput(input);
    assert.equal(retry.message.content, 'Do not deploy.');
    assert.equal(a.calls.length, 2);
    assert.equal(a.calls[1].messages.length, 2);
    await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
    await a.rewriteOutput({ type: 'result', subtype: 'success', session_id: 's', result: '' });
    await a.rewriteInput(claudeUser('开始'));
    assert.equal(a.calls[2].messages.filter((m) => m.content === '不要部署').length, 1);
    a.close();
  }
});

test('Claude never ends a running task when translation of a steer is unavailable', async () => {
  const opts = {};
  const a = fixture('claude', opts);
  await a.rewriteInput({ ...claudeUser('开始'), uuid: 'main' });
  opts.offline = true;
  const steer = { ...claudeUser('不要部署'), uuid: 'follow' };
  const local = (await a.rewriteInput(steer)).message;
  assert.equal(local.type, 'command_lifecycle');
  assert.equal(local.command_uuid, 'follow');
  assert.equal(local.state, 'refused');
  assert.equal(steer.message.content, '不要部署');
  opts.offline = false;
  const result = await a.rewriteOutput({
    type: 'result',
    subtype: 'success',
    session_id: 's',
    result: 'Done.',
  });
  assert.equal(result.result, '完成。');
  await a.rewriteInput(claudeUser('结束'));
  assert.doesNotMatch(JSON.stringify(a.calls.at(-1)), /不要部署/);
  a.close();
});

test('A failed completion translation uses the T3 pointer without leaking the report body', async () => {
  const a = fixture('claude', { offline: true });
  const text = heading('completed') + ':\n暂不可用，稍后再试。';
  const message = (await a.rewriteInput(claudeUser(text))).message;
  assert.equal(message.content, pointer('completed'));
  assert.equal(a.calls.length, 1);
  a.close();
});
