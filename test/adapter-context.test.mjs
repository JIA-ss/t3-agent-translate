import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../src/launch.mjs';
import { translatorSettings } from '../src/config.mjs';
import { renderChunk } from '../src/chunks.mjs';
import { createClaude } from '../src/claude.mjs';

// Marks each Chinese or English run, and records the final request of a call.
function fixture(provider) {
  const calls = [];
  const settings = translatorSettings(
    { baseUrl: 'http://localhost:1/v1', model: 'fake', context: { compaction: 'follow' } },
    ''
  );
  const a = createAdapter(provider, { ...settings, provider }, async (_, init) => {
    const { messages } = JSON.parse(init.body);
    const text = messages.at(-1).content.split('\n').slice(1).join('\n');
    calls.push({ text, messages });
    const content = /\p{Script=Han}/u.test(text)
      ? text.replace(/[\p{Script=Han}，。？]+/gu, 'Words')
      : text.replace(/[A-Za-z][A-Za-z ]*[A-Za-z]/g, (run) => '译' + run.length);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { ...a, calls };
}
const plan = (status, last = 'Ship it') => ({
  method: 'turn/plan/updated',
  params: { threadId: 't', turnId: 'v', plan: [{ step: 'Read the code', status }, { step: last, status: 'pending' }] },
});

test('a plan update translates only new steps, inside the conversation', async () => {
  const a = fixture('codex');
  await a.rewriteInput({ method: 'turn/start', id: 1, params: { threadId: 't', input: [{ type: 'text', text: '检查代码' }] } });
  await a.rewriteOutput({ id: 1, result: { turn: { id: 'v' } } });
  const first = await a.rewriteOutput(plan('inProgress'));
  assert.deepEqual(first.params.plan.map(({ step }) => step), ['译13', '译7']);
  assert.equal(a.calls.length, 2);
  assert.match(JSON.stringify(a.calls[1].messages), /检查代码/);
  const second = await a.rewriteOutput(plan('completed'));
  assert.deepEqual(second.params.plan.map(({ step, status }) => [step, status]), [['译13', 'completed'], ['译7', 'pending']]);
  assert.equal(a.calls.length, 2);
  await a.rewriteOutput(plan('completed', 'Write the release notes'));
  assert.deepEqual(a.calls.slice(2).map(({ text }) => text), ['Write the release notes']);
  a.close();
});

test('comments typed on an attached selection are translated for every agent', async () => {
  const text =
    '看这里\n\n<t3_context version="1">\n<context kind="review-comment" id="c1">\nfile: src/甲.js\ncomment:\n  请改名\n</context>\n</t3_context>';
  const expected = text.replace('看这里', 'Words').replace('请改名', 'Words');
  for (const [provider, message] of [
    ['claude', { type: 'user', session_id: 's', message: { role: 'user', content: text } }],
    ['codex', { method: 'turn/start', id: 1, params: { threadId: 's', input: [{ type: 'text', text }] } }],
    ['antigravity', { method: 'session/prompt', id: 1, params: { sessionId: 's', prompt: [{ type: 'text', text }] } }],
  ]) {
    const a = fixture(provider);
    const out = await a.rewriteInput(message);
    assert.equal(out.message?.content ?? (out.params.input ?? out.params.prompt)[0].text, expected, provider);
    assert.doesNotMatch(JSON.stringify(a.calls), /甲/);
    a.close();
  }
});

test('attached context in an unknown form stays exactly as T3 wrote it', async () => {
  const context = '<t3_context version="1">\n<context kind="new" id="x" extra="1">\n标题：甲\n</context>\n</t3_context>';
  const a = fixture('codex');
  const out = await a.rewriteInput({
    method: 'turn/start',
    id: 1,
    params: { threadId: 's', input: [{ type: 'text', text: '看这里\n\n' + context }] },
  });
  assert.equal(out.params.input[0].text, 'Words\n\n' + context);
  a.close();
});

test('a sender note with a Chinese title is translated, not passed on', async () => {
  const a = fixture('codex');
  const note = '[T3 Code: scheduled task "每日检查" sent this prompt, not the user typing in this chat.]\n\n开始';
  const out = await a.rewriteInput({
    method: 'turn/start',
    id: 1,
    params: { threadId: 's', turnTrigger: 'agent', input: [{ type: 'text', text: note }] },
  });
  assert.equal(out.params.input[0].text, note.replace('每日检查', 'Words').replace('开始', 'Words'));
  a.close();
});

test('a reply with closed code blocks is one request, and only open halves are kept apart', async () => {
  const rendered = [];
  const render = async (text) => {
    rendered.push(text);
    return '<' + text + '>';
  };
  const state = {};
  const whole = 'One\n\n```js\na\n```\n\nTwo\n\n~~~\nb\n~~~\n\nThree';
  assert.equal(await renderChunk(state, whole, render), '<' + whole + '>');
  assert.equal(await renderChunk(state, 'Four\n\n```\nc\n', render), '<Four\n\n>```\nc\n');
  assert.equal(await renderChunk(state, 'd\n\n', render), 'd\n\n');
  assert.equal(await renderChunk(state, 'e\n```\nFive\n\n```\nf', render), 'e\n```\n<Five\n\n>```\nf');
  assert.equal(await renderChunk(state, '\n```\n', render), '\n```\n');
  assert.equal(await renderChunk(state, 'Six', render), '<Six>');
  assert.deepEqual(rendered, [whole, 'Four\n\n', 'Five\n\n', 'Six']);
});

test('Claude never offers one of T3 notices as a suggestion', async () => {
  const a = createClaude({ translate: async (text) => '译' + text });
  const offer = (suggestion) => a.output({ type: 'prompt_suggestion', suggestion });
  assert.equal((await offer('Run the tests')).suggestion, '译Run the tests');
  for (const text of ['Delegated task "A" [completed]', 'Update on pull request #7: merged', '...'])
    assert.equal(await offer(text), null);
});
