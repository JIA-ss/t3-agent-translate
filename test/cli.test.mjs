import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loopback, completion } from './loopback.mjs';

const command = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
const q = '只检查测试结果';
const answer = '测试通过。';
const cases = [
  ['codex', ['app-server', '-c', 'thread_unload_delay_secs=0']],
  ['claude', ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json']],
  ['antigravity', ['acp']],
];
const input = (provider, s) => {
  if (provider === 'claude') return { type: 'user', message: { role: 'user', content: s } };
  if (provider === 'antigravity')
    return {
      id: 9,
      jsonrpc: '2.0',
      method: 'session/prompt',
      params: { sessionId: 's', prompt: [{ type: 'text', text: s }] },
    };
  return { id: 9, method: 'turn/start', params: { threadId: 't', input: [{ type: 'text', text: s }] } };
};
async function peer(t, provider, args, options = {}) {
  const calls = [];
  const api = await loopback({
    provider,
    command,
    args,
    handle: (url, body, res, headers) => {
      if (body.max_tokens === 16) return completion(res, 'MATCH');
      const text = body.messages.at(-1).content;
      calls.push(text);
      if (
        headers.authorization !== 'Bearer synthetic-key' ||
        url !== '/v1/chat/completions' ||
        text === '模拟故障' ||
        (options.outputOff && text === 'Tests passed.')
      ) {
        res.writeHead(401);
        res.end('failure details must not be logged');
      } else completion(res, text === q ? 'Only inspect the tests.' : answer);
    },
  });
  t.after(() => api.close());
  return { ...api, calls };
}
async function reply(api, provider) {
  if (provider === 'claude') {
    const msg = await api.receive((m) => m.type === 'assistant');
    const result = await api.receive((m) => m.type === 'result');
    assert.equal(result.result, msg.message.content[0].text);
    return result.result;
  }
  if (provider === 'antigravity') {
    let text = '';
    await api.receive((m) => {
      if (m.method === 'session/update') text += m.params.update.content.text;
      return m.id === 9;
    });
    return text;
  }
  const msg = await api.receive((m) => m.method === 'item/completed');
  await api.receive((m) => m.method === 'turn/completed');
  return msg.params.item.text;
}

for (const [provider, args] of cases) {
  test(provider + ' CLI preserves controls and reports only translated replies', async (t) => {
    const api = await peer(t, provider, args);
    const control = {
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'fixture', version: '0.0.0' }, capabilities: { tools: true } },
    };
    api.send(control);
    assert.deepEqual(await api.receive(() => true), control);
    const tool = { id: 4, result: { decision: 'accept', approval: 'literal text' } };
    api.send(tool);
    assert.deepEqual(await api.receive(() => true), tool);
    api.send(input(provider, q));
    assert.equal(await reply(api, provider), answer);
    assert.deepEqual(api.calls, [q, 'Tests passed.']);
    assert.doesNotMatch(JSON.stringify(api.events), /Tests pass|Only inspect/);
    if (provider === 'codex') {
      const result = await api.call(7, 'thread/resume', { threadId: 't' });
      assert.equal(result.thread.turns[0].items[0].text, answer);
      assert.equal(api.calls.length, 2);
    }
    assert.equal(api.stderr(), '');
  });
  test(provider + ' never passes failed translations to the child', async (t) => {
    const api = await peer(t, provider, args);
    api.send(input(provider, '模拟故障'));
    if (provider === 'claude') {
      const error = await api.receive((m) => m.type === 'result');
      assert.equal(error.is_error, true);
      assert.equal(error.num_turns, 0);
      assert.match(error.errors[0], /未发送/);
      assert.doesNotMatch(JSON.stringify(error), /模拟故障|synthetic-key|failure details/);
      api.send(input(provider, q));
      assert.equal(await reply(api, provider), answer);
    } else {
      const r = await api.receive((m) => m.id === 9);
      assert.equal(r.error.code, -32008);
      api.send(input(provider, q));
      assert.equal(await reply(api, provider), answer);
    }
    assert.deepEqual(api.calls, ['模拟故障', q, 'Tests passed.']);
    assert.doesNotMatch(api.stderr(), /failure details|模拟故障|synthetic-key/);
  });
  test(provider + ' keeps original model replies on translator outages', async (t) => {
    const api = await peer(t, provider, args, { outputOff: true });
    api.send(input(provider, q));
    assert.equal(await reply(api, provider), 'Tests passed.');
    assert.deepEqual(api.calls, [q, 'Tests passed.']);
    assert.doesNotMatch(JSON.stringify(api.events), /译文暂不可用|failure details/);
  });
}

test('Claude keeps the parent process alive after a child display failure and translates public progress', async (t) => {
  const calls = [];
  const api = await loopback({
    provider: 'claude',
    command,
    args: cases.find(([name]) => name === 'claude')[1],
    env: { TEST_COMPLETION: '1' },
    context: { compaction: 'follow' },
    handle: (_, body, res) => {
      if (body.max_tokens === 16) return completion(res, 'MATCH');
      const text = body.messages.at(-1).content.split('\n').at(-1);
      calls.push(text);
      const responses = {
        'Checking progress.': '正在检查进度。',
        'Tests passed.': answer,
        [q]: 'Only inspect the tests.',
      };
      completion(res, responses[text] ?? 'Translation temporarily unavailable.');
    },
  });
  t.after(() => api.close());
  const header = 'Delegated task "Demo · Report" [completed] in child thread thread:delegated-task:command%3Amcp%3Afixture%3Adelegate-task%3Aabc1234 (…1234):\n';
  api.send(input('claude', header + '【译文暂不可用，请稍后重试】'));
  const progress = await api.receive((m) => m.type === 'assistant');
  assert.deepEqual(progress.message.content, [{type:'text',text:'正在检查进度。'}]);
  assert.equal(await reply(api,'claude'),answer);
  api.send(input('claude',q));
  assert.equal(await reply(api,'claude'),answer);
  assert.deepEqual(calls,['Checking progress.', 'Tests passed.', q, 'Tests passed.']);
  assert.doesNotMatch(JSON.stringify(api.events),/Checking progress|private-signature|Tests passed|译文暂不可用/);
  assert.equal(api.stderr(),'');
});

test('T3 schema helpers pass through the CLI while ordinary chats still use adapters', async (t) => {
  const { invocation } = await import('../src/launch.mjs');
  for (const [provider, args] of [
    [
      'codex',
      ['exec', '--ephemeral', '--output-schema', 'schema.json', '--output-last-message', 'result', '-'],
    ],
    ['claude', ['-p', '--output-format', 'json', '--json-schema', '{}']],
    [
      'claude',
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--json-schema',
        '{}',
      ],
    ],
  ]) {
    const api = await loopback({
      provider,
      args,
      command,
      env: { TEST_SCHEMA: '1' },
      handle: () => assert.fail('no translation'),
    });
    t.after(() => api.close());
    const msg = input(provider, q);
    api.send(msg);
    assert.deepEqual(await api.receive(() => true), { args, msg });
  }
  for (const [provider, args] of cases) assert.equal(invocation(provider, args), 'chat');
  assert.equal(
    invocation('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json']),
    'chat'
  );
  assert.equal(invocation('codex', ['app-server', '--output-schema', 'x']), 'chat');
  assert.equal(
    invocation('claude', [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--',
      '--json-schema',
      '{}',
    ]),
    'chat'
  );
  assert.throws(() => invocation('codex', ['exec', '--output-schema-other', 'x']));
  assert.throws(() => invocation('claude', ['-p', '--output-format', 'json']));
});
