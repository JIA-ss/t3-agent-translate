import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdapter } from '../src/launch.mjs';
import { translatorSettings } from '../src/config.mjs';
import { createAntigravity } from '../src/antigravity.mjs';
import { createCodex } from '../src/codex.mjs';
import { displayQuestions } from '../src/questions.mjs';
import { translatePrompt } from '../src/delegated.mjs';
import { protect } from '../src/protect.mjs';
import { splitEnvelope } from '../src/envelope.mjs';

const words = {
  检查: 'Check', 开始: 'Start', 继续: 'Continue', 然后: 'Then', 请重试: 'Retry', 世界: 'Earth', 你好: 'Hello', 把: 'Change ', 改为: ' to ', 这里: 'Here',
  Check: '检查', Select: '选择', Choose: '选择', Run: '执行', Execute: '执行', Hello: '你好', World: '世界', Comment: '评论', Done: '完成',
  Started: '已开始', Next: '下一步', Note: '注意', SAMPLE: '样本', First: '第一段',
};
const pattern = new RegExp(Object.keys(words).sort((a, b) => b.length - a.length).join('|'), 'g');
function fixture(provider, answer) {
  const calls = [];
  const settings = translatorSettings({ baseUrl: 'http://localhost:1/v1', model: 'fake', context: true }, '');
  const a = createAdapter(provider, { ...settings, provider }, async (_, init) => {
    const { messages } = JSON.parse(init.body);
    const last = messages.at(-1).content;
    const text = last.startsWith('Translate into ') ? last.slice(last.indexOf('\n') + 1) : last;
    calls.push({ text, before: messages.slice(1, -1).map((m) => m.content).join('\n') });
    const content = answer?.(text) ?? text.replace(pattern, (word) => words[word]);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { ...a, calls };
}
let ids = 0;
const turn = (text, extra) => ({
  method: 'turn/start', id: ++ids, params: { threadId: 't', input: [{ type: 'text', text, ...extra }] },
});
const prompt = (text) => ({ method: 'session/prompt', id: ++ids, params: { sessionId: 't', prompt: [{ type: 'text', text }] } });
const sentText = (msg) => (msg.params.input ?? msg.params.prompt)[0].text;
const done = (item) => ({ method: 'item/completed', params: { threadId: 't', turnId: 'v', item } });

test('prose between two pieces of evidence is translated', async () => {
  const text = '<external_ide>你好</external_ide>检查<external_ide>开始</external_ide>';
  for (const [provider, make] of [['codex', turn], ['antigravity', prompt]]) {
    const a = fixture(provider);
    assert.equal(sentText(await a.rewriteInput(make(text))), text.replace('检查', 'Check'));
    assert.deepEqual(a.calls.map((c) => c.text), ['检查']);
    a.close();
  }
});

test('a sender line inside code or evidence is not a boundary', async () => {
  for (const held of ['~~~txt\n\nUser message:\n你好\n~~~', '<external_ide>\n\nUser message:\n你好\n</external_ide>']) {
    const a = fixture('codex');
    assert.equal(sentText(await a.rewriteInput(turn('检查\n\n' + held + '\n请重试'))), 'Check\n\n' + (held.startsWith('~') ? held.replace('你好', 'Hello') : held) + '\nRetry');
    assert.equal(a.calls.length, held.startsWith('~') ? 1 : 2);
    a.close();
  }
});

test('evidence in a replayed user message is neither sent out nor changed', async () => {
  const context = '\n\n<t3_context version="1">\n<context kind="terminal" id="log">\nSAMPLE\n</context>\n</t3_context>';
  const a = fixture('codex');
  const user = () => ({ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Check' + context }] });
  assert.equal((await a.rewriteOutput(done(user()))).params.item.content[0].text, '检查' + context);
  await a.rewriteInput({ method: 'thread/read', id: 'h', params: { threadId: 't' } });
  const read = await a.rewriteOutput({ id: 'h', result: { thread: { id: 't', turns: [{ items: [user()] }] } } });
  assert.equal(read.result.thread.turns[0].items[0].content[0].text, '检查' + context);
  assert.doesNotMatch(JSON.stringify(a.calls), /SAMPLE/);
  a.close();
});

test('a form answer shares the fate of its ACP prompt', async () => {
  const a = fixture('antigravity');
  const first = await a.rewriteInput(prompt('开始'));
  await a.rewriteOutput({
    id: 'form', method: 'elicitation/create',
    params: { sessionId: 't', mode: 'form', message: 'Comment', requestedSchema: { properties: { note: { type: 'string' } } } },
  });
  const answer = await a.rewriteInput({ id: 'form', result: { action: 'accept', content: { note: '继续' } } });
  assert.equal(answer.result.content.note, 'Continue');
  assert.match(a.calls.at(-1).before, /开始[\s\S]*Comment/);
  await a.rewriteOutput({
    method: 'session/update',
    params: { sessionId: 't', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done\n\n' } } },
  });
  assert.match(a.calls.at(-1).before, /开始[\s\S]*Comment[\s\S]*继续/);
  await a.rewriteOutput({ id: first.id, result: { stopReason: 'cancelled' } });
  await a.rewriteInput(prompt('检查'));
  assert.equal(a.calls.at(-1).before, '');
  a.close();
});

test('two shell variables do not enclose math', async () => {
  const a = fixture('codex');
  assert.equal(sentText(await a.rewriteInput(turn('把$HOME改为$PWD'))), 'Change $HOME to $PWD');
  assert.deepEqual(protect('Set $HOME or $PWD, then $x + y$ holds.').originals.map((o) => o.literal), ['$HOME', '$PWD', '$x + y$']);
  a.close();
});

test('unusual long inputs are scanned in linear time', () => {
  const acp = createAntigravity({ translate: async (text) => text });
  const chunk = (text) => ({ params: { sessionId: 't', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  const time = (fn) => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };
  const n = 200000;
  assert.ok(time(() => assert.equal(acp.passthrough(chunk('Monitor abcdef12 ended' + ' '.repeat(n) + '\nhello')), false)) < 1500);
  assert.equal(acp.passthrough(chunk('Monitor abcdef12 ended [stopped]\n')), true);
  assert.equal(acp.passthrough(chunk('<monitor-event id="a">x</monitor-event>\n')), true);
  assert.equal(acp.passthrough(chunk('<monitor-event id="a">x</monitor-event> Hello <monitor-event id="b">y</monitor-event>')), false);
  for (const text of ['Test ' + '`'.repeat(n), '<monitor-event '.repeat(n / 15), '<t3_context version="1">\n\n'.repeat(n / 26), '$a '.repeat(n / 3)])
    assert.ok(time(() => (protect(text), splitEnvelope(text), acp.passthrough(chunk(text)))) < 1500, text.slice(0, 20));
  return translatePrompt('<t3_context version="1">\n\n'.repeat(n / 26), async (text) => text);
});

test('Claude keeps the literals of similar reports from two children apart', async () => {
  const a = fixture('claude');
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
  const say = async (parent, text) =>
    (await a.rewriteOutput({
      type: 'assistant', session_id: 's', parent_tool_use_id: parent,
      message: { id: parent + text.length, role: 'assistant', content: [{ type: 'text', text }] },
    })).message.content[0].text;
  assert.equal(await say('A', 'Note: `x  y`'), '注意: `x  y`');
  assert.equal(await say('B', 'Note: `x y`'), '注意: `x y`');
  a.close();
});

test('a question from a Claude child and its answer stay out of the parent conversation', async () => {
  const a = fixture('claude');
  await a.rewriteOutput({ type: 'system', subtype: 'init', session_id: 's' });
  const say = (id, text) =>
    a.rewriteOutput({ type: 'assistant', session_id: 's', message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
  await say('1', 'Started');
  await a.rewriteOutput({
    type: 'control_request', request_id: 'q',
    request: { subtype: 'can_use_tool', agent_id: 'child', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Choose', options: [] }] } },
  });
  const answer = await a.rewriteInput({
    type: 'control_response',
    response: { subtype: 'success', request_id: 'q', response: { behavior: 'allow', updatedInput: { answers: { 选择: '这里' } } } },
  });
  assert.deepEqual(answer.response.response.updatedInput.answers, { Choose: 'Here' });
  assert.match(a.calls.at(-1).before, /Choose/);
  assert.doesNotMatch(a.calls.at(-1).before, /Started/);
  await say('2', 'Done');
  assert.match(a.calls.at(-1).before, /Started/);
  assert.doesNotMatch(a.calls.at(-1).before, /Choose|这里/);
  a.close();
});

test('mentions keep their byte range in the translated text and in its echo', async () => {
  const a = fixture('codex');
  const element = { byteRange: { start: 7, end: 12 }, placeholder: '@file' };
  const out = await a.rewriteInput(turn('检查 @file', { text_elements: [element] }));
  const [part] = out.params.input;
  assert.equal(part.text, 'Check @file');
  assert.deepEqual(part.text_elements, [{ byteRange: { start: 6, end: 11 }, placeholder: '@file' }]);
  await a.rewriteOutput({ id: out.id, result: { turn: { id: 'v' } } });
  const echo = await a.rewriteOutput(done({ type: 'userMessage', id: 'u', content: [structuredClone(part)] }));
  assert.deepEqual(echo.params.item.content[0], { type: 'text', text: '检查 @file', text_elements: [element] });
  a.close();
});

const ask = (id, title, options, text = '') => ({ type: 'agentMessage', id, text, delivery: 'async', questions: [{ title, options }] });
test('pending questions with one translation still return their own answers', async () => {
  const a = fixture('codex');
  const one = (await a.rewriteOutput(done(ask('a', 'Select', ['Run'])))).params.item.questions[0];
  const two = (await a.rewriteOutput(done(ask('b', 'Choose', ['Execute'])))).params.item.questions[0];
  assert.notEqual(one.title, two.title);
  assert.equal(sentText(await a.rewriteInput(turn(two.title + '\n' + two.options[0]))), 'Choose\nExecute');
  assert.equal(sentText(await a.rewriteInput(turn(one.title + '\n' + one.options[0]))), 'Select\nRun');
  a.close();
});

test('choice labels stay unique even when a translation looks like a disambiguated one', async () => {
  const labels = ['Run (Execute)', 'Run', 'Execute'];
  const question = await displayQuestions({ questions: [{ question: 'Q', options: labels.map((label) => ({ label })) }] }, async (slots) =>
    slots.map(({ text }) => ({ Q: '问', 'Run (Execute)': '执行（Execute）' })[text] ?? '执行')
  );
  const shown = question.input.questions[0].options.map(({ label }) => label);
  assert.equal(new Set(shown).size, 3);
  for (const [i, label] of shown.entries())
    assert.deepEqual((await question.restore({ answers: { 问: label } }, String)).answers, { Q: labels[i] });
});

test('an async question stays Chinese when its turn ends and when history is read', async () => {
  const a = fixture('codex');
  const item = () => ask('q', 'Check', ['World'], 'Hello');
  const shown = (await a.rewriteOutput(done(item()))).params.item;
  assert.deepEqual(shown, ask('q', '检查', ['世界'], '你好'));
  const requests = a.calls.length;
  const ended = await a.rewriteOutput({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'v', items: [item()] } } });
  assert.deepEqual(ended.params.turn.items[0], shown);
  await a.rewriteInput({ method: 'thread/read', id: 'r', params: { threadId: 't' } });
  const read = await a.rewriteOutput({ id: 'r', result: { thread: { id: 't', turns: [{ items: [item()] }] } } });
  assert.deepEqual(read.result.thread.turns[0].items[0], shown);
  assert.equal(a.calls.length, requests);
  a.close();
  // A question that is only read back is not waiting for an answer.
  const b = fixture('codex');
  await b.rewriteInput({ method: 'thread/read', id: 'r', params: { threadId: 't' } });
  const old = await b.rewriteOutput({ id: 'r', result: { thread: { id: 't', turns: [{ items: [item()] }] } } });
  assert.deepEqual(old.result.thread.turns[0].items[0], shown);
  assert.equal(sentText(await b.rewriteInput(turn('检查\n世界'))), 'Check\nEarth');
  b.close();
});

test('blank paragraphs in a typed answer are kept', async () => {
  const a = fixture('codex');
  await a.rewriteOutput(done(ask('a', 'Choose', ['Run'])));
  assert.equal(sentText(await a.rewriteInput(turn('选择\n继续\n\n\n\n然后'))), 'Choose\nContinue\n\n\n\nThen');
  a.close();
});

test('Codex and Antigravity show the translated part of an incomplete reply', async () => {
  const answer = (text) => (text.includes('BROKEN') ? text.replace('First', '第一段') : undefined);
  const text = 'First\n\nThis second paragraph stays BROKEN here';
  const codex = fixture('codex', answer);
  assert.equal((await codex.rewriteOutput(done({ type: 'agentMessage', id: 'm', text }))).params.item.text, text.replace('First', '第一段'));
  codex.close();
  const acp = fixture('antigravity', answer);
  const out = await acp.rewriteOutput({
    method: 'session/update',
    params: { sessionId: 't', update: { sessionUpdate: 'agent_message', messageId: 'm', content: [{ type: 'text', text }] } },
  });
  assert.equal(out.params.update.content[0].text, text.replace('First', '第一段'));
  acp.close();
});

test('Codex without a mention leaves other text elements alone', async () => {
  const a = createCodex({ translate: async () => 'Go' });
  const out = await a.input(turn('开始 @x', { text_elements: [{ placeholder: 'literal' }, { byteRange: { start: 7, end: 9 } }] }));
  assert.deepEqual(out.params.input[0].text_elements, [{ placeholder: 'literal' }]);
});
