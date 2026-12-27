import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../src/launch.mjs';
import { translatorSettings } from '../src/config.mjs';

const text = (value) => ({ type: 'text', text: value });
const options = translatorSettings({ model: 'local', baseUrl: 'http://127.0.0.1:1/v1', context: true }, '');
const formats = {
  codex: {
    ask: (id, input) => ({ id: 3, method: 'turn/start', params: { threadId: id, input } }),
    answer: (id, content) => ({
      method: 'item/completed',
      params: { threadId: id, turnId: 'r', item: { type: 'agentMessage', id: 'item', text: content } },
    }),
    tool: {
      method: 'item/completed',
      params: { threadId: 'abc', item: { type: 'commandExecution', aggregatedOutput: 'hidden-output' } },
    },
  },
  antigravity: {
    ask: (id, prompt) => ({ id: 3, method: 'session/prompt', params: { sessionId: id, prompt } }),
    answer: (id, value) => ({
      method: 'session/update',
      params: {
        sessionId: id,
        update: { sessionUpdate: 'agent_message', messageId: 'item', content: [text(value)] },
      },
    }),
    tool: {
      method: 'session/update',
      params: { sessionId: 'abc', update: { sessionUpdate: 'tool_call_update', text: 'hidden-output' } },
    },
  },
  claude: {
    ask: (id, content) => ({ type: 'user', session_id: id, message: { role: 'user', content } }),
    answer: (id, value) => ({
      type: 'assistant',
      session_id: id,
      message: { id: 'item', role: 'assistant', content: [text(value)] },
    }),
    tool: {
      type: 'assistant',
      session_id: 'abc',
      message: { role: 'assistant', content: [{ type: 'tool_use', input: 'hidden-output' }] },
    },
  },
};
function bridge(name) {
  const calls = [];
  const adapter = createAdapter(name, options, async (_, opts) => {
    const { messages } = JSON.parse(opts.body);
    calls.push(messages);
    const q = messages.at(-1).content.split('\n').at(-1);
    if (q === '故障') return new Response(null, { status: 401 });
    const content = {
      检查: 'Inspect',
      Ready: '就绪',
      再试: 'Retry',
      继续: 'Continue',
      临时片段: 'Temporary fragment',
    }[q];
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { ...adapter, calls };
}
const exchange = (source, target, language = 'English') => [
  { role: 'user', content: 'Translate into ' + language + ':\n' + source },
  { role: 'assistant', content: target },
];
for (const [name, format] of Object.entries(formats)) {
  test(name + ' shares exchanges across directions but never tools or other sessions', async () => {
    const a = bridge(name);
    let seq = 0;
    const ask = async (s, q) => {
      const request = format.ask(s, [text(q)]);
      if (name === 'claude') return a.rewriteInput(request);
      request.id = ++seq;
      await a.rewriteInput(request);
      if (name === 'codex') await a.rewriteOutput({ id: seq, result: { turn: { id: 'turn' } } });
    };
    await ask('abc', '检查');
    await a.rewriteOutput(format.answer('abc', 'Ready'));
    if (name === 'antigravity') await a.rewriteOutput({ id: seq, result: { stopReason: 'end_turn' } });
    assert.deepEqual(await a.rewriteOutput(structuredClone(format.tool)), format.tool);
    await ask('abc', '再试');
    await ask('xyz', '继续');
    assert.equal(a.calls.length, 4);
    assert.deepEqual(a.calls[2].slice(1, -1), [
      ...exchange('检查', 'Inspect'),
      ...exchange('Ready', '就绪', 'Simplified Chinese'),
    ]);
    assert.doesNotMatch(JSON.stringify(a.calls[2]), /hidden-output|abc/);
    assert.equal(a.calls[3].length, 2);
    a.close();
  });
  test(
    name + ' forwards image blocks untouched and rolls back a partial input on error',
    async () => {
      const a = bridge(name);
      async function blocked(parts) {
        const run = () => a.rewriteInput(format.ask('abc', parts));
        if (name === 'claude') assert.equal((await run()).message.is_error, true);
        else assert.equal((await run()).message.error.code, -32008);
      }
      const image = { type: 'image', url: 'data:image/png;base64,xyz' };
      const out = await a.rewriteInput({ ...format.ask('images', [text('检查'), structuredClone(image)]), id: 90 });
      assert.deepEqual(out.message?.content ?? out.params.input ?? out.params.prompt, [text('Inspect'), image]);
      assert.doesNotMatch(JSON.stringify(a.calls), /data:image/);
      if (name === 'claude') await a.rewriteOutput({ type: 'result', session_id: 'images', subtype: 'success' });
      const before = a.calls.length;
      await blocked([text('临时片段'), text('故障')]);
      assert.equal(a.calls.length - before, 2, 'the second part must reach the simulated outage');
      await a.rewriteInput(format.ask('abc', [text('继续')]));
      assert.equal(a.calls.at(-1).length, 2);
      a.close();
    }
  );
}

test('Claude associates its first input with init and keeps completed turns out of other sessions', async () => {
  const a = bridge('claude'),
    f = formats.claude;
  await a.rewriteInput(f.ask('', [text('检查')]));
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 'first' });
  await a.rewriteOutput(f.answer('first', 'Ready'));
  assert.deepEqual(a.calls[1].slice(1, -1), exchange('检查', 'Inspect'));
  await a.rewriteOutput({ type: 'result', subtype: 'success', session_id: 'first' });
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 'second' });
  await a.rewriteInput(f.ask('second', [text('继续')]));
  assert.equal(a.calls[2].length, 2);
  a.close();
});
test('Claude stages all prompts before the first init and commits them together', async () => {
  const a = bridge('claude'),
    f = formats.claude;
  await a.rewriteInput(f.ask('', [text('检查')]));
  await a.rewriteInput(f.ask('', [text('再试')]));
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 'new' });
  await a.rewriteOutput(f.answer('new', 'Ready'));
  const pending = [...exchange('检查', 'Inspect'), ...exchange('再试', 'Retry')];
  assert.deepEqual(a.calls.at(-1).slice(1, -1), pending);
  await a.rewriteOutput({ type: 'result', subtype: 'success', session_id: 'new' });
  await a.rewriteInput(f.ask('new', [text('继续')]));
  assert.deepEqual(a.calls.at(-1).slice(1, -1), [...pending, ...exchange('Ready', '就绪', 'Simplified Chinese')]);
  a.close();
});
