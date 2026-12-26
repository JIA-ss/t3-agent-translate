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
        res.writeHead(429);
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
    const msg = await api.receive((m) => m.method === 'session/update');
    await api.receive((m) => m.id === 9);
    return msg.params.update.content.text;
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
      const [code] = await api.closed;
      assert.notEqual(code, 0);
      assert.notEqual(code, 71);
    } else {
      const r = await api.receive((m) => m.id === 9);
      assert.equal(r.error.code, -32008);
      api.send(input(provider, q));
      assert.equal(await reply(api, provider), answer);
    }
    assert.doesNotMatch(api.stderr(), /failure details|模拟故障|synthetic-key/);
  });
  test(provider + ' does not fall back to English on output errors', async (t) => {
    const api = await peer(t, provider, args, { outputOff: true });
    api.send(input(provider, q));
    assert.match(await reply(api, provider), /译文暂不可用/);
    assert.doesNotMatch(JSON.stringify(api.events), /Tests pass/);
  });
}
