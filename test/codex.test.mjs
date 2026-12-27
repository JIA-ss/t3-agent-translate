import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCodex } from '../src/codex.mjs';

function setup() {
  const calls = [];
  const adapter = createCodex({
    translate: async (s, dir) => {
      calls.push([dir, s]);
      if (s.includes('FAIL')) throw Error('offline');
      return s.replace('不要部署', 'Do not deploy').replace('Hello', '你好').replace('World', '世界');
    },
    failureText: '【失败】',
  });
  return { ...adapter, calls };
}
const text = (s) => ({ type: 'text', text: s });
const start = (s) => ({ id: 1, method: 'turn/start', params: { threadId: 't', input: [text(s)] } });
const delta = (s, id = 'i') => ({
  method: 'item/agentMessage/delta',
  params: { threadId: 't', turnId: 'v', itemId: id, delta: s },
});
const finish = (s, id = 'i') => ({
  method: 'item/completed',
  params: { threadId: 't', turnId: 'v', item: { type: 'agentMessage', id, text: s, phase: 'final_answer' } },
});

test('start, steer and user echo keep the original; unrelated fields are not sent for translation', async () => {
  const a = setup();
  for (const method of ['turn/start', 'turn/steer']) {
    const data = { ...start('不要部署'), method };
    data.params.config = { note: '不允许发送' };
    const msg = await a.input(data);
    assert.equal(msg.params.input[0].text, 'Do not deploy');
    assert.equal(msg.params.config.note, '不允许发送');
  }
  const m = await a.output({
    method: 'item/completed',
    params: { threadId: 't', item: { type: 'userMessage', content: [text('Do not deploy')] } },
  });
  assert.equal(m.params.item.content[0].text, '不要部署');
  assert.ok(a.calls.every(([, v]) => v === '不要部署'));
});
test('drop unsupported payloads before any translation, block on failures', async () => {
  const a = setup();
  for (const item of [
    { type: 'image' },
    { type: 'file' },
    { type: 'unexpected' },
    { ...text('hello'), text_elements: [{}] },
  ]) {
    const r = start('不要部署');
    r.params.input.push(item);
    await assert.rejects(a.input(r));
  }
  assert.deepEqual(a.calls, []);
  await assert.rejects(a.input(start('FAIL')));
});
test('control, tools, approvals, reasoning and other protocol data remain untouched', async () => {
  const a = setup();
  for (const msg of [
    { method: 'initialize', params: { clientInfo: { name: 'demo' } } },
    { id: 4, result: { decision: 'accept' } },
    { method: 'item/completed', params: { item: { type: 'commandExecution', aggregatedOutput: 'Hello' } } },
    { method: 'item/commandExecution/outputDelta', params: { delta: 'Hello' } },
    { method: 'item/reasoning/summaryTextDelta', params: { delta: 'Hello' } },
    { id: 14, method: 'item/tool/requestUserInput', params: { questions: [{ question: 'Hello' }] } },
  ]) {
    const before = structuredClone(msg);
    assert.deepEqual(await a.input(msg), before);
    assert.deepEqual(await a.output(msg), before);
  }
  assert.equal(a.calls.length, 0);
});
test('interleaved streaming paragraphs and final items never leak English or duplicate content', async () => {
  const a = setup();
  assert.equal(await a.output(delta('Hel')), null);
  assert.equal(await a.output(delta('Wor', 'j')), null);
  const first = await a.output(delta('lo\n\n'));
  assert.equal(first.params.delta, '你好\n\n');
  assert.equal(await a.output(delta('World')), null);
  const whole = await a.output(finish('Hello\n\nWorld'));
  assert.equal(whole.params.item.text, '你好\n\n世界');
  assert.equal((await a.output(finish('World', 'j'))).params.item.text, '世界');
});
test('output failure falls back to original text, history retries translation on replay', async () => {
  const a = setup();
  assert.equal((await a.output(finish('FAIL'))).params.item.text, 'FAIL');
  await a.input({ method: 'thread/resume', id: 15, params: { threadId: 't' } });
  const r = await a.output({
    id: 15,
    result: {
      thread: {
        id: 't',
        turns: [
          {
            items: [
              { type: 'agentMessage', text: 'Hello' },
              { type: 'userMessage', content: [text('World')] },
            ],
          },
        ],
      },
    },
  });
  assert.equal(r.result.thread.turns[0].items[0].text, '你好');
  assert.equal(r.result.thread.turns[0].items[1].content[0].text, '世界');
});

test('Codex keeps native app and skill identifiers out of the translator', async () => {
  const a = setup();
  const msg = start('不要部署');
  const references = [
    { type: 'skill', name: 'sample', path: '/demo/SKILL.md' },
    { type: 'mention', name: 'demo', path: 'app://demo' },
  ];
  msg.params.input.push(...structuredClone(references));
  assert.deepEqual((await a.input(msg)).params.input.slice(1), references);
  assert.deepEqual(a.calls, [['in', '不要部署']]);
});

test('machine context is never sent for translation', async () => {
  const a = setup();
  const original = '<external_context>machine-only</external_context>';
  assert.deepEqual(await a.input(start(original)), start(original));
  await assert.rejects(a.input(start('<external_context>中文</external_context>')));
  assert.deepEqual(a.calls, []);
});
