import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
    const basic = last
      .slice(last.indexOf('\n') + 1)
      .replaceAll('术语指的是', 'means')
      .replaceAll('检查', 'Check')
      .replaceAll('运行', 'Run')
      .replaceAll('Ready', '就绪');
    const content = await (handler?.({ body, last, basic }) ?? basic);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { translate, calls };
}

const yes = { sessionId: 'thread-A' };
const other = { sessionId: 'thread-B' };
test('stable prefix across directions and repeated ambiguous prompts; no raw literals', async () => {
  const { translate, calls } = fixture();
  const text = '检查 `hidden-fn`';
  await translate(text, 'in', yes);
  await translate('Ready', 'out', yes);
  await translate(text, 'in', yes);
  assert.deepEqual(
    calls.map((x) => x.messages.length),
    [2, 3, 4]
  );
  for (let i = 0; i < 2; i++) {
    const prev = calls[i].messages;
    assert.deepEqual(calls[i + 1].messages.slice(0, prev.length - 1), prev.slice(0, -1));
    assert.equal(calls[i + 1].messages.at(-2).content, prev.at(-1).content.split('\n').slice(1).join('\n'));
  }
  assert.doesNotMatch(JSON.stringify(calls), /hidden-fn|thread-A|就绪|Check /);
  assert.match(calls[2].messages[1].content, /检查/);
  assert.match(calls[2].messages[2].content, /Ready/);
});
test('simultaneous sessions have isolated histories and repeat in order', async () => {
  const { translate, calls } = fixture();
  await Promise.all([
    translate('检查', 'in', yes),
    translate('运行', 'in', other),
    translate('Ready', 'out', yes),
  ]);
  await translate('Ready', 'out', other);
  const out = calls.filter((c) => c.messages.length === 3);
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
      throw Error('offline');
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
  assert.equal(calls[2].messages.length, 3);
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
    assert.ok(c.messages.length < 10);
    const prev = calls[calls.indexOf(c) - 1].messages;
    assert.deepEqual(c.messages.slice(-4, -2), prev.slice(-3, -1));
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
test('opt-in private history survives a restart without storing original code or identifiers', async (t) => {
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
  assert.equal(b.calls[0].messages.length, 4);
  b.translate.close();
  const c = fixture({ stateDir }, undefined, 'claude');
  await c.translate('运行', 'in', yes);
  assert.equal(c.calls[0].messages.length, 2);
  c.translate.close();
  for (const file of await readdir(stateDir)) {
    const p = join(stateDir, file);
    assert.equal((await stat(p)).mode & 0o077, 0);
    assert.doesNotMatch((await readFile(p)).toString(), /privateFunction|thread-A/);
  }
});

test('an invalid translation is retried without history, never transmitted as source', async () => {
  let tries = 0;
  const a = fixture({}, ({ basic }) => (++tries === 2 ? '中文未翻译' : basic));
  await a.translate('检查', 'in', yes);
  assert.equal(await a.translate('运行', 'in', yes), 'Run');
  assert.equal(a.calls[1].messages.length, 3);
  assert.equal(a.calls[2].messages.length, 2);
  assert.doesNotMatch(JSON.stringify(a.calls[2]), /检查/);
  await a.translate('Ready', 'out', yes);
  assert.equal(a.calls[3].messages.length, 4);
  assert.doesNotMatch(JSON.stringify(a.calls[3]), /中文未翻译/);
  const b = fixture({}, () => '错误');
  await assert.rejects(b.translate('检查', 'in', yes));
  assert.equal(b.calls.length, 2);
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
    const [setting, file] = last.match(/⟦[^⟧]+⟧/g);
    return `我从 ${file} 中删除了 ${setting}。`;
  });
  assert.equal(await a.translate(text, 'out', meta), expected);
  assert.equal(await a.translate(text, 'out', meta), expected);
  assert.equal(a.calls.length, 1);
  for (let i = 0; i < 15; i++) await a.translate('检查 ' + 'x'.repeat(100), 'in', yes);
  assert.doesNotMatch(JSON.stringify(a.calls), /privateSetting|privateFile/);
  a.translate.close();
  const b = fixture(context);
  assert.equal(await b.translate(text, 'out', { ...meta, replay: true }), expected);
  assert.equal(b.calls.length, 0);
  b.translate.close();
  for (const file of await readdir(stateDir))
    assert.doesNotMatch((await readFile(join(stateDir, file))).toString(), /privateSetting|privateFile/);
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
  await assert.rejects(a, /concurrently/);
  await fast.translate('Ready', 'out', yes);
  assert.doesNotMatch(JSON.stringify(fast.calls[1]), /检查/);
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
test('rejects invalid history options', () => {
  for (const value of [{ maxChars: 16 }, { maxChars: Infinity }, { stateDir: 'relative' }, 'on', []]) {
    assert.throws(() => fixture(value));
  }
});

test('already-target text joins context, but inline media, code and secrets cannot enter it', async () => {
  const a = fixture();
  await a.translate('Already English', 'in', yes);
  await a.translate('已完成', 'out', yes);
  await assert.rejects(a.translate('检查 data:image/png;base64,dummy-data', 'in', yes));
  const synthetic = 'Bearer ' + 'x'.repeat(28);
  assert.equal(await a.translate('检查 ' + synthetic, 'in', yes), 'Check ' + synthetic);
  await a.translate('检查', 'in', yes);
  assert.equal(a.calls.length, 2);
  assert.doesNotMatch(JSON.stringify(a.calls), /Bearer|xxxxxxxx/);
  assert.deepEqual(a.calls[0].messages.slice(1, -1), [
    { role: 'user', content: 'Already English' },
    { role: 'assistant', content: '已完成' },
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

test('display rate pairs replay by key after reopening without exposing rates or product names', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'translate-rate-pairs-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const text = 'The factor is 0.05x for Ruby 2.4.';
  const meta = { ...yes, eventId: 'rate' };
  const test = fixture({ stateDir }, ({ last }) => {
    const [factor, product] = last.match(/⟦[^⟧]+⟧/g);
    return `${product} 的倍率是 ${factor}。`;
  });
  const expected = 'Ruby 2.4 的倍率是 0.05x。';
  assert.equal(await test.translate(text, 'out', meta), expected);
  test.translate.close();
  const next = fixture({ stateDir });
  assert.equal(await next.translate(text, 'out', { ...meta, replay: true }), expected);
  assert.equal(next.calls.length, 0);
  next.translate.close();
  assert.doesNotMatch(JSON.stringify(test.calls), /Ruby|0\.05x|2\.4/);
  for (const file of await readdir(stateDir))
    assert.doesNotMatch((await readFile(join(stateDir, file))).toString(), /Ruby|0\.05x|2\.4/);
});
