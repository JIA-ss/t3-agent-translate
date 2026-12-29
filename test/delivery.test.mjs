import { agentReply, outbound, requestText, userInput } from './requests.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Batch, LocalReply } from '../src/framing.mjs';
import { claudeSession, createAdapter } from '../src/launch.mjs';
import { translatorSettings } from '../src/config.mjs';
import { usageReport } from '../src/usage.mjs';

const start = userInput('开始', 'Start');
const outboundStart = outbound('开始', 'Start');
const finish = userInput('结束', 'Finish');
const done = agentReply('完成。', 'Done.');

function fixture(provider, options = {}) {
  const calls = [];
  const settings = translatorSettings(
    {
      baseUrl: 'http://localhost:1/v1',
      model: 'fake',
      context: { compaction: 'follow', stateDir: options.dir, maxChars: options.maxChars },
      usageDir: options.dir,
    },
    ''
  );
  settings.sessionHint = options.sessionHint;
  const a = createAdapter(provider, settings, async (_, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    const q = requestText(body.messages.at(-1).content);
    await options.beforeReply?.(q);
    if (options.offline) return new Response('fetch failed', { status: 404 });
    if (options.status) return new Response(null, { status: options.status });
    const content =
      options.translate?.(q) ??
      { 开始: 'Start', 结束: 'Finish', 检查: 'Check', Start: '启动', 'Done.': '完成。', 'Next?': '继续吗？' }[q] ??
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
    assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), userInput('不要部署', 'Do not deploy.'));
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
  assert.deepEqual(a.calls[1].messages.slice(1, -1), outboundStart);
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
  assert.equal(replay.params.item.content[0].text, '启动');
  await a.ask(4, '开始');
  assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), finish);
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
test('Claude drops unacknowledged turns on error and keeps private blocks out of translation', async () => {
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
    assert.deepEqual(a.calls[1].messages.slice(1, -1), outboundStart);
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
  assert.deepEqual(a.calls[0].messages.slice(1, -1), [...start, ...done]);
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
    assert.doesNotMatch(JSON.stringify(a.calls), /fixture-identifier|sub-agent|T3 Code:/);
    a.close();
  }
});
test('sender notes are kept anywhere in a message, and the text around them is translated', async () => {
  const note = '[T3 Code: the agent in T3 thread "fixture" sent this message, not the user.]\n\n';
  for (const provider of ['claude', 'codex', 'antigravity']) {
    const a = fixture(provider);
    const send = async (text) => {
      if (provider === 'claude') return (await a.rewriteInput(claudeUser(text))).message.content;
      const { params } = await a.ask(text.length, text);
      await a.settle(text.length);
      return (params.input ?? params.prompt)[0].text;
    };
    assert.equal(await send(note + '开始'), note + 'Start');
    assert.equal(await send(note + note + '开始'), note + note + 'Start');
    assert.equal(await send('开始\n\n' + note + '结束'), 'Start\n\n' + note + 'Finish');
    assert.doesNotMatch(JSON.stringify(a.calls), /fixture|T3 Code:/);
    a.close();
  }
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

test('Claude adds only SDK-marked public narration to history, once and without signatures', async () => {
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
  assert.deepEqual(a.calls[1].messages.slice(1, -1), outboundStart);
  await a.rewriteOutput({ type: 'result', subtype: 'success', session_id: 's', result: 'Done.' });
  await a.rewriteInput(claudeUser('结束'));
  assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), [
    ...start,
    ...agentReply('正在测试。', 'Testing now.'),
    ...done,
  ]);
  assert.doesNotMatch(JSON.stringify(a.calls), /opaque-signature/);
  a.close();
});

test('usage records one request when a literal disappears and stores neither text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'validation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = fixture('claude', { dir, candidate: '译文缺少标记' });
  const failed = await a.rewriteOutput({
    type: 'assistant',
    session_id: 's',
    message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'Look at `hidden-call`.' }] },
  });
  assert.equal(failed.message.content[0].text, '译文缺少标记');
  a.close();
  const report = usageReport(dir);
  assert.equal(report.totals.requests, 1);
  assert.equal(report.totals.failures, 0);
  assert.deepEqual(report.validation, []);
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
  const fallback = await a.rewriteOutput(structuredClone(event));
  assert.deepEqual(fallback.message.content[1], { type: 'text', text: '检查中。' });
  assert.equal(a.calls.length, 2);
  assert.match(JSON.stringify(a.calls), /Bearer xxxxxxxx/);
  a.close();
});

test('Claude reuses a translation that lost a filename for its final result and history', async () => {
  const a = fixture('claude', { candidate: '第一段正常。\n\n丢失文件名的段落。\n\n最后一段。' });
  const source = 'Ready.\n\nChecked `privateName`.\n\nDone.';
  const response = await a.rewriteOutput({
    type: 'assistant',
    session_id: 's',
    message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: source }] },
  });
  const display = response.message.content[0].text;
  assert.equal(display, '第一段正常。\n\n丢失文件名的段落。\n\n最后一段。');
  const final = await a.rewriteOutput({
    type: 'result',
    subtype: 'success',
    session_id: 's',
    result: source,
  });
  assert.equal(final.result, display);
  assert.equal(a.calls.length, 1);
  await a.rewriteInput(claudeUser('开始'));
  assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), agentReply(display, source));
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
    ['见 `中文标识` 的结果', '', 1],
    ['长'.repeat(400001), undefined, 0],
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
  const a = fixture('claude', { translate: (q) => q === '开始\n\n开始' ? 'Start\n\nStart' : '' });
  const text = [
    heading('completed', '"A" ') + ':\n开始\n\n开始',
    heading('failed', '"B" ') + ':\n缺少 `中文`',
    pointer('cancelled', '"C" '),
    heading('completed') + ':\n' + unavailable,
  ].join('\n\n');
  const out = await a.rewriteInput(claudeUser(text));
  const parts = out.message.content.split(/\n\n(?=Delegated task)/);
  assert.equal(parts.length, 4);
  assert.equal(parts[0], heading('completed', '"A" ') + ':\nStart\n\nStart');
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
    assert.doesNotMatch(JSON.stringify(a.calls), /T3 Code:/);
    a.close();
  }
});

test('an oversized prompt or a service refusal names its cause without quoting the message', async () => {
  for (const [text, status, reason, count] of [
    ['长'.repeat(400001), undefined, /40 万/, 0],
    ['中文标识', 422, /拒绝翻译/, 1],
  ]) {
    const a = fixture('claude', { status });
    const [message] = (await a.rewriteInput(claudeUser(text))).message.errors;
    assert.match(message, reason);
    assert.doesNotMatch(message, /中文标识|长长/);
    assert.equal(a.calls.length, count);
    a.close();
  }
});

test('a Chinese sender note is translated as prose and reports retain CRLF separators', async () => {
  const note = '[T3 Code: 检查]\n\n';
  const a = fixture('claude', { candidate: '[T3 Code: Inspect]\n\nStart' });
  const translated = await a.rewriteInput(claudeUser(note + '开始'));
  assert.equal(translated.message.content, '[T3 Code: Inspect]\n\nStart');
  assert.match(a.calls[0].messages.at(-1).content, /T3 Code: 检查/);
  const prefix = '[T3 Code: a report]\r\n\r\n';
  const reports = prefix + heading('completed') + ':\r\n开始\r\n\r\n' + heading('failed') + ':\r\n结束';
  const out = await a.rewriteInput(claudeUser(reports));
  assert.equal(out.message.content, reports.replace('开始', 'Start').replace('结束', 'Finish'));
  assert.doesNotMatch(JSON.stringify(a.calls.slice(1)), /a report|Delegated task/);
  a.close();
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
    assert.equal(error.user_message_uuid, input.uuid);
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
    assert.deepEqual(a.calls[2].messages.slice(1, -1), userInput('不要部署', 'Do not deploy.'));
    a.close();
  }
});

test('Claude reports a translation timeout without leaking content or sending a turn', async (t) => {
  const a = fixture('claude', { beforeReply() { throw new DOMException('private failure', 'TimeoutError'); } });
  t.after(() => a.close());
  const input = claudeUser('一条私密消息', 's');
  const result = (await a.rewriteInput(input)).message;
  assert.equal(result.is_error, true);
  assert.equal(result.num_turns, 0);
  assert.match(result.errors[0], /翻译.*超时.*未发送.*重试/);
  assert.doesNotMatch(JSON.stringify(result), /私密消息|private failure/);
  assert.equal(a.calls.length, 2);
  assert.deepEqual(a.calls[1], a.calls[0]);
});

test('an empty balance or a refused key is named once, and replies stay readable', async () => {
  for (const [status, input, output] of [
    [402, /余额不足.*充值/, /余额不足.*英文原文/],
    [401, /拒绝访问.*检查插件配置/, /拒绝访问.*英文原文/],
  ]) {
    for (const provider of ['codex', 'antigravity']) {
      const a = fixture(provider, { status });
      const { error } = (await a.ask(1, '开始')).message;
      assert.match(error.message, input);
      assert.equal(a.calls.length, 1);
      a.close();
    }
    const options = { status };
    const a = fixture('claude', options);
    const session_id = 's';
    const reply = (id, text) => a.rewriteOutput({ type: 'assistant', session_id, message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
    const refused = await a.rewriteInput({ type: 'user', uuid: 'p1', session_id, message: { role: 'user', content: '开始' } });
    assert.match(refused.message.errors[0], input);
    const first = await reply('m1', 'Start');
    assert.ok(first instanceof Batch);
    assert.deepEqual([first.messages[0].subtype, first.messages[0].level, first.messages[0].session_id], ['informational', 'warning', 's']);
    assert.match(first.messages[0].content, output);
    assert.equal(first.messages[1].message.content[0].text, 'Start');
    assert.equal((await reply('m2', 'Next?')).message.content[0].text, 'Next?');
    options.status = undefined;
    assert.equal((await reply('m3', 'Done.')).message.content[0].text, '完成。');
    options.status = status;
    assert.ok((await reply('m4', 'Start again')) instanceof Batch);
    a.close();
  }
});

test('Claude never ends a running task when translation of a steer is unavailable', async () => {
  const opts = {};
  const a = fixture('claude', opts);
  await a.rewriteInput({ ...claudeUser('开始'), uuid: 'main' });
  opts.offline = true;
  const steer = { ...claudeUser('不要部署'), uuid: 'follow' };
  const { message: local, more } = await a.rewriteInput(steer);
  assert.equal(local.type, 'command_lifecycle');
  assert.equal(local.command_uuid, 'follow');
  assert.equal(local.state, 'refused');
  assert.match(local.reason, /翻译服务暂不可用.*未发送/);
  assert.equal(more.length, 1);
  const [notice] = more;
  assert.equal(notice.type, 'system');
  assert.equal(notice.subtype, 'informational');
  assert.equal(notice.level, 'warning');
  assert.equal(notice.content, local.reason);
  assert.equal(notice.session_id, local.session_id);
  const anonymous = await a.rewriteInput(claudeUser('不要部署'));
  assert.deepEqual(anonymous.more, []);
  assert.deepEqual(anonymous.message, { ...notice, uuid: anonymous.message.uuid });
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

const hint = '11111111-aaaa-4444-8888-123456abcdef';
const actual = '22222222-bbbb-4444-9999-123456abcdef';
const prompt = (uuid, text, session = 's') => ({ ...claudeUser(text, session), uuid });
const success = (fields = {}) => ({ type: 'result', subtype: 'success', session_id: 's', ...fields });

test('Claude session flags handle resume, fork, explicit ID and missing arguments', () => {
  assert.equal(claudeSession(['--resume', hint]), hint);
  assert.equal(claudeSession(['--resume=' + hint]), hint);
  assert.equal(claudeSession(['--resume', hint, '--fork-session']), undefined);
  assert.equal(claudeSession(['--resume=' + hint, '--fork-session', '--session-id', actual]), actual);
  assert.equal(claudeSession(['--session-id=' + actual, '--resume', hint]), actual);
  for (const args of [[], ['--resume'], ['--resume', 'latest'], ['--session-id=']])
    assert.equal(claudeSession(args), undefined);
});

async function historyFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'claude-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  function open(options) {
    const adapter = fixture('claude', { dir, ...options });
    t.after(() => adapter.close());
    return adapter;
  }
  async function persisted(session = 's') {
    const reader = fixture('claude', { dir });
    try {
      await reader.rewriteInput(claudeUser('检查', session));
      return reader.calls[0].messages.slice(1, -1);
    } finally {
      reader.close();
    }
  }
  return { open, persisted };
}

const reply = (id, text, uuid) => ({
  type: 'assistant',
  session_id: 's',
  user_message_uuids: uuid ? [uuid] : [],
  message: { id, role: 'assistant', content: [{ type: 'text', text }] },
});
const interrupted = (uuid) => ({
  type: 'result',
  session_id: 's',
  subtype: 'error_during_execution',
  terminal_reason: 'aborted_streaming',
  is_error: true,
  user_message_uuids: [uuid],
});

test('one long unconfirmed Claude turn drops half its context only when full', async (t) => {
  const maxChars = 1024;
  const a = fixture('claude', {
    maxChars,
    translate: (q) => q.startsWith('Working') ? q.replace('Working on step', '正在处理步骤') : undefined,
  });
  t.after(() => a.close());
  await a.rewriteInput(prompt('first', '开始'));
  const count = 160;
  for (let i = 0; i < count; i++) await a.rewriteOutput(reply(String(i), 'Working on step ' + i));
  assert.equal(a.calls.length, count + 1);
  let cuts = 0;
  let previous = outboundStart;
  const size = (messages) =>
    messages.reduce((total, { role, content }) =>
      total + (role === 'user' ? content.split('\n')[1].length + 8 : content.length), 0);
  for (const [i, { messages }] of a.calls.slice(1).entries()) {
    const history = messages.slice(1, -1);
    assert.ok(size(history) <= maxChars);
    if (size(previous) > maxChars) {
      cuts++;
      assert.ok(size(history) <= maxChars / 2 && size(history) > maxChars / 2 - 40);
      assert.deepEqual(history, previous.slice(-history.length));
    } else assert.deepEqual(history, previous);
    previous = [...history, ...outbound('Working on step ' + i, '正在处理步骤 ' + i, 'Simplified Chinese')];
  }
  assert.ok(cuts >= 5 && cuts <= 10);
});

test('Claude keeps plans, choices, free text and delegated reports exactly once and isolates children', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const plan = 'Review the logs.';
  const question = 'Which files?\n\nAll files\n\nChanged files';
  const choices = '哪些文件？\n\n所有文件\n\n改动的文件';
  const answers = {
    [plan]: '检查日志。',
    [question]: choices,
    还有测试: 'Also tests',
    复核完成: 'Review complete',
  };
  const a = open({ translate: (q) => answers[q] });
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
  await a.rewriteInput(prompt('first', '开始'));
  const proposal = reply('plan', '', 'first');
  proposal.message.content = [{ type: 'tool_use', name: 'ExitPlanMode', input: { plan } }];
  await a.rewriteOutput(proposal);
  const permission = (tool_name, input) => a.rewriteOutput({
    type: 'control_request',
    request_id: tool_name,
    request: { subtype: 'can_use_tool', tool_name, input },
  });
  await permission('ExitPlanMode', { plan });
  await permission('AskUserQuestion', {
    questions: [{ question: 'Which files?', options: [{ label: 'All files' }, { label: 'Changed files' }] }],
  });
  const result = await a.rewriteInput({
    type: 'control_response',
    response: {
      subtype: 'success', request_id: 'AskUserQuestion',
      response: { behavior: 'allow', updatedInput: { answers: { '哪些文件？': '所有文件, 还有测试' } } },
    },
  });
  assert.deepEqual(result.response.response.updatedInput.answers, { 'Which files?': 'All files, Also tests' });
  await a.rewriteOutput(success({ user_message_uuid: 'first' }));
  await a.rewriteInput(prompt('report', heading('completed') + ':\n复核完成'));
  await a.rewriteOutput(success({ user_message_uuid: 'report' }));
  const replies = [...outboundStart, ...outbound(plan, answers[plan], 'Simplified Chinese'), ...outbound(question, choices, 'Simplified Chinese')];
  const expected = [
    ...start,
    ...agentReply(answers[plan], plan),
    ...agentReply(choices, question),
    ...userInput('还有测试', answers.还有测试),
    ...userInput('复核完成', answers.复核完成),
  ];
  assert.equal(a.calls.length, 5);
  for (const [i, call] of a.calls.entries())
    assert.deepEqual(call.messages.slice(1), (i === 1 || i === 2 ? replies : expected).slice(0, i * 2 + 1));
  for (const text of ['Start', 'Done.'])
    await a.rewriteOutput({ ...reply(text, text, 'child'), parent_tool_use_id: 'task' });
  assert.equal(a.calls[5].messages.length, 2);
  const child = outbound('Start', '启动', 'Simplified Chinese');
  assert.deepEqual(a.calls[6].messages.slice(1, -1), child);
  assert.deepEqual(await persisted('s/task'), [...agentReply('启动', 'Start'), ...done]);
  assert.deepEqual(await persisted(), expected);
});

test('Claude persists a named prompt and each shown reply before an interrupt', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const a = open();
  await a.rewriteInput(prompt('first', '开始'));
  assert.deepEqual(await persisted(), []);
  await a.rewriteOutput(reply('progress', 'Start', 'first'));
  const progress = agentReply('启动', 'Start');
  assert.deepEqual(await persisted(), [...start, ...progress]);
  await a.rewriteOutput(reply('answer', 'Done.', 'first'));
  assert.deepEqual(await persisted(), [...start, ...progress, ...done]);
  await a.rewriteOutput(interrupted('first'));
  assert.deepEqual(await persisted(), [...start, ...progress, ...done]);
});

test('Claude drops an unanswered prompt even after synthetic or child messages name it', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const a = open();
  await a.rewriteInput(prompt('first', '开始'));
  const status = reply('status', 'Start', 'first');
  status.message.model = '<synthetic>';
  await a.rewriteOutput(status);
  await a.rewriteOutput({ ...reply('child', 'Done.', 'first'), parent_tool_use_id: 'task' });
  assert.deepEqual(await persisted(), []);
  await a.rewriteOutput(interrupted('first'));
  assert.deepEqual(await persisted(), []);
  assert.deepEqual(await persisted('s/task'), done);
});

test('answering the first Claude prompt never commits a queued second prompt', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const a = open();
  await a.rewriteInput(prompt('first', '开始'));
  await a.rewriteInput(prompt('second', '结束'));
  await a.rewriteOutput(reply('answer', 'Done.', 'first'));
  const before = await persisted();
  await a.rewriteOutput(interrupted('second'));
  const expected = [...start, ...done];
  assert.deepEqual([before, await persisted()], [expected, expected]);
});

test('an answered question stays in context when its Claude turn is interrupted', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const a = open({ translate: (q) => ({ 'Which files?\n\nAll\n\nSome': '哪些文件？\n\n全部\n\n部分', 还有测试: 'Also tests' })[q] });
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
  await a.rewriteInput(prompt('first', '开始'));
  await a.rewriteOutput(reply('answer', 'Done.', 'first'));
  await a.rewriteInput(prompt('second', '结束'));
  await a.rewriteOutput({
    type: 'control_request',
    request_id: 'ask',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: { questions: [{ question: 'Which files?', options: [{ label: 'All' }, { label: 'Some' }] }] },
    },
  });
  await a.rewriteInput({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'ask',
      response: { behavior: 'allow', updatedInput: { answers: { '哪些文件？': '还有测试' } } },
    },
  });
  await a.rewriteOutput(interrupted('first'));
  const kept = await persisted();
  assert.deepEqual(kept.filter((m) => m.role === 'assistant').map((m) => m.content), [
    'Start',
    'Done.',
    'Which files?\n\nAll\n\nSome',
    'Also tests',
  ]);
  await a.rewriteOutput(success({ user_message_uuid: 'second' }));
  assert.deepEqual(await persisted(), [...kept, ...finish]);
});

test('a launch hint supplies context before init and only pending records move to the announced session', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const seed = open();
  await seed.rewriteInput(prompt('old', '开始', hint));
  await seed.rewriteOutput(success({ session_id: hint, user_message_uuid: 'old' }));
  const a = open({ sessionHint: claudeSession(['--resume', hint]) });
  await a.rewriteInput(prompt('new', '结束', ''));
  assert.deepEqual(a.calls[0].messages.slice(1, -1), start);
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: actual });
  await a.rewriteOutput(success({ session_id: actual, user_message_uuid: 'new' }));
  assert.deepEqual(await persisted(hint), start);
  assert.deepEqual(await persisted(actual), finish);
});

test('only named prompts become durable, background results leave pending prompts active', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const a = open();
  await a.rewriteInput(prompt('first', '开始'));
  await a.rewriteInput(prompt('second', '结束'));
  await a.rewriteInput(prompt('third', '检查'));
  await a.rewriteOutput(success({ origin: { kind: 'task-notification' } }));
  assert.deepEqual(await persisted(), []);
  await a.rewriteOutput(success({ user_message_uuid: 'first' }));
  assert.deepEqual(await persisted(), start);
  const rejected = () => a.rewriteInput(prompt('failed', '长'.repeat(400001)));
  assert.equal((await rejected()).message.state, 'refused');
  await a.rewriteOutput(success({ user_message_uuids: ['second', 'third'] }));
  assert.deepEqual(await persisted(), [...start, ...finish, ...userInput('检查', 'Check')]);
  assert.equal((await rejected()).message.type, 'result');
});

test('pre-init prompts remain individually identifiable after the session is announced', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const a = open();
  await a.rewriteInput(prompt('first', '开始', ''));
  await a.rewriteInput(prompt('second', '结束', ''));
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
  await a.rewriteOutput(success({ user_message_uuid: 'first' }));
  assert.deepEqual(await persisted(), start);
  await a.rewriteOutput(success({ user_message_uuid: 'second' }));
  assert.deepEqual(await persisted(), [...start, ...finish]);
});

test('a result arriving during the next translation cannot duplicate the preceding turn', async (t) => {
  const { open, persisted } = await historyFixture(t);
  const translating = Promise.withResolvers(), resume = Promise.withResolvers();
  const a = open({ beforeReply(q) {
    if (q !== '结束') return;
    translating.resolve();
    return resume.promise;
  } });
  await a.rewriteInput(prompt('first', '开始'));
  const next = a.rewriteInput(prompt('second', '结束'));
  await translating.promise;
  const result = a.rewriteOutput(success({ user_message_uuid: 'first' }));
  resume.resolve();
  await Promise.all([result, next]);
  assert.deepEqual(await persisted(), start);
  await a.rewriteOutput(success({ user_message_uuid: 'second' }));
  assert.deepEqual(await persisted(), [...start, ...finish]);
});

test('an outage answers a permission request without Chinese and without stalling Claude', async (t) => {
  const a = fixture('claude', { offline: true });
  t.after(() => a.close());
  const msg = {
    type: 'control_response',
    response: { subtype: 'success', request_id: 'permission', response: { behavior: 'deny', message: '不要执行' } },
  };
  assert.equal(a.urgentInput(msg), false);
  const out = await a.rewriteInput(msg);
  assert.equal(a.calls.length, 1);
  assert.equal(out.response.request_id, 'permission');
  assert.equal(out.response.response.behavior, 'deny');
  assert.match(out.response.response.message, /could not be translated.*ask for the answer again/);
});

for (const provider of ['claude', 'codex', 'antigravity']) {
  test(provider + ' delivers changed literals, numbers and line breaks once in both directions', async (t) => {
    const prompt = '请检查 /tmp/old.js 和 [链接](https://old.example)\n保留 145 项。';
    const input = 'Check /tmp/new.js and keep 154 items.';
    const reply = 'See [report](https://old.example) in /tmp/old.js with 145 items.';
    const output = '查看 [报告](https://new.example)\n共 154 项。';
    const a = fixture(provider, { translate: (q) => q === prompt ? input : output });
    t.after(() => a.close());
    if (provider === 'claude') {
      assert.equal((await a.rewriteInput(claudeUser(prompt))).message.content, input);
    } else {
      const request = await a.ask(1, prompt);
      assert.equal((request.params.input ?? request.params.prompt)[0].text, input);
      if (provider === 'codex') await a.settle(1);
    }
    assert.equal(a.calls.length, 1);
    if (provider === 'claude') {
      const message = await a.rewriteOutput({
        type: 'assistant', session_id: 's',
        message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: reply }] },
      });
      assert.equal(message.message.content[0].text, output);
    } else if (provider === 'codex') {
      const message = await a.rewriteOutput({
        method: 'item/completed',
        params: { threadId: 's', turnId: 't', item: { id: 'i', type: 'agentMessage', text: reply } },
      });
      assert.equal(message.params.item.text, output);
    } else {
      const message = await a.rewriteOutput({
        method: 'session/update',
        params: { sessionId: 's', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply + '\n\n' },
        } },
      });
      assert.equal(message.params.update.content.text, output + '\n\n');
    }
    assert.equal(a.calls.length, 2);
    assert.deepEqual(a.calls[1].messages.slice(1, -1), outbound(prompt, input));
  });
}

test('Codex send_to_user reuses its event after a restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 't3-notice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const item = () => ({ type: 'mcpToolCall', id: 'notice', server: 't3-code', tool: 'send_to_user',
    result: { structuredContent: { sentMessage: 'Done.' } } });
  const a = fixture('codex', { dir });
  const live = await a.rewriteOutput({ method: 'item/completed', params: { threadId: 's', item: item() } });
  a.close();
  assert.equal(live.params.item.result.structuredContent.sentMessage, '完成。');
  assert.equal(a.calls.length, 1);
  const b = fixture('codex', { dir, offline: true });
  t.after(() => b.close());
  await b.rewriteInput({ method: 'thread/read', id: 'read', params: { threadId: 's' } });
  const past = await b.rewriteOutput({ id: 'read', result: { thread: { id: 's', turns: [{ items: [item()] }] } } });
  assert.deepEqual(past.result.thread.turns[0].items[0], live.params.item);
  assert.equal(b.calls.length, 0);
});
