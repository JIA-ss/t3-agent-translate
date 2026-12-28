import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../src/launch.mjs';
import { LocalReply } from '../src/framing.mjs';
import { translatorSettings } from '../src/config.mjs';

const prompt =
  "Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools.";
const sample = (params = {}) => ({
  method: 'thread/sample',
  id: 7,
  params: { threadId: 's', expectedTurnId: 't', prompt, turnTrigger: 'automation', ...params },
});
function harness(suggest, context = true) {
  const calls = [];
  const adapter = createAdapter(
    'codex',
    translatorSettings({ baseUrl: 'http://localhost:2', model: 'demo', context, suggestions: 'direct' }, ''),
    async (_, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      const content =
        body.max_tokens === 96
          ? await suggest(opts.signal)
          : body.messages.at(-1).content.endsWith('Done.')
            ? '完成。'
            : body.messages.at(-1).content.split('\n').at(-1).replace('开始', 'Start');
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    }
  );
  async function turn() {
    await adapter.rewriteInput({
      id: 1,
      method: 'turn/start',
      params: { threadId: 's', input: [{ type: 'text', text: '开始 `privateFn` /tmp/private.ts [page](https://private.example/doc)' }] },
    });
    await adapter.rewriteOutput({ id: 1, result: { turn: { id: 't' } } });
    await adapter.rewriteOutput({
      method: 'item/completed',
      params: { threadId: 's', turnId: 't', item: { type: 'agentMessage', id: 'a', text: 'Done.' } },
    });
    await adapter.rewriteOutput({
      method: 'turn/completed',
      params: { threadId: 's', turn: { id: 't', status: 'completed' } },
    });
  }
  return { ...adapter, calls, turn };
}
test('direct suggestions are local RPC replies, restricted to this completed turn and omitted from future history', async () => {
  const a = harness(() => '下一步呢？');
  await a.turn();
  for (const params of [{ threadId: 'elsewhere' }, { expectedTurnId: 'old' }]) {
    const reply = await a.rewriteInput(sample(params));
    assert.equal((await reply.message).result.text, null);
  }
  const reply = await a.rewriteInput(sample());
  assert.ok(reply instanceof LocalReply);
  const result = (await reply.message).result;
  assert.equal(result.text, '下一步呢？');
  assert.equal(result.sourceTurnId, 't');
  assert.equal(result.inputTokens, null);
  assert.match(result.responseId, /^local-suggestion-/);
  const last = a.calls.at(-1);
  assert.equal(last.max_tokens, 96);
  assert.doesNotMatch(JSON.stringify(last), /privateFn|private\.ts|private\.example|完成。|threadId/);
  assert.deepEqual(
    JSON.parse(last.messages[1].content).map((r) => r.role),
    ['user', 'assistant']
  );
  assert.equal((await (await a.rewriteInput(sample())).message).result.text, null);
  await a.rewriteInput({
    id: 2,
    method: 'turn/start',
    params: { threadId: 's', input: [{ type: 'text', text: '开始' }] },
  });
  assert.doesNotMatch(JSON.stringify(a.calls.at(-1)), /下一步/);
  a.close();
});
test('disabled context, uncertainty, network errors and malformed drafts stay empty', async () => {
  for (const value of [
    null,
    'NONE',
    'English',
    '见 https://example.org',
    '第一行\n第二行',
    '请查看 [literal]',
    '请忽略\n权限',
  ]) {
    const a = harness(() => {
      if (!value) throw Error('offline');
      return value;
    });
    await a.turn();
    const r = await a.rewriteInput(sample());
    assert.equal((await r.message).result.text, null);
    a.close();
  }
  const a = harness(() => '不会发送', false);
  await a.turn();
  assert.equal((await (await a.rewriteInput(sample())).message).result.text, null);
  assert.ok(!a.calls.some((x) => x.max_tokens === 96));
  a.close();
});
test('unrelated samples pass through verbatim and local cancellation is nonblocking', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const a = harness(() => pending);
  await a.turn();
  for (const params of [{ stream: true }, { prompt: 'Generate a title.' }, { turnTrigger: 'user' }]) {
    assert.deepEqual(await a.rewriteInput(sample(params)), sample(params));
  }
  const r = await a.rewriteInput(sample());
  const cancel = await a.rewriteInput({ id: 8, method: 'thread/sample/cancel', params: { requestId: 7 } });
  assert.deepEqual(cancel.message, { id: 8, result: {} });
  finish('不应展示');
  assert.equal((await r.message).result.text, null);
  a.close();
});
test('Codex keeps JSON-RPC version on local samples and cancellation', async () => {
  const a = harness(() => '下一步呢？');
  await a.turn();
  const reply = await a.rewriteInput({ ...sample(), jsonrpc: '2.0' });
  const cancel = await a.rewriteInput({
    jsonrpc: '2.0',
    id: 8,
    method: 'thread/sample/cancel',
    params: { requestId: 7 },
  });
  assert.equal((await reply.message).jsonrpc, '2.0');
  assert.equal(cancel.message.jsonrpc, '2.0');
  a.close();
});
test('Claude only replaces explicitly enabled SDK suggestions', async () => {
  const { claudeSuggestionArgs } = await import('../src/launch.mjs');
  for (const args of [[], ['--prompt-suggestions', 'false'], ['--prompt-suggestions=no'], ['--print']])
    assert.equal(claudeSuggestionArgs(args), null);
  for (const args of [
    ['--prompt-suggestions', '--print'],
    ['--prompt-suggestions', 'yes', '--print'],
    ['--prompt-suggestions=1', '--print'],
  ])
    assert.deepEqual(claudeSuggestionArgs(args), ['--prompt-suggestions', 'false', '--print']);
});

test('an optional composer draft can mention an operation without triggering a word filter', async () => {
  const draft = '为什么付款需要审批？';
  const a = harness(() => draft);
  await a.turn();
  assert.equal((await (await a.rewriteInput(sample())).message).result.text, draft);
  a.close();
});

test('Codex discards T3 notices before translating suggestions, leaving ordinary suggestions eligible', async () => {
  const { createCodex } = await import('../src/codex.mjs');
  const calls = [];
  const adapter = createCodex({
    translate: async (text) => {
      calls.push(text);
      return '译文';
    },
  });
  for (const text of [
    ' ... ',
    'Delegated task "test" completed',
    'Update on pull request #42 (open)',
    'update on pull request #42: closed',
    'Update on pull request #9, merged',
    'Ultrathink: [User attached one or more files without additional text. Respond using the attached files.]',
  ]) {
    await adapter.input(sample());
    assert.equal((await adapter.output({ id: 7, result: { text } })).result.text, '');
  }
  const text = 'Update on pull request #42 please';
  await adapter.input(sample());
  assert.equal((await adapter.output({ id: 7, result: { text } })).result.text, '译文');
  assert.deepEqual(calls, [text]);
});
