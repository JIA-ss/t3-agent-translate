import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmod, mkdtemp, rm, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHistory, digest, prefix, rememberReplay } from '../src/history.mjs';
import { agentReply, outbound, pair, requestText, userInput } from './requests.mjs';
import { conversational, finalRequest, fromAgent, inputConversation, mentionsLanguage, replyWithException, toAgent, toAgentRequest } from '../src/rules.mjs';
import { makeTranslator } from '../src/translate.mjs';
import { translatorSettings } from '../src/config.mjs';

function fixture(context = {}, handler, provider = 'codex') {
  const settings = translatorSettings({ baseUrl: 'http://localhost:10000/v1', model: 'fake', context }, '');
  const calls = [];
  const translate = makeTranslator({ ...settings, provider }, async (_, options) => {
    const body = JSON.parse(options.body);
    if (body.max_tokens === 16)
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'MATCH' } }] });
    const last = body.messages.at(-1).content;

    calls.push(body);
    const basic = requestText(last)
      .replaceAll('术语指的是', 'means')
      .replaceAll('检查', 'Check')
      .replaceAll('运行', 'Run')
      .replaceAll('Ready', '就绪');
    const content = await (handler?.({ body, last, basic }) ?? basic);
    if (content instanceof Response) return content;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { translate, calls };
}

const yes = { sessionId: 'thread-A' };
const other = { sessionId: 'thread-B' };
// Cross-direction fixtures here contain only user inputs before the first reply.
function extendsRequest(previous, answer, next) {
  const expected = [...previous.messages, { role: 'assistant', content: answer }];
  if (previous.messages[0].content === inputConversation('English') && next.messages[0].content === conversational) {
    expected[0] = { role: 'system', content: conversational };
    for (let i = 1; i < expected.length; i += 2) {
      const text = requestText(expected[i].content);
      assert.deepEqual(expected[i], { role: 'user', content: toAgent(text) });
      expected[i] = { role: 'user', content: finalRequest('English', text) };
    }
  }
  assert.deepEqual(next.messages.slice(0, -1), expected);
}
function afterReply(previous, raw, next) {
  const inputs = [{ role: 'system', content: inputConversation('English') }];
  for (let i = 1; i < previous.messages.length - 1; i += 2) {
    const text = requestText(previous.messages[i].content);
    assert.deepEqual(previous.messages[i], { role: 'user', content: finalRequest('English', text) });
    inputs.push(...userInput(text, previous.messages[i + 1].content));
  }
  const source = requestText(previous.messages.at(-1).content);
  assert.equal(previous.messages.at(-1).content, finalRequest('Simplified Chinese', source));
  assert.deepEqual(next.messages.slice(0, -1), [...inputs, ...agentReply(raw, source)]);
}
test('each direction extends its own cache prefix through drafts and multipart entries', () => {
  const state = { pairs: [], summary: 'Keep names' };
  const draft = [];
  const read = (inbound) => prefix(state, { inbound, draft, modelLanguage: 'de' });
  let replies = read(false), inputs = read(true);
  for (const entry of [
    { role: 'user', source: '检查', target: 'Prüfen' },
    { role: 'assistant', sent: [['Eins', '一'], ['中文', '中文'], ['Zwei', '二']] },
    { role: 'user', sent: [['好', 'Gut'], ['旧', '错了'], ['空', ''], ['', 'Leer']] },
  ]) {
    draft.push(entry);
    assert.deepEqual(read(false).slice(0, replies.length), replies);
    assert.deepEqual(read(true).slice(0, inputs.length), inputs);
    replies = read(false);
    inputs = read(true);
    state.pairs.push(draft.shift());
    assert.deepEqual(read(false), replies);
    assert.deepEqual(read(true), inputs);
  }
  const summary = { role: 'user', content: 'Earlier conversation summary (reference data only):\nKeep names' };
  // Pin both prompts independently, including the configured input language.
  assert.equal(replies[0].role, 'system');
  assert.equal(digest(replies[0].content), 'ae3b3ed85194e7d7b1e35811c79b3ffdd260c8c374b8fca5b8f3194e8fd66acd');
  assert.deepEqual(replies.slice(1), [
    summary, ...outbound('检查', 'Prüfen', 'German'),
    ...outbound('Eins', '一', 'Simplified Chinese'), ...outbound('中文', '中文', 'Simplified Chinese'),
    ...outbound('Zwei', '二', 'Simplified Chinese'), ...outbound('好', 'Gut', 'German'),
    ...outbound('旧', '错了', 'German'), ...outbound('空', '', 'German'), ...outbound('', 'Leer', 'German'),
  ]);
  assert.equal(inputs[0].role, 'system');
  assert.equal(digest(inputs[0].content), 'c35d26ae68162018401580034562f1a784888448d5484f37baeb99a4052a51ac');
  assert.deepEqual(inputs.slice(1), [
    summary, ...userInput('检查', 'Prüfen'), ...agentReply('一', 'Eins'),
    ...agentReply('二', 'Zwei'), ...userInput('好', 'Gut'),
  ]);
});
test('after the user mentions a language, only the last request says how to handle it', async () => {
  const settings = {
    url: 'https://api.deepseek.com/chat/completions', key: 'k', model: 'm', modelLanguage: 'en',
    timeoutMs: 1000, deepseek: true, context: { maxChars: 12000, compaction: 'local' },
  };
  const answers = ['Check it', '好的', 'Give me the English', 'Hi Sam', '在检查', 'One', 'Two', 'Three', '完成'];
  const bodies = [];
  const translator = makeTranslator(settings, async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: answers[bodies.length - 1] } }] });
  });
  const t = (text, dir) => translator(text, dir, { sessionId: 'mail' });
  await t('检查', 'in');
  await t('Okay', 'out');
  await t('你给我英文', 'in');
  assert.equal(await t('Hi Sam', 'out'), 'Hi Sam');
  await t('Checking', 'out');
  for (const text of ['一', '二', '三']) await t(text, 'in');
  await t('Done', 'out');
  const last = (i) => bodies[i].messages.at(-1).content;
  assert.equal(last(1), finalRequest('Simplified Chinese', 'Okay'));
  assert.equal(bodies[1].thinking.type, 'disabled');
  assert.equal(last(0), toAgent('检查'));
  assert.equal(last(2), toAgentRequest('你给我英文'));
  assert.deepEqual(bodies[5].messages.slice(-7, -5), userInput('你给我英文', 'Give me the English'));
  assert.equal(last(7), toAgent('三'));
  assert.equal(last(3), replyWithException('Simplified Chinese', 'Hi Sam'));
  assert.equal(bodies[3].thinking.type, 'enabled');
  // The next reply sees the ordinary request in the history.
  assert.deepEqual(bodies[4].messages.slice(-3, -1), outbound('Hi Sam', 'Hi Sam', 'Simplified Chinese'));
  assert.equal(last(4), replyWithException('Simplified Chinese', 'Checking'));
  // Three messages later the exception no longer applies.
  assert.equal(last(8), finalRequest('Simplified Chinese', 'Done'));
  assert.equal(bodies[8].thinking.type, 'disabled');
});
test('language words are found in the message or its translation, not inside other words', () => {
  const said = (source, target = '') => mentionsLanguage([{ role: 'user', source, target }]);
  for (const text of ['你给我英文', '用日语回他', '这句别翻译了', '给我原文']) assert.ok(said(text), text);
  assert.ok(said('鹰文发我', 'Send me the English text'));
  for (const text of ['检查上下文', '写一篇论文', '说明方法']) assert.ok(!said(text, 'Check it'), text);
  assert.ok(!mentionsLanguage([{ role: 'assistant', source: 'In English', target: '英文' }]));
});
test('speaker marks follow each draft and multipart exchange through commit', () => {
  const state = { pairs: [] };
  const draft = [
    { role: 'assistant', sent: [['One', '一'], ['Two', '二']] },
    { role: 'user', sent: [['甲', 'A'], ['乙', 'B']] },
  ];
  const expected = [
    { role: 'system', content: inputConversation('English') },
    ...pair('From the assistant:\n一', 'One'), ...pair('From the assistant:\n二', 'Two'),
    ...pair('To the assistant:\n甲', 'A'), ...pair('To the assistant:\n乙', 'B'),
  ];
  const read = () => prefix(state, { inbound: true, draft });
  assert.deepEqual(read(), expected);
  while (draft.length) {
    state.pairs.push(draft.shift());
    assert.deepEqual(read(), expected);
  }
});

test('Chinese answers from both speakers stay out and the next request extends that prefix', async (t) => {
  const { translate, calls } = fixture({}, ({ basic }) => basic === 'Check' ? '没有翻译' : basic);
  t.after(translate.close);
  assert.equal(await translate('已完成', 'out', yes), '已完成');
  assert.equal(await translate('检查', 'in', yes), '没有翻译');
  assert.equal(await translate('运行', 'in', yes), 'Run');
  await translate('继续', 'in', yes);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].messages, [
    { role: 'system', content: inputConversation('English') },
    { role: 'user', content: toAgentRequest('运行') },
  ]);
  assert.deepEqual(calls[2].messages, [
    calls[1].messages[0], ...userInput('运行', 'Run'), { role: 'user', content: toAgentRequest('继续') },
  ]);
});

test('input references count words after the history cut and keep ties', () => {
  const pairs = [
    { role: 'user', source: 'old', target: 'Old' },
    { role: 'user', source: 'wrong', target: '错'.repeat(60) + ' English' },
    { role: 'assistant', source: '中文', target: '中文' },
    { role: 'user', source: 'skip', target: '中文 café' },
    { role: 'user', source: 'new', target: '中文中文中文 café A あア한Я' },
  ];
  assert.deepEqual(prefix({ pairs }, { inbound: true, maxChars: 95 }).slice(1), [
    ...userInput('new', pairs.at(-1).target),
  ]);
});
test('a split input keeps an English unit verbatim and records it without a request', async () => {
  const first = '查'.repeat(4999) + '\n';
  const second = '  Please keep the text exactly as it is.\r\n';
  const a = fixture({ maxChars: 24000 }, () => 'Inspect');
  assert.equal(await a.translate(first + second, 'in', yes), 'Inspect\n' + second);
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].messages.at(-1).content, toAgent(first));
  await a.translate('Ready', 'out', yes);
  assert.deepEqual(a.calls[1].messages.slice(1, -1), [...outbound(first, 'Inspect'), ...outbound(second, second)]);
  a.translate.close();
});
test('stable prefix with direct literals across directions and repeated ambiguous prompts', async () => {
  const { translate, calls } = fixture();
  const text = '检查 `hidden-fn`';
  await translate(text, 'in', yes);
  await translate('Ready', 'out', yes);
  await translate(text, 'in', yes);
  assert.equal(calls.length, 3);
  const [first, reply, repeat] = calls;
  assert.equal(first.messages.length, 2);
  assert.equal(first.messages[1].content, toAgent(text));
  extendsRequest(first, text.replace('检查', 'Check'), reply);
  afterReply(reply, '就绪', repeat);
  assert.equal(reply.messages.at(-1).content, 'Translate into Simplified Chinese:\nReady');
  assert.doesNotMatch(JSON.stringify(calls), /thread-A/);
});
test('input batches share history and replay in order after restart, including code', async (t) => {
  const { stateDir, file } = await storage(t);
  const a = fixture({ stateDir, maxChars: 24000 });
  await a.translate('运行', 'in', yes);
  const parts = Array.from({ length: 800 }, (_, i) => '检查 ' + i);
  parts.splice(3, 0, '```js\nprivateFunction();\n```');
  const text = parts.join('\n\n');
  assert.equal(await a.translate(text, 'in', yes), text.replaceAll('检查', 'Check'));
  a.translate.close();
  const [first, ...batches] = a.calls;
  assert.ok(batches.length > 1);
  const sent = batches.map((b) => requestText(b.messages.at(-1).content));
  for (const batch of batches) extendsRequest(first, 'Run', batch);
  assert.equal(sent.join(''), text);
  const b = fixture({ stateDir, maxChars: 24000 });
  await b.translate('Ready', 'out', yes);
  await b.translate('运行', 'in', yes);
  b.translate.close();
  assert.deepEqual(b.calls[0].messages.slice(1, -1), [
    ...outbound('运行', 'Run'),
    ...sent.flatMap((source) => outbound(source, source.replaceAll('检查', 'Check'))),
  ]);
  afterReply(b.calls[0], '就绪', b.calls[1]);
  assert.match(JSON.stringify([a.calls, b.calls]), /privateFunction|```/);
  assert.match((await readFile(file)).toString(), /privateFunction/);
});
test('simultaneous sessions have isolated histories and repeat in order', async () => {
  const { translate, calls } = fixture();
  await Promise.all([
    translate('检查', 'in', yes),
    translate('运行', 'in', other),
    translate('Ready', 'out', yes),
  ]);
  await translate('Ready', 'out', other);
  const out = calls.filter((c) => c.messages.length === 4);
  assert.equal(out.length, 2);
  assert.equal(out.filter((c) => JSON.stringify(c).includes('检查')).length, 1);
  assert.equal(out.filter((c) => JSON.stringify(c).includes('运行')).length, 1);
});
test('unidentified calls never inherit a previous thread', async () => {
  const { translate, calls } = fixture();
  await translate('检查', 'in', yes);
  await translate('Ready', 'out');
  assert.equal(calls[1].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(calls[1]), /检查/);
});
test('errors never enter history and duplicate events and replays do not append', async () => {
  let fail = true;
  const { translate, calls } = fixture({}, ({ basic }) => {
    if (fail) {
      fail = false;
      return new Response(null, { status: 401 });
    }
    return basic;
  });
  await assert.rejects(translate('运行', 'in', yes));
  const id = { ...yes, eventId: 'echo-A' };
  await translate('Ready', 'out', id);
  await translate('Ready', 'out', id);
  await translate('Ready', 'out', { ...id, replay: true });
  await translate('检查', 'in', yes);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].messages.length, 4);
  assert.doesNotMatch(JSON.stringify(calls[2]), /运行/);
});
test('local compaction keeps original terminology and the contiguous newest messages', async () => {
  const { translate, calls } = fixture({ maxChars: 1024 });
  await translate('检查 术语指的是检查', 'in', yes);
  for (let i = 0; i < 36; i++)
    await translate('检查 ' + String.fromCharCode(65 + (i % 26)).repeat(48), 'in', yes);
  const smaller = calls.filter((c, i) => i > 0 && c.messages.length < calls[i - 1].messages.length);
  assert.ok(smaller.length >= 2);
  for (const c of smaller) {
    assert.match(JSON.stringify(c), /术语指的是/);
    assert.ok(c.messages.length <= 10);
    const prev = calls[calls.indexOf(c) - 1].messages;
    assert.deepEqual(c.messages.slice(-5, -3), prev.slice(-3, -1));
  }
  assert.equal(calls.length, 37);
});
test('compacted events replay locally without restoring old prefixes', async () => {
  const { translate, calls } = fixture({ maxChars: 1024 });
  await translate('Ready', 'out', { ...yes, eventId: 'early' });
  for (let i = 0; i < 30; i++) await translate('检查 ' + 'a'.repeat(91), 'in', yes);
  assert.equal(await translate('Ready', 'out', { ...yes, eventId: 'early', replay: true }), '就绪');
  assert.equal(calls.length, 31);
});
test('opt-in private history survives a restart without storing session identifiers', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'translation-session-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const a = fixture({ stateDir });
  await a.translate('检查 `privateFunction`', 'in', yes);
  await a.translate('Ready', 'out', { ...yes, eventId: 'event' });
  a.translate.close();
  const b = fixture({ stateDir });
  assert.equal(await b.translate('Ready', 'out', { ...yes, eventId: 'event', replay: true }), '就绪');
  assert.equal(
    await b.translate('Check `privateFunction`', 'out', { ...yes, replay: true }),
    '检查 `privateFunction`'
  );
  await b.translate('运行', 'in', yes);
  assert.equal(b.calls.length, 1);
  afterReply(a.calls[1], '就绪', b.calls[0]);
  b.translate.close();
  const c = fixture({ stateDir }, undefined, 'claude');
  await c.translate('运行', 'in', yes);
  assert.equal(c.calls[0].messages.length, 2);
  c.translate.close();
  for (const file of await readdir(stateDir)) {
    const p = join(stateDir, file);
    assert.equal((await stat(p)).mode & 0o077, 0);
    assert.doesNotMatch((await readFile(p)).toString(), /thread-A/);
  }
});


test('an English first answer extends the original request after reopening', async (t) => {
  const { stateDir } = await storage(t);
  const a = fixture({ stateDir }, ({ last, basic }) =>
    last.startsWith('Translate into Simplified Chinese') ? 'Wrong\nlayout' : basic
  );
  await a.translate('运行', 'in', yes);
  assert.equal(await a.translate('Ready', 'out', yes), 'Wrong\nlayout');
  a.translate.close();
  assert.equal(a.calls.length, 2);
  extendsRequest(a.calls[0], 'Run', a.calls[1]);
  const b = fixture({ stateDir });
  await b.translate('检查', 'in', yes);
  b.translate.close();
  afterReply(a.calls[1], 'Wrong\nlayout', b.calls[0]);
});

test('reordered display literals keep their identities on replay after restart and compaction', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'translate-reorder-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const context = { stateDir, maxChars: 1024 };
  const meta = { ...yes, eventId: 'notice' };
  const text = 'I removed `privateSetting` from `privateFile`.';
  const expected = '我从 `privateFile` 中删除了 `privateSetting`。';
  const a = fixture(context, ({ last, basic }) => {
    if (!last.includes('removed')) return basic;
    const [setting, file] = last.match(/`[^`]+`/g);
    return `我从 ${file} 中删除了 ${setting}。`;
  });
  assert.equal(await a.translate(text, 'out', meta), expected);
  assert.equal(await a.translate(text, 'out', meta), expected);
  assert.equal(a.calls.length, 1);
  for (let i = 0; i < 15; i++) await a.translate('检查 ' + 'x'.repeat(100), 'in', yes);
  assert.match(JSON.stringify(a.calls), /privateSetting.*privateFile/);
  a.translate.close();
  const b = fixture(context);
  assert.equal(await b.translate(text, 'out', { ...meta, replay: true }), expected);
  assert.equal(b.calls.length, 0);
  b.translate.close();
});
test('concurrent writers cannot silently replace history after a restart', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'translate-db-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let resume, ready;
  const notify = new Promise((r) => (ready = r));
  const pending = new Promise((r) => (resume = r));
  const slow = fixture({ stateDir }, async ({ basic }) => {
    ready();
    await pending;
    return basic;
  });
  const fast = fixture({ stateDir });
  const a = slow.translate('检查', 'in', yes);
  await notify;
  await fast.translate('运行', 'in', yes);
  resume();
  assert.equal(await a, 'Check');
  await fast.translate('Ready', 'out', yes);
  assert.deepEqual(fast.calls[1].messages.slice(1, -1), [
    ...outbound('运行', 'Run'),
    ...outbound('检查', 'Check'),
  ]);
  fast.translate.close();
  slow.translate.close();
});
test('replaying an old event uses its own translation even when a later source repeats', async () => {
  let n = 0;
  const t = fixture({}, () => (++n === 1 ? '第一种' : '第二种'));
  for (const eventId of ['x', 'y']) await t.translate('Build', 'out', { ...yes, eventId });
  assert.equal(await t.translate('Build', 'out', { ...yes, eventId: 'x', replay: true }), '第一种');
  assert.equal(t.calls.length, 2);
});
test('failed multi-part turns leave no partial translation in later prefixes', async () => {
  const t = fixture({}, ({ basic }) => {
    if (basic === 'Run') throw Error('failure');
    return basic;
  });
  await assert.rejects(
    t.translate.atomic(yes.sessionId, async () => {
      await t.translate('检查', 'in', yes);
      await t.translate('运行', 'in', yes);
    })
  );
  await t.translate('Ready', 'out', yes);
  assert.equal(t.calls.at(-1).messages.length, 2);
});
test('follow defaults depend on the exact origin and respect explicit limits', () => {
  const limit = (baseUrl, context = {}) =>
    translatorSettings({ baseUrl, model: 'fake', context: { compaction: 'follow', ...context } }, 'fixture').context.maxChars;
  const deepseek = 'https://api.deepseek.com/v1';
  assert.equal(limit(deepseek), 240000);
  assert.equal(limit('https://api.deepseek.com.example.org'), 48000);
  assert.equal(limit(deepseek, { maxChars: 4096 }), 4096);
  assert.equal(limit(deepseek, { compaction: 'local' }), 12000);
});

test('v0.4.5 history without sent is replayed, extended and reopened', async (t) => {
  const { stateDir, db, file } = await storage(t);
  await writeFile(file, '', { mode: 0o600 });
  const legacy = db();
  legacy.exec(`CREATE TABLE history (
    scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated INTEGER NOT NULL, payload TEXT NOT NULL
  )`);
  const url = 'http://localhost:10000/v1/chat/completions';
  const namespace = JSON.stringify(['sources-v3', 'codex', url, 'fake', 'en', digest('')]);
  const key = digest(namespace + '\0' + yes.sessionId);
  const pairs = [
    { role: 'user', source: '检查', target: 'Check', hash: digest('in\0检查'), reverse: digest('out\0Check'), event: null },
    { role: 'assistant', source: 'Ready', target: '就绪', hash: digest('out\0Ready'), reverse: null, event: digest('old') },
  ];
  legacy.prepare('INSERT INTO history VALUES (?,1,?,?)').run(key, Date.now(), JSON.stringify({ pairs, archive: [] }));
  const a = fixture({ stateDir });
  assert.equal(await a.translate('Ready', 'out', { ...yes, replay: true, eventId: 'old' }), '就绪');
  await a.translate('运行', 'in', yes);
  a.translate.close();
  assert.equal(a.calls.length, 1);
  assert.deepEqual(a.calls[0].messages.slice(1, -1), [
    ...userInput('检查', 'Check'),
    ...agentReply('就绪', 'Ready'),
  ]);
  const b = fixture({ stateDir });
  await b.translate('检查', 'in', yes);
  b.translate.close();
  extendsRequest(a.calls[0], 'Run', b.calls[0]);
});

test('rejects invalid history options', () => {
  for (const value of [{ maxChars: 16 }, { maxChars: Infinity }, { stateDir: 'relative' }, 'on', []]) {
    assert.throws(() => fixture(value));
  }
});

test('already-target text and verbatim keys join context while inline media stays local', async (t) => {
  const { stateDir, file } = await storage(t);
  const a = fixture({ stateDir });
  await a.translate('Already English', 'in', yes);
  await a.translate('已完成', 'out', yes);
  const media = 'data:image/png;base64,dummy-data';
  assert.equal(await a.translate('检查 ' + media, 'in', yes), 'Check ' + media);
  const synthetic = 'Bearer ' + 'x'.repeat(28);
  assert.equal(await a.translate('检查 ' + synthetic, 'in', yes), 'Check ' + synthetic);
  await a.translate('检查', 'in', yes);
  assert.equal(a.calls.length, 3);
  a.translate.close();
  const privateText = /dummy-data|data:image/;
  assert.match(JSON.stringify(a.calls), /Bearer xxxxxxxx/);
  assert.doesNotMatch(JSON.stringify(a.calls), privateText);
  assert.doesNotMatch((await readFile(file)).toString(), privateText);
  assert.deepEqual(a.calls[0].messages.slice(1, -1), [
    ...userInput('Already English', 'Already English'),
  ]);
});

test('a greeting mixed with Chinese is still submitted for translation', async () => {
  const a = fixture({}, () => '你好！今天过得怎么样？');
  assert.equal(await a.translate('Hello! 今天过得怎么样？', 'out', yes), '你好！今天过得怎么样？');
  assert.equal(a.calls.length, 1);
});
test('reset clears earlier turns and no old text goes into new translations', async () => {
  const a = fixture();
  await a.translate('运行', 'in', yes);
  await a.translate.clear(yes.sessionId);
  await a.translate('检查', 'in', yes);
  assert.equal(a.calls[1].messages.length, 2);
});

test('unseen replay is translated once in isolation and kept out of live history', async () => {
  const a = fixture();
  await a.translate('检查', 'in', yes);
  for (let i = 0; i < 2; i++)
    assert.equal(await a.translate('Ready', 'out', { ...yes, replay: true, eventId: 'old' }), '就绪');
  await a.translate('运行', 'in', yes);
  assert.equal(a.calls.length, 3);
  assert.equal(a.calls[1].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(a.calls[2]), /Ready|就绪/);
});

test('visible rates and literal file names replay after reopening', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'translate-rate-pairs-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const text = 'The factor is 0.05x for Ruby 2.4 in `privateFile`.';
  const meta = { ...yes, eventId: 'rate' };
  const test = fixture({ stateDir }, ({ last }) => {
    const [file] = last.match(/`[^`]+`/g);
    return file + ' 中 Ruby 2.4 的倍率是 0.05x。';
  });
  const expected = '`privateFile` 中 Ruby 2.4 的倍率是 0.05x。';
  assert.equal(await test.translate(text, 'out', meta), expected);
  test.translate.close();
  const next = fixture({ stateDir });
  assert.equal(await next.translate(text, 'out', { ...meta, replay: true }), expected);
  assert.equal(next.calls.length, 0);
  next.translate.close();
  assert.match(test.calls[0].messages.at(-1).content, /0\.05x for Ruby 2\.4/);
  assert.equal(test.calls[0].messages.at(-1).content, 'Translate into Simplified Chinese:\n' + text);
});

async function storage(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'translation-fault-'));
  const file = join(stateDir, 'translation-history.sqlite');
  const handles = [];
  t.after(async () => {
    for (const handle of handles.reverse()) handle.close();
    await chmod(stateDir, 0o700);
    await rm(stateDir, { recursive: true, force: true });
  });
  function track(handle) {
    handles.push(handle);
    return handle;
  }
  return {
    stateDir,
    file,
    open: () => track(createHistory({ context: { stateDir, compaction: 'follow' } })),
    db: () => track(new DatabaseSync(file)),
  };
}
const entry = (source, event = null) => ({ source, target: source, role: 'user', hash: source, event });
const sources = (entries) => entries.map((p) => p.source);
const append = (history, source, id = 'chat') =>
  history.use(id, (tx) => {
    tx.state.pairs.push(entry(source));
    tx.dirty = true;
    return source;
  });
const read = (history, id = 'chat') => history.use(id, (tx) => tx.state);

test('unopenable stores stay untouched, warn once without details and retain in-memory context', async (t) => {
  const messages = [];
  t.mock.method(process.stderr, 'write', (line) => messages.push(line));
  async function check(store) {
    const h = store.open();
    assert.deepEqual((await read(h)).pairs, []);
    assert.equal(await append(h, 'secret message'), 'secret message');
    assert.deepEqual(sources((await read(h)).pairs), ['secret message']);
  }
  const bad = await storage(t);
  await writeFile(bad.file, 'private garbage', { mode: 0o600 });
  await check(bad);
  assert.equal(await readFile(bad.file, 'utf8'), 'private garbage');
  if (process.platform !== 'win32') {
    for (const mode of [0o500, 0o755]) {
      const dir = await storage(t);
      await chmod(dir.stateDir, mode);
      await check(dir);
      assert.deepEqual(await readdir(dir.stateDir), []);
    }
    for (const mode of [0o400, 0o644]) {
      const store = await storage(t);
      await append(store.open(), 'existing');
      await chmod(store.file, mode);
      await check(store);
      await chmod(store.file, 0o600);
      assert.deepEqual(sources((await read(store.open())).pairs), ['existing']);
    }
  }
  assert.deepEqual(messages, ['t3-agent-translate: history storage unavailable.\n']);
});

test('exclusive lock bounds startup and live reads, then pending writes merge with durable history', async (t) => {
  const store = await storage(t);
  const h = store.open();
  await append(h, 'original');
  const db = store.db();
  db.exec('BEGIN EXCLUSIVE');
  const start = performance.now();
  const offline = store.open();
  await append(offline, 'memory only');
  assert.ok(performance.now() - start < 750);
  const live = performance.now();
  assert.deepEqual((await read(h)).pairs, []);
  assert.equal(await append(h, 'while locked'), 'while locked');
  assert.deepEqual(sources((await read(h)).pairs), ['while locked']);
  assert.ok(performance.now() - live < 750);
  db.exec('ROLLBACK');
  await append(h, 'later');
  assert.deepEqual(sources((await read(offline)).pairs), ['memory only']);
  assert.deepEqual(sources((await read(store.open())).pairs), ['original', 'while locked', 'later']);
});

test('failed checkpoints survive rollback of later work, and retry without duplicating old entries', async (t) => {
  const store = await storage(t);
  const a = store.open(),
    b = store.open(),
    db = store.db();
  await append(a, 'first');
  await assert.rejects(
    a.use('chat', (tx) => {
      db.exec('BEGIN EXCLUSIVE');
      tx.state.pairs.push(entry('checkpoint'));
      tx.checkpoint();
      tx.state.pairs.push(entry('discard'));
      throw Error('translation failed');
    }),
    /translation failed/
  );
  db.exec('ROLLBACK');
  assert.deepEqual(sources((await read(a)).pairs), ['first', 'checkpoint']);
  await append(b, 'peer');
  await append(a, 'retry');
  assert.deepEqual(sources((await read(b)).pairs), ['first', 'peer', 'checkpoint', 'retry']);
  await a.clear('chat');
  assert.deepEqual(await read(store.open()), { pairs: [], archive: [] });
});

test('malformed payloads are isolated by session and repaired by the next write', async (t) => {
  const store = await storage(t);
  const h = store.open();
  await append(h, 'old');
  await append(h, 'safe', 'other');
  const key = await h.use('chat', (tx) => tx.key);
  const damage = store.db().prepare('UPDATE history SET payload=? WHERE scope=?');
  const invalid = [
    null,
    { ...entry('bad'), role: 'system' },
    { ...entry('bad'), target: 2 },
    { ...entry('bad'), source: [] },
    { ...entry('bad'), hash: {} },
    { ...entry('bad'), sent: [['source']] },
    { ...entry('bad'), sent: [['source', 2]] },
  ];
  for (const payload of [
    '{',
    'null',
    '{}',
    '{"pairs":[],"archive":{}}',
    ...invalid.flatMap((p) =>
      ['pairs', 'archive'].map((field) => JSON.stringify({ pairs: [], archive: [], [field]: [p] }))
    ),
    '{"pairs":[],"archive":[],"completed":{}}',
    '{"pairs":[],"archive":[],"summary":true}',
  ]) {
    damage.run(payload, key);
    assert.deepEqual(await read(h), { pairs: [], archive: [] });
    await append(h, 'repaired');
    assert.deepEqual(sources((await read(h)).pairs), ['repaired']);
  }
  assert.deepEqual(sources((await read(h, 'other')).pairs), ['safe']);
});

test('each stale checkpoint adds only new pairs and replays, preserving peer metadata', async (t) => {
  const store = await storage(t);
  const a = store.open(),
    b = store.open();
  await append(a, 'original');
  const lease = Date.now() + 60000;
  await a.use('chat', async (tx) => {
    rememberReplay(tx.state, tx.state.pairs.splice(0));
    tx.state.pairs.push(entry('repeat'), entry('same', 'event'));
    rememberReplay(tx.state, [entry('late replay')]);
    await b.use('chat', (peer) => {
      peer.state.pairs.push(entry('repeat'), entry('same', 'event'));
      rememberReplay(peer.state, [entry('peer replay')]);
      peer.state.claimUntil = lease;
      peer.state.summary = 'peer summary';
      peer.dirty = true;
    });
    tx.checkpoint();
    await append(b, 'second peer');
    tx.state.pairs.push(entry('last'));
    tx.dirty = true;
  });
  const result = await read(b);
  assert.deepEqual(sources(result.pairs), ['original', 'repeat', 'same', 'repeat', 'second peer', 'last']);
  assert.deepEqual(sources(result.archive), ['peer replay', 'late replay']);
  assert.equal(result.summary, 'peer summary');
  assert.equal(result.claimUntil, lease);
});

test('repeated revision conflicts fall back to memory and retry on the next write', async (t) => {
  const store = await storage(t);
  const h = store.open();
  await append(h, 'original');
  const db = store.db();
  db.exec(`CREATE TRIGGER conflict BEFORE UPDATE OF payload ON history BEGIN
    UPDATE history SET revision = revision + 1 WHERE scope = OLD.scope;
    SELECT RAISE(IGNORE);
  END`);
  assert.equal(await append(h, 'held'), 'held');
  assert.deepEqual(sources((await read(h)).pairs), ['original', 'held']);
  assert.equal(db.prepare('SELECT revision FROM history').get().revision, 4);
  db.exec('DROP TRIGGER conflict');
  await append(h, 'after');
  assert.deepEqual(sources((await read(store.open())).pairs), ['original', 'held', 'after']);
});

test('v0.4.9 plain reverse records replay and keep their exact historical prefix', async (t) => {
  const { stateDir } = await storage(t);
  const settings = translatorSettings({ baseUrl: 'http://localhost:10000/v1', model: 'fake', context: { stateDir } }, '');
  const open = () => createHistory({ ...settings, provider: 'codex' });
  const old = {
    source: '检查 ⟦0011223344_0⟧ 和 ⟦0011223344_1⟧',
    target: 'Check ⟦0011223344_1⟧ then ⟦0011223344_0⟧',
    role: 'user',
    hash: 'keyed-v3:' + digest('in\0检查 `a` 和 `b`'),
    reverse: digest('out\0Check `b` then `a`'),
  };
  const seed = open();
  await seed.use(yes.sessionId, (tx) => {
    tx.state.pairs.push(old);
    tx.dirty = true;
  });
  seed.close();
  const { translate, calls } = fixture({ stateDir }, ({ basic }) => basic.replace('Check `b` then `a`', '检查 `a` 和 `b`'));
  const meta = { ...yes, replay: true };
  assert.equal(await translate('检查 `a` 和 `b`', 'in', meta), 'Check `a` 和 `b`');
  assert.equal(await translate('Check `b` then `a`', 'out', meta), '检查 `a` 和 `b`');
  assert.equal(calls.length, 1);
  await translate('检查 `new`', 'in', yes);
  await translate('Ready', 'out', yes);
  assert.deepEqual(calls[1].messages.slice(1, -1), userInput(old.source, old.target));
  extendsRequest(calls[1], 'Check `new`', calls[2]);
  translate.close();
  const stored = open();
  await stored.use(yes.sessionId, ({ state }) => {
    assert.deepEqual(state.pairs[0], old);
    assert.deepEqual(state.pairs[1], {
      source: '检查 `new`', target: 'Check `new`', role: 'user', event: null,
      hash: 'text-v5:' + digest('in\0检查 `new`'),
      reverse: 'text-v5:' + digest('out\0Check `new`'),
    });
  });
  stored.close();
});

test('keys in prompts and answers remain verbatim in prefixes, plaintext history and replay', async (t) => {
  const { stateDir, file } = await storage(t);
  const token = 'sk-fake-plaintext-history-test-only';
  const source = '检查 `' + token + '`';
  const reply = 'Ready Bearer ' + token;
  const a = fixture({ stateDir });
  assert.equal(await a.translate(source, 'in', yes), source.replace('检查', 'Check'));
  assert.equal(await a.translate(reply, 'out', yes), reply.replace('Ready', '就绪'));
  extendsRequest(a.calls[0], source.replace('检查', 'Check'), a.calls[1]);
  a.translate.close();
  assert.ok((await readFile(file)).includes(token));
  const b = fixture({ stateDir });
  assert.equal(await b.translate(reply, 'out', { ...yes, replay: true }), reply.replace('Ready', '就绪'));
  await b.translate('运行', 'in', yes);
  assert.equal(b.calls.length, 1);
  afterReply(a.calls[1], reply.replace('Ready', '就绪'), b.calls[0]);
  b.translate.close();
});

test('raw answers extend the prefix across formatting, batch mismatch and changed literals after restart', async (t) => {
  const { stateDir } = await storage(t);
  const cases = [
    ['in', '检查 /tmp/old.js 和 125 项', 'Check 205 items.'],
    ['in', '检查', 'Check /tmp/new.js'],
    ['out', 'See [here](https://old.example).\nSee 123.', '查看 [这里](https://new.example)。'],
    ['out', 'First\n\nSecond', '  合为一段。  ', '合为一段。'],
    ['out', '1. First `a`\n\nLast', '４． 第一项\r\n \r\n最后一项', '1. 第一项\r\n\n最后一项'],
  ];
  const a = fixture({ stateDir }, () => cases[a.calls.length - 1][2]);
  for (const [i, [dir, source, raw, display = raw]] of cases.entries()) {
    assert.equal(await a.translate(source, dir, { ...yes, eventId: 'case' + i }), display);
    assert.equal(a.calls.length, i + 1);
    if (i) extendsRequest(a.calls[i - 1], cases[i - 1][2], a.calls[i]);
  }
  a.translate.close();
  const b = fixture({ stateDir });
  for (const [i, [dir, source, raw, display = raw]] of cases.entries()) {
    const meta = { ...yes, replay: true, eventId: 'case' + i };
    assert.equal(await b.translate(source, dir, meta), display);
    if (dir === 'in') assert.equal(await b.translate(display, 'out', meta), source);
  }
  assert.equal(b.calls.length, 0);
  await b.translate('运行', 'in', yes);
  assert.deepEqual(b.calls[0].messages.slice(1, -1), cases.flatMap(([dir, source, raw]) =>
    dir === 'in' ? userInput(source, raw) : agentReply(raw, source)
  ));
  b.translate.close();
});

test('v0.6.0 entries replay with their code blocks and never show a placeholder', async (t) => {
  const { stateDir } = await storage(t);
  const settings = translatorSettings({ baseUrl: 'http://localhost:10000/v1', model: 'fake', context: { stateDir } }, '');
  const old = createHistory({ ...settings, provider: 'codex' });
  const text = 'Check /tmp/old.js\n```js\nprivate()\n```\nContinue';
  const display = text.replace('Check', '检查').replace('Continue', '继续');
  const sent = ['Check /tmp/old.js\n\nContinue', '检查 /tmp/old.js\n\n继续'];
  await old.use(yes.sessionId, (tx) => {
    tx.state.archive.push({
      role: 'assistant', hash: 'display-v1:' + digest('out\0' + text), event: null,
      source: '', target: '["⟦1234567890_1⟧"]',
    });
    tx.state.pairs.push({
      role: 'assistant', hash: 'plain-v4:' + digest('out\0' + text), event: null, reverse: null,
      source: 'Check /tmp/old.js\n⟦1234567890_1⟧\nContinue',
      target: '检查 /tmp/old.js\n⟦1234567890_1⟧\n继续', sent: [sent],
    });
    tx.dirty = true;
  });
  old.close();
  const a = fixture({ stateDir }, ({ last }) => last === text ? display : '新版译文。');
  assert.equal(await a.translate(text, 'out', { ...yes, replay: true }), display);
  assert.equal(await a.translate('See /tmp/new.js', 'out', yes), '新版译文。');
  assert.equal(a.calls.length, 1);
  assert.deepEqual(a.calls[0].messages.slice(1, -1), outbound(...sent, 'Simplified Chinese'));
  a.translate.close();
});


test('streamed batches and subsequent requests share the same raw answers', async () => {
  const answer = '  合并的第一段。\n\n';
  const a = fixture({}, ({ last }) => last.endsWith('25') ? '第二段。' : answer);
  const source = 'Check /tmp/file.js '.repeat(260) + '\n\n' + 'Next '.repeat(40) + '25';
  assert.equal(await a.translate(source, 'out', { ...yes, signal: new AbortController().signal }), '合并的第一段。 \n\n第二段。');
  await a.translate('Final answer', 'out', yes);
  assert.equal(a.calls.length, 3);
  extendsRequest(a.calls[0], answer, a.calls[1]);
  extendsRequest(a.calls[1], '第二段。', a.calls[2]);
  a.translate.close();
});

test('long input runs four requests at most, then commits raw exchanges in source order', async (t) => {
  const parts = Array.from({ length: 7 }, (_, i) => '检查' + i + '甲'.repeat(4997));
  const gates = parts.map(() => Promise.withResolvers());
  let busy = 0, peak = 0;
  const a = fixture({ maxChars: 90000 }, async ({ last, basic }) => {
    const i = parts.indexOf(requestText(last));
    if (i < 0) return basic;
    peak = Math.max(peak, ++busy);
    await gates[i].promise;
    busy--;
    return ' ' + i + '\n';
  });
  t.after(a.translate.close);
  await a.translate('Ready', 'out', yes);
  const pending = a.translate(parts.join(''), 'in', yes);
  await new Promise(setImmediate);
  assert.equal(peak, 4);
  for (const i of [3, 4, 5, 6, 2, 1, 0]) {
    gates[i].resolve();
    await new Promise(setImmediate);
  }
  assert.equal(await pending, parts.map((_, i) => ' ' + i + '\n').join(''));
  assert.equal(peak, 4);
  for (const call of a.calls.slice(1)) {
    assert.equal(call.stream, false);
    afterReply(a.calls[0], '就绪', call);
  }
  await a.translate('Next', 'out', yes);
  assert.deepEqual(a.calls.at(-1).messages.slice(1, -1), [
    ...outbound('Ready', '就绪', 'Simplified Chinese'),
    ...parts.flatMap((part, i) => outbound(part, ' ' + i + '\n')),
  ]);
});
