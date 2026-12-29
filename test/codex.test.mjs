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
test('native and unknown blocks stay opaque, text is translated atomically', async () => {
  const a = setup();
  const opaque = [
    { type: 'image', url: 'data:image/png;base64,AA' },
    { type: 'localAudio', path: '/private/录音' },
    { type: 'unexpected', text: 'private' },
    { type: 'text', text: null },
    ...Array(129).fill({ type: 'file' }),
  ];
  const r = start('不要部署');
  r.params.input.push(...structuredClone(opaque));
  r.params.input[0].text_elements = [{ placeholder: 'literal' }];
  assert.deepEqual((await a.input(r)).params.input, [
    { ...text('Do not deploy'), text_elements: [{ placeholder: 'literal' }] },
    ...opaque,
  ]);
  assert.deepEqual(a.calls, [['in', '不要部署']]);
  const bad = start('不要部署');
  bad.params.input.push(...opaque, text('FAIL'));
  await assert.rejects(a.input(bad));
  assert.equal(bad.params.input[0].text, '不要部署');
});
test('control, tools, approvals, reasoning and other protocol data remain untouched', async () => {
  const a = setup();
  for (const msg of [
    { method: 'initialize', params: { clientInfo: { name: 'demo' } } },
    { id: 4, result: { decision: 'accept' } },
    { method: 'item/completed', params: { item: { type: 'commandExecution', aggregatedOutput: 'Hello' } } },
    { method: 'item/commandExecution/outputDelta', params: { delta: 'Hello' } },
    { method: 'item/reasoning/summaryTextDelta', params: { delta: 'Hello' } },
    { id: 14, method: 'item/tool/call', params: { questions: [{ question: 'Hello' }] } },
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
  const evidence = '<external_context>中文</external_context>';
  assert.deepEqual(await a.input(start(evidence)), start(evidence));
  assert.deepEqual(a.calls, []);
});

test('steers, scheduled tasks and carried user turns preserve sender notes and external evidence', async () => {
  const note = '[T3 Code: the agent in T3 thread "other" sent this message, not the user.]\n\n';
  const schedule = '[T3 Code: scheduled task "job" sent this prompt, not the user typing in this chat.]\n\n';
  const evidence = text('<external_diff>不要部署</external_diff>');
  for (const [method, turnTrigger, prefix] of [
    ['turn/steer', undefined, note],
    ['turn/start', 'automation', schedule],
    ['turn/start', 'user', note + note],
    ['turn/start', 'user', note],
  ]) {
    const a = setup();
    const msg = start(prefix + '不要部署\n\nUser message:\n不要部署');
    msg.method = method;
    msg.params.turnTrigger = turnTrigger;
    msg.params.input.unshift(structuredClone(evidence));
    assert.deepEqual((await a.input(msg)).params.input, [
      evidence,
      text(prefix + 'Do not deploy\n\nUser message:\nDo not deploy'),
    ]);
    assert.deepEqual(a.calls, [
      ['in', '不要部署'],
      ['in', '不要部署'],
    ]);
  }
  const a = setup();
  for (const raw of ['[T3 Code: 不要部署]\n\nOK', '<external_diff>不要部署</external_other>'])
    assert.deepEqual(await a.input(start(raw)), start(raw.replace('不要部署', 'Do not deploy')));
});

test('Codex restores live question choices by request and question ID, including offline free text', async () => {
  const a = setup();
  const request = {
    id: 7,
    method: 'item/tool/requestUserInput',
    params: {
      questions: [
        {
          id: 'q',
          header: 'Hello',
          question: 'World',
          options: [{ label: 'Hello', description: 'World', value: 'Hello' }],
        },
      ],
    },
  };
  const shown = await a.output(request);
  assert.equal(shown.id, 7);
  assert.deepEqual(shown.params.questions, [
    {
      id: 'q',
      header: '你好',
      question: '世界',
      options: [{ label: '你好', description: '世界', value: 'Hello' }],
    },
  ]);
  const answer = { id: 7, result: { answers: { q: { answers: ['你好', '不要部署', '失败 FAIL'] } } } };
  const unrelated = { ...structuredClone(answer), id: '7' };
  assert.deepEqual(await a.input(structuredClone(unrelated)), unrelated);
  const result = await a.input(answer);
  assert.equal(result.id, 7);
  const values = result.result.answers.q.answers;
  assert.deepEqual(values.slice(0, 2), ['Hello', 'Do not deploy']);
  assert.match(values[2], /ask for the answer again/);
  assert.doesNotMatch(values[2], /失败/);
  assert.ok(!a.calls.some(([d, t]) => d === 'in' && t === '你好'));
  const repeat = { id: 7, result: { answers: { q: { answers: ['你好'] } } } };
  assert.deepEqual(await a.input(structuredClone(repeat)), repeat);
});

test('Codex async titles and choices round-trip through T3 message replies', async () => {
  const a = setup();
  const msg = finish('');
  msg.params.item.delivery = 'async';
  msg.params.item.questions = [{ title: 'Hello', options: ['World'] }, { title: 'World' }];
  const shown = (await a.output(msg)).params.item;
  assert.deepEqual(shown.questions, [{ title: '你好', options: ['世界'] }, { title: '世界' }]);
  const answer = start('你好\n世界\n\n世界\n不要部署');
  const elsewhere = structuredClone(answer);
  elsewhere.params.threadId = 'elsewhere';
  assert.equal((await a.input(elsewhere)).params.input[0].text, '你好\n世界\n\n世界\nDo not deploy');
  assert.deepEqual(await a.input(answer), start('Hello\nWorld\n\nWorld\nDo not deploy'));
});

test('Codex plan changes translate display fields only and preserve originals on failure', async () => {
  const a = setup();
  const msg = {
    method: 'turn/plan/updated',
    params: {
      explanation: 'Hello',
      plan: [
        { step: 'World', status: 'inProgress', id: 'Hello' },
        { step: 'Hello', status: 'pending' },
      ],
    },
  };
  assert.deepEqual((await a.output(structuredClone(msg))).params, {
    explanation: '你好',
    plan: [
      { step: '世界', status: 'inProgress', id: 'Hello' },
      { step: '你好', status: 'pending' },
    ],
  });
  // Steps already on the screen keep their wording when another field fails.
  msg.params.explanation = 'FAIL';
  const next = (await a.output(structuredClone(msg))).params;
  assert.equal(next.explanation, 'FAIL');
  assert.deepEqual(next.plan.map(({ step }) => step), ['世界', '你好']);
});

test('Codex uses identical display text across repeated finals with different delta boundaries only in that turn', async () => {
  let count = 0;
  const a = createCodex({ translate: async (s) => ++count + s });
  const original = 'First\n\nSecond';
  await a.output(delta('First\n\n'));
  const display = (await a.output(finish(original))).params.item.text;
  assert.equal(display, '1First\n\n2Second');
  assert.equal(await a.output(delta('First\n\nSe', 'other')), null);
  assert.equal((await a.output(finish(original, 'other'))).params.item.text, display);
  assert.equal((await a.output(finish(original, 'again'))).params.item.text, display);
  assert.equal(count, 2);
  const next = finish(original, 'next');
  next.params.turnId = 'later';
  assert.notEqual((await a.output(next)).params.item.text, display);
  assert.equal(count, 3);
});

test('repeated complete deltas keep the first display, but divergent continuations translate normally', async () => {
  let count = 0;
  const a = createCodex({ translate: async (s) => ++count + s });
  const first = await a.output(finish('Hello\n\n'));
  const repeat = await a.output(delta('Hello\n\n', 'repeat'));
  assert.equal(repeat.params.delta, first.params.item.text);
  assert.equal((await a.output(finish('Hello\n\n', 'repeat'))).params.item.text, first.params.item.text);
  assert.equal((await a.output(delta('Hello again\n\n', 'new'))).params.delta, '2Hello again\n\n');
});

test('failed question display retains the original, and a failed async answer returns to the user for a retry', async () => {
  let offline = true;
  const a = createCodex({
    translate: async (text) => {
      if (offline) throw Error('offline');
      return 'EN(' + text + ')';
    },
  });
  const msg = finish('');
  msg.params.item.delivery = 'async';
  msg.params.item.questions = [{ title: 'Choose', options: ['One', 'Two'] }];
  assert.deepEqual(await a.output(structuredClone(msg)), msg);
  await assert.rejects(a.input(start('Choose\n自定义')), /offline/);
  offline = false;
  const answer = await a.input(start('Choose\n自定义'));
  assert.equal(answer.params.input[0].text, 'Choose\nEN(自定义)');
});

test('Codex request IDs survive stalled batched displays and late results cannot change the question', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  const translate = async () => {
    throw Error('offline');
  };
  translate.fields = () => pending.promise;
  const a = createCodex({ translate });
  const msg = {
    id: 'question',
    method: 'item/tool/requestUserInput',
    params: { questions: [{ id: 'q', question: 'Choose' }] },
  };
  const result = a.output(structuredClone(msg));
  t.mock.timers.tick(15000);
  const shown = await result;
  pending.resolve(['late']);
  await Promise.resolve();
  assert.deepEqual(shown, msg);
  const answer = await a.input({ id: 'question', result: { answers: { q: { answers: ['自定义'] } } } });
  assert.equal(answer.id, 'question');
  assert.match(answer.result.answers.q.answers[0], /ask for the answer again/);
});

const notice = (sentMessage, id = 'send') => {
  const data = { sentMessage, message: "Shown to the user. Don't repeat it." };
  return {
    type: 'mcpToolCall', id, server: 't3-code', tool: 'send_to_user', status: 'completed',
    arguments: { message: 'Hello' }, result: { content: [text(JSON.stringify(data))], structuredContent: data }, error: null,
  };
};
const completed = (item) => ({ method: 'item/completed', params: { threadId: 't', item } });

test('send_to_user reuses the same item at completion, turn end and history replay', async () => {
  const calls = [];
  const a = createCodex({ translate: async (s, dir, meta) => { calls.push([s, dir, meta]); return '译' + calls.length; } });
  for (const change of [{ result: null }, { server: 'another' }, { tool: 'other' }, { error: {} }, { status: 'failed' },
    { result: { ...notice('Hello').result, isError: true } }]) {
    const m = completed({ ...notice('Hello'), ...change });
    assert.equal(JSON.stringify(await a.output(structuredClone(m))), JSON.stringify(m));
  }
  assert.equal(calls.length, 0);
  for (let i = 0; i < 2; i++) assert.deepEqual(await a.output(completed(notice('Hello'))), completed(notice('译1')));
  const turn = (s) => ({ method: 'turn/completed', params: { threadId: 't', turn: { items: [notice(s)] } } });
  assert.deepEqual(await a.output(turn('Hello')), turn('译1'));
  await a.input({ method: 'thread/items/list', id: 'read', params: { threadId: 't' } });
  const past = (s) => ({ id: 'read', result: { data: [notice(s)] } });
  assert.deepEqual(await a.output(past('Hello')), past('译1'));
  assert.deepEqual(calls, [['Hello', 'out', { sessionId: 't', replay: false, eventId: 'send' }]]);
});

test('send_to_user handles aliases and leaves all copies intact on failure or either size limit', async () => {
  for (const server of ['t3-code', 't3_code', 't3code', 't3-code-direct', 't3_code_direct']) {
    const calls = [];
    const a = createCodex({ translate: async (s) => {
      calls.push(s);
      if (s === 'Failure') throw Error('offline');
      return { Blank: ' ', Long: '😀'.repeat(2001), Bytes: '中'.repeat(3000), Hello: '你好' }[s];
    } });
    for (const source of ['Blank', 'Long', 'Failure', 'Bytes']) {
      const item = { ...notice(source, source), server };
      const block = item.result.content[0];
      block.text = '  ' + (source === 'Bytes' ? JSON.stringify(block.text) : block.text);
      const m = completed(item);
      assert.deepEqual(await a.output(structuredClone(m)), m);
    }
    assert.deepEqual(await a.output(completed({ ...notice('Hello'), server })), completed({ ...notice('你好'), server }));
    assert.deepEqual(calls, ['Blank', 'Long', 'Failure', 'Bytes', 'Hello'], server);
  }
});

test('collabAgentToolCall keeps the streamed child report and translates only new reports', async () => {
  const calls = [];
  const a = createCodex({ translate: async (s, dir, meta) => {
    calls.push([meta.sessionId, s]);
    return '译' + calls.length;
  } });
  await a.output(delta('Hello\n\n'));
  const child = await a.output(finish('Hello\n\nWorld'));
  const report = (message, next) => completed({
    type: 'collabAgentToolCall', id: 'wait', prompt: 'Original prompt',
    agentsStates: { t: { status: 'completed', message }, other: { status: 'completed', message: next },
      bad: { status: 'errored', message: 'Failure' }, lost: { status: 'notFound', message: 'Missing' } },
  });
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await a.output(report('Hello\n\nWorld', 'Done')), report(child.params.item.text, '译3'));
  assert.deepEqual(calls, [['t', 'Hello\n\n'], ['t', 'World'], ['other', 'Done']]);
});
