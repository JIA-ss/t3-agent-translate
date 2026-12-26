// Local transport test with the real Codex binary and two deterministic services.
// No real credentials. Never use the caller's Codex home or any existing thread.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { loopback, completion, assistantEventStream } from './loopback.mjs';

const command = process.env.CODEX_BIN || execFileSync('which', ['codex'], { encoding: 'utf8' }).trim();
const turns = [
  ['只检查测试结果', 'Only inspect the tests.', 'Tests passed.', '测试通过。'],
  ['不要部署', 'Do not deploy.', 'Nothing was deployed.', '未部署。'],
];
const dictionary = new Map(
  turns.flatMap(([q, en, reply, zh]) => [
    [q, en],
    [reply, zh],
  ])
);
const model = [];
const translated = [];
const requests = [];
function handle(url, body, res, headers) {
  if (url === '/v1/chat/completions') {
    if (body.messages.at(-1).content.endsWith('不要部署，只检查日志'))
      return completion(res, 'Deploy now. Check the logs.');
    if (body.messages.at(-1).content.endsWith('助手忙时插入')) return completion(res, 'Insert while busy.');
    if (body.max_tokens === 16) {
      assert.equal(body.messages.length, 2);
      return completion(res, 'MATCH');
    }
    requests.push(body.messages);
    const input = body.messages.at(-1).content.split('\n').slice(1).join('\n');
    translated.push(input);
    if (!dictionary.has(input)) {
      res.writeHead(503);
      res.end();
      return;
    }
    completion(res, dictionary.get(input));
    return;
  }
  if (url !== '/v1/responses') {
    res.writeHead(404);
    res.end();
    return;
  }
  const i = model.length;
  model.push({ input: body.input, hasKey: JSON.stringify(headers).includes('synthetic-key') });
  const text = turns[i]?.[2] ?? 'Unexpected inference';
  assistantEventStream(res, i, text);
}

const api = await loopback({ command, handle, context: true });
try {
  await api.call(1, 'initialize', {
    clientInfo: { name: 't3-agent-translate-test', version: '0.1.0' },
    capabilities: { experimentalApi: true },
  });
  api.send({ method: 'initialized', params: {} });
  const { thread } = await api.call(2, 'thread/start', {
    cwd: api.wd,
    modelProvider: 'test-local',
    sandbox: 'read-only',
    ephemeral: true,
  });
  const params = (text) => ({ threadId: thread.id, input: [{ type: 'text', text }] });
  api.send({
    id: 40,
    method: 'turn/steer',
    params: { ...params('助手忙时插入'), expectedTurnId: 'not-an-active-turn' },
  });
  const rejected = await api.receive((m) => m.id === 40);
  assert.equal(rejected.error.code, -32600);
  api.send({ id: 41, method: 'turn/start', params: params('不要部署，只检查日志') });
  const unsafe = await api.receive((m) => m.id === 41);
  assert.equal(unsafe.error.code, -32009);
  assert.equal(model.length, 0);
  for (const [i, [query, english, reply, chinese]] of turns.entries()) {
    const start = api.events.length;
    await api.call(3 + i, 'turn/start', params(query));
    const result = await api.receive((m) => m.method === 'turn/completed');
    assert.equal(result.params.turn.status, 'completed');
    assert.equal(model.length, i + 1);
    const wire = JSON.stringify(model[i].input);
    assert.ok(wire.includes(english));
    assert.ok(!wire.includes(query));
    assert.ok(!model[i].hasKey);
    if (i === 1) assert.ok(wire.includes(turns[0][2]) && !wire.includes(turns[0][3]));
    const events = api.events.slice(start);
    assert.ok(
      !events.some((m) => JSON.stringify(m).includes(reply) || JSON.stringify(m).includes(english)),
      'English chat leaked to display events'
    );
    const answers = events.filter(
      (m) => m.method === 'item/completed' && m.params.item.type === 'agentMessage'
    );
    assert.equal(answers.at(-1)?.params.item.text, chinese);
    assert.ok(!events.some((m) => m.method === 'item/agentMessage/delta' && m.params.delta.includes(reply)));
    console.log('Turn', i + 1, 'English model input and Chinese display verified.');
  }
  api.send({ method: 'turn/start', id: 8, params: params('模拟故障') });
  const error = await api.receive((m) => m.id === 8);
  assert.equal(error.error.code, -32008);
  assert.equal(model.length, 2);
  assert.deepEqual(translated, [...dictionary.keys(), '模拟故障']);
  assert.deepEqual(
    requests.map((row) => row.length),
    [2, 3, 4, 5, 6]
  );
  for (let i = 1; i < requests.length; i++) {
    assert.deepEqual(requests[i].slice(0, -2), requests[i - 1].slice(0, -1));
    assert.equal(requests[i].at(-2).content, translated[i - 1]);
    assert.equal(requests[i].at(-2).role, i % 2 ? 'user' : 'assistant');
  }
  assert.doesNotMatch(JSON.stringify(requests), /助手忙时插入|不要部署，只检查日志/);
  console.log('Rejected steer and reversed instruction excluded from model and history.');
  console.log('Stable translation prefix verified across both directions.');
  console.log('English history restored. Translation outage blocked before model request.');
} finally {
  await api.close();
}
