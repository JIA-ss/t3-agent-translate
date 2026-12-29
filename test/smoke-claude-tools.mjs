// Exercise questions, subagents, plans, documents and interrupts with the
// installed CLI, in the same mode as T3. All endpoints are local.
import { requestText } from './requests.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { loopback, completion } from './loopback.mjs';

const command = process.env.CLAUDE_BIN || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const dict = new Map([
  ['问我一个问题', 'Ask me a question.'],
  ['派一个子任务', 'Dispatch a subagent.'],
  ['后台派一个子任务', 'Start a background task.'],
  ['先写计划', 'Write a plan first.'],
  ['查看附件', 'Read the attachment.'],
  ['继续', 'Continue.'],
  ['两个都要，先迁移', 'Both, migrate first.'],
  ['Database', '数据库'],
  ['Which database should we use?', '我们应该使用哪个数据库？'],
  ['Keep SQLite', '保留 SQLite'],
  ['No migration.', '无需迁移。'],
  ['Move to Postgres', '迁移到 Postgres'],
  ['Needs a migration.', '需要迁移。'],
  ['The answer is recorded.', '答案已记录。'],
  ['All three files are valid.', '三个文件都有效。'],
  ['The subagent finished.', '子任务已完成。'],
  ['The task is running.', '任务正在运行。'],
  ['# Plan', '# 计划'],
  ['Check the config first.', '先检查配置。'],
  ['The plan is ready.', '计划已准备好。'],
  ['The attachment is empty.', '附件是空的。'],
  ['Still here.', '仍然在线。'],
]);
const text = (value) => [{ type: 'text', text: value }];
const call = (name, input) => [{ type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', '').slice(0, 22), name, input }];
const question = {
  header: 'Database',
  question: 'Which database should we use?',
  multiSelect: false,
  options: [
    { label: 'Keep SQLite', description: 'No migration.' },
    { label: 'Move to Postgres', description: 'Needs a migration.' },
  ],
};
const seen = [], translations = [];
let stalled = 0;
function reply(body) {
  const all = JSON.stringify(body.messages);
  const last = JSON.stringify(body.messages.filter((m) => m.role === 'user').at(-1));
  if (all.includes('Check the three files.') && !all.includes('Dispatch a subagent.') && !all.includes('Start a background task.')) return text('All three files are valid.');
  if (last.includes('Which database should we use?')) return text('The answer is recorded.');
  if (last.includes('Ask me a question.')) return call('AskUserQuestion', { questions: [question] });
  if (last.includes('Async agent launched')) return text('The task is running.');
  if (last.includes('Dispatch a subagent.') || last.includes('Start a background task.'))
    return call('Agent', {
      description: 'Check files',
      prompt: 'Check the three files.',
      subagent_type: 'general-purpose',
      run_in_background: last.includes('Start a background task.'),
    });
  if (last.includes('All three files are valid.')) return text('The subagent finished.');
  if (last.includes('Write a plan first.')) return call('ExitPlanMode', { plan: '# Plan\n\nCheck the config first.' });
  if (last.includes('captured')) return text('The plan is ready.');
  if (last.includes('Read the attachment.')) return text('The attachment is empty.');
  if (last.includes('Continue.')) return text('Still here.');
  return text('Unexpected call.');
}
function stream(res, body, content) {
  const id = 'msg_' + randomUUID();
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (type, obj) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...obj }) + '\n\n');
  const usage = { input_tokens: 32, output_tokens: 8 };
  send('message_start', {
    message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  content.forEach((block, index) => {
    const tool = block.type === 'tool_use';
    send('content_block_start', { index, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', {
      index,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    send('content_block_stop', { index });
  });
  send('message_delta', {
    delta: { stop_reason: content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage,
  });
  send('message_stop', {});
  res.end();
}

const session = randomUUID();
const api = await loopback({
  command,
  provider: 'claude',
  timeout: 25000,
  context: { compaction: 'follow' },
  args: [
    '--output-format=stream-json',
    '--verbose',
    '--input-format=stream-json',
    '--permission-prompt-tool=stdio',
    '--session-id=' + session,
    '--tools=default',
    '--permission-mode=default',
    '--include-partial-messages',
    '--model=sonnet',
  ],
  env: ({ baseUrl, home }) => ({
    ANTHROPIC_BASE_URL: new URL(baseUrl).origin,
    ANTHROPIC_API_KEY: 'fixture-only',
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
  }),
  handle: (url, body, res) => {
    if (url === '/v1/chat/completions') {
      translations.push(body.messages);
      const last = requestText(body.messages.at(-1).content);
      if (last.includes('慢速')) return void stalled++;
      const parts = last.split('\n\n').map((part) => dict.get(part));
      if (parts.includes(undefined)) {
        res.writeHead(400);
        return res.end();
      }
      return completion(res, parts.join('\n\n'));
    }
    if (url.split('?')[0] !== '/v1/messages') {
      res.writeHead(404);
      return res.end();
    }
    seen.push(JSON.stringify(body.messages));
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          id: 'msg_' + randomUUID(),
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: text('Demo'),
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      );
    }
    stream(res, body, reply(body));
  },
});
const done = (event) => event.type === 'result';
const ask = (content, uuid = randomUUID()) => {
  api.send({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null });
  return uuid;
};
const permission = (tool) => api.receive((e) => e.type === 'control_request' && e.request?.tool_name === tool);
const respond = (request, response) =>
  api.send({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response } });
try {
  api.send({
    type: 'control_request',
    request_id: 'init',
    request: { subtype: 'initialize', hooks: {}, forwardSubagentText: true },
  });
  await api.receive((e) => e.type === 'control_response' && e.response.request_id === 'init');

  const answers = [
    ['保留 SQLite', 'Keep SQLite'],
    ['两个都要，先迁移', 'Both, migrate first.'],
  ];
  for (const [answer, expected] of answers) {
    ask('问我一个问题');
    const request = await permission('AskUserQuestion');
    const shown = request.request.input.questions[0];
    assert.deepEqual(shown, {
      header: '数据库',
      question: '我们应该使用哪个数据库？',
      multiSelect: false,
      options: [
        { label: '保留 SQLite', description: '无需迁移。' },
        { label: '迁移到 Postgres', description: '需要迁移。' },
      ],
    });
    respond(request, {
      behavior: 'allow',
      updatedInput: { questions: [shown], answers: { [shown.question]: answer } },
      toolUseID: request.request.tool_use_id,
    });
    assert.equal((await api.receive(done)).result, '答案已记录。');
    assert.ok(seen.at(-1).includes('Which database should we use?') && seen.at(-1).includes(expected));
  }
  console.log('Question shown in Chinese and answered in the original wording.');

  ask('派一个子任务');
  assert.equal((await api.receive(done)).result, '子任务已完成。');
  const own = api.events.filter((e) => e.type === 'assistant' && e.parent_tool_use_id).flatMap((e) => e.message.content);
  const reports = api.events.filter((e) => e.type === 'user' && e.tool_use_result?.agentId);
  assert.ok(own.some((block) => block.text === '三个文件都有效。'), 'subagent text');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].tool_use_result.content[0].text, '三个文件都有效。');
  assert.ok(!JSON.stringify(reports).includes('All three files are valid.'));
  console.log('Subagent text and its final report show the same translation.');

  ask('后台派一个子任务');
  const note = await api.receive((e) => e.subtype === 'task_notification');
  assert.equal(note.summary, '三个文件都有效。');
  await api.receive((e) => e.type === 'result' && e.result === '子任务已完成。');
  console.log('Background report translated, and the session answered it.');

  api.send({ type: 'control_request', request_id: 'plan', request: { subtype: 'set_permission_mode', mode: 'plan' } });
  ask('先写计划');
  const plan = await permission('ExitPlanMode');
  // The CLI fills the request from the plan file, which this fixture lacks.
  // T3 then shows the plan of the assistant message.
  const written = api.events.findLast((e) => e.type === 'assistant').message.content[0];
  assert.equal(written.input.plan, '# 计划\n\n先检查配置。');
  respond(plan, {
    behavior: 'deny',
    message: 'The client captured your proposed plan. Stop here.',
    toolUseID: plan.request.tool_use_id,
  });
  assert.equal((await api.receive(done)).result, '计划已准备好。');
  assert.ok(seen.at(-1).includes('# Plan') && !seen.at(-1).includes('计划'));
  console.log('Plan shown in Chinese and kept in the original wording for the model.');

  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF').toString('base64');
  ask([
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
    { type: 'text', text: '查看附件' },
  ]);
  assert.equal((await api.receive(done)).result, '附件是空的。');
  assert.ok(seen.at(-1).includes(pdf));
  console.log('Document delivered next to the translated text.');

  const calls = seen.length;
  const slow = ask('慢速翻译');
  while (!stalled) await new Promise((resolve) => setTimeout(resolve, 10));
  const started = Date.now();
  api.send({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } });
  const stopped = await api.receive(done);
  assert.deepEqual(stopped.user_message_uuids, [slow]);
  assert.equal(stopped.terminal_reason, 'aborted_streaming');
  assert.ok(Date.now() - started < 800, 'interrupt waited for the translator');
  assert.equal(seen.length, calls);
  ask('继续');
  assert.equal((await api.receive(done)).result, '仍然在线。');
  assert.ok(!seen.some((messages) => /\p{Script=Han}/u.test(messages)), 'the model received Chinese');
  const history = translations.at(-1).slice(1, -1)
    .flatMap((m) => (m.role === 'user' ? requestText(m.content) : m.content).split('\n\n'));
  const count = (value) => history.filter((line) => line === value).length;
  for (const value of [question.question, ...question.options.map((o) => o.label)])
    assert.equal(count(value), answers.length, value);
  for (const value of ['两个都要，先迁移', 'Check the config first.']) assert.equal(count(value), 1, value);
  assert.doesNotMatch(JSON.stringify(history), /慢速翻译|All three files are valid|三个文件都有效/);
  console.log('Interrupt withdrew a prompt during translation. The session continued.');
} catch (error) {
  console.error('Only local diagnostics:', {
    modelCalls: seen.length,
    last: seen.at(-1)?.slice(-600),
    events: api.events.slice(-6).map((e) => JSON.stringify(e).slice(0, 400)),
    stderr: api.stderr().slice(-300),
  });
  throw error;
} finally {
  await api.close();
}
