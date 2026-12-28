import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises';
import { createAdapter } from '../src/launch.mjs';
import { JsonLines } from '../src/framing.mjs';
import { nextPiece } from '../src/stream.mjs';

const text = (text) => ({ type: 'text', text });
const item = (text) => ({ type: 'agentMessage', id: 'i', text });
const event = (type, fields) => ({ type: 'stream_event', session_id: 's', event: { type, ...fields } });
const claude = (value) => ({ type: 'assistant', session_id: 's', uuid: 'u', message: { id: 'm', content: [text(value)] } });
const params = { threadId: 's', turnId: 't', itemId: 'i' };
const acp = (sessionUpdate, content) => ({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate, messageId: 'm', content } } });
const providers = {
  claude: {
    start: [event('message_start', { message: { id: 'm' } }), event('content_block_start', { index: 0, content_block: text('') })],
    delta: (text) => event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
    end: (value) => [claude(value), event('content_block_stop', { index: 0 }), { type: 'result', session_id: 's', result: value }],
    read: (m) => m.event?.delta?.text,
    interrupt: { type: 'control_request', request: { subtype: 'interrupt' } },
    ask: (content) => ({ type: 'user', session_id: 's', message: { role: 'user', content } }),
  },
  codex: {
    start: [],
    delta: (delta) => ({ method: 'item/agentMessage/delta', params: { ...params, delta } }),
    end: (value) => [{ method: 'item/completed', params: { ...params, item: item(value) } }],
    read: (m) => m.params?.delta,
    interrupt: { method: 'turn/interrupt', params },
    ask: (value) => ({ id: 1, method: 'turn/start', params: { threadId: 's', input: [text(value)] } }),
  },
  antigravity: {
    start: [],
    delta: (value) => acp('agent_message_chunk', text(value)),
    end: (value) => [acp('agent_message', [text(value)]), { id: 1, result: { stopReason: 'end_turn' } }],
    read: (m) => m.params?.update?.content?.text,
    interrupt: { method: 'session/cancel', params: { sessionId: 's' } },
    ask: (value) => ({ id: 1, method: 'session/prompt', params: { sessionId: 's', prompt: [text(value)] } }),
  },
};
const render = (s) => s.replaceAll('继续', 'Continue').replaceAll('First.', '第一段。').replaceAll('Second.', '第二段。').replaceAll('Last.', '最后一段。')
  .replaceAll('Ready.', '已经准备好了，接下来可以继续执行。');
function fixture(t, provider, hook, stateDir) {
  const f = providers[provider];
  const frames = [], calls = [];
  const a = createAdapter(provider, {
    modelLanguage: 'en', timeoutMs: 2000, model: 'mock', context: { maxChars: 24000, stateDir },
  }, async (_, opts) => {
    const { messages } = JSON.parse(opts.body);
    const source = messages.at(-1).content.split('\n').slice(1).join('\n');
    const content = render(source);
    calls.push({ messages, source, content });
    if (source === 'Fail.') return new Response(null, { status: 401 });
    await hook?.(source, opts.signal);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const lines = new JsonLines(a.rewriteOutput, undefined, undefined, {
    output: true, flush: a.flushOutput, cancel: a.cancelOutput,
  });
  lines.on('data', (line) => frames.push(JSON.parse(line)));
  let closed = false;
  const close = () => { if (!closed) { closed = true; lines.destroy(); a.close(); } };
  t.after(close);
  const put = (m) => lines.write(JSON.stringify(m) + '\n');
  const send = (s) => put(f.delta(s));
  const end = async (source) => {
    if (source) for (const m of f.end(source)) put(m);
    lines.end();
    await once(lines, 'end');
  };
  const ask = async () => {
    await a.rewriteInput(f.ask('继续'));
    if (provider === 'codex') await a.rewriteOutput({ id: 1, result: { turn: { id: 't' } } });
  };
  return { a, ask, close, frames, calls, put, lines, send, end, start: () => f.start.forEach(put),
    shown: () => frames.map(f.read).join('') };
}

test('adaptive cuts protect Markdown, wrapped and nested lists, and tables', () => {
  const ready = (buffer) => buffer.slice(0, nextPiece({ buffer })?.end ?? 0);
  const list = '1. Details\n   wrapped\n   - nested\n';
  assert.equal(ready(list), '');
  assert.equal(ready(list + '2. Next'), list);
  assert.equal(ready('> First\n> Next'), '> First\n');
  assert.equal(ready('# Title\nNext'), '# Title\n');
  assert.equal(ready('Yes.\n\n'), '');
  const table = '| Field | Value |\n| --- | --- |\n' + '| Entry | Data. More. |\n'.repeat(20);
  assert.equal(ready(table), '');
  assert.equal(ready(table + '\nNext'), table + '\n');
  for (const token of ['`', '**', '$', '[', '\\(', '~~']) {
    const before = 'Text '.repeat(33) + 'Finished. ';
    assert.equal(ready(before + token + 'Inside. Open'), before);
  }
});

for (const [name, f] of Object.entries(providers)) {
  test(name + ' absorbs deltas while translating, flushes at barriers and extends the exact prefix', async (t) => {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const x = fixture(t, name, async (source) => {
      if (source === 'First.') { entered.resolve(); await gate.promise; }
    });
    await x.ask();
    x.start();
    x.send('First.\n\n');
    await entered.promise;
    for (const c of 'Second.\n\nLast.') x.send(c);
    await tick();
    assert.equal(x.lines.queue.length, 0);
    assert.equal(x.calls.length, 2);
    const source = 'First.\n\nSecond.\n\nLast.';
    const done = x.end(source);
    await tick();
    gate.resolve();
    await done;
    assert.equal(x.shown(), render(source));
    assert.deepEqual(x.calls.map((c) => c.source), ['继续', 'First.', 'Second.\n\nLast.']);
    await x.ask();
    for (let i = 1; i < x.calls.length; i++) {
      const prev = x.calls[i - 1];
      assert.deepEqual(x.calls[i].messages.slice(0, -1), [...prev.messages, { role: 'assistant', content: prev.content }]);
    }
  });
  test(name + ' does not append failures or repeat the finished reply', async (t) => {
    const x = fixture(t, name);
    x.start();
    x.send('Fail.\n\n');
    await tick();
    x.send('Last.');
    await x.end('Fail.\n\nLast.');
    assert.equal(x.shown(), 'Fail.\n\n最后一段。');
    assert.equal(x.calls[1].messages.length, 2);
    assert.equal(x.calls.length, 2);
  });
  for (const pacing of [true, false]) test(name + ' interrupt during ' + (pacing ? 'pacing' : 'translation'), async (t) => {
    const started = Promise.withResolvers();
    const x = fixture(t, name, async (_, signal) => {
      started.resolve(signal);
      if (!pacing) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error())));
    });
    x.start();
    x.send('Ready.\n\n');
    const signal = await started.promise;
    await tick();
    const before = x.shown();
    assert.equal(!!before, pacing);
    assert.notEqual(before, render('Ready.\n\n'));
    await x.a.rewriteInput(f.interrupt);
    await x.end();
    assert.equal(signal.aborted, true);
    assert.equal(x.shown(), before);
    assert.doesNotMatch(before, /Ready/);
  });
  test(name + ' streams a translated fence atomically and replays the whole response after restart', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'stream-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const x = fixture(t, name, null, dir);
    const code = '1. ~~~js\nconst hiddenValue = "sk-fake-stream-example-only";\n\n';
    const tail = '   ~~~~\n\nLast.';
    x.start();
    x.send('First.\n\n');
    await tick();
    x.send(code);
    await tick();
    assert.equal(x.shown(), '第一段。\n\n');
    x.send(tail);
    const source = 'First.\n\n' + code + tail;
    await x.end(source);
    assert.equal(x.shown(), render(source));
    assert.deepEqual(x.calls.map((c) => c.source), ['First.', code + '   ~~~~', 'Last.']);
    assert.ok(x.frames.some((msg) => f.read(msg)?.includes(code + '   ~~~~')));
    x.close();
    assert.match((await readFile(join(dir, 'translation-history.sqlite'))).toString(), /sk-fake-stream-example-only/);
    const y = fixture(t, name, null, dir);
    if (name === 'claude') {
      const out = await y.a.rewriteOutput(claude(source));
      assert.equal(out.message.content[0].text, render(source));
    } else if (name === 'codex') {
      await y.a.rewriteInput({ id: 9, method: 'thread/resume', params: { threadId: 's' } });
      const out = await y.a.rewriteOutput({ id: 9, result: { thread: { id: 's', turns: [{ items: [item(source)] }] } } });
      assert.equal(out.result.thread.turns[0].items[0].text, render(source));
    } else {
      await y.a.rewriteInput({ id: 9, method: 'session/load', params: { sessionId: 's' } });
      const out = await y.a.rewriteOutput(acp('agent_message', [text(source)]));
      assert.equal(out.params.update.content[0].text, render(source));
    }
    assert.equal(y.calls.length, 0);
  });
}

test('a slow reader gets thousands of deltas through EOF, including an open fence over 64000 characters', async (t) => {
  const x = fixture(t, 'antigravity');
  x.lines.pause();
  x.send('```js\n');
  for (let i = 0; i < 5000; i++) x.send('a'.repeat(16) + '\n');
  x.send('```\nLast.');
  const done = x.end();
  await wait(60);
  // Backpressure permits one complete frame beyond the high-water mark.
  const frame = acp('agent_message_chunk', text('```js\n' + ('a'.repeat(16) + '\n').repeat(5000) + '```\n最后一段。'));
  assert.ok(x.lines.readableLength <= x.lines.readableHighWaterMark + Buffer.byteLength(JSON.stringify(frame)) + 1);
  x.lines.resume();
  await done;
  assert.equal(x.shown(), '```js\n' + ('a'.repeat(16) + '\n').repeat(5000) + '```\n最后一段。');
  const source = '```js\n' + ('a'.repeat(16) + '\n').repeat(5000) + '```\nLast.';
  assert.equal(x.calls.slice(0, -1).map((c) => c.source).join('') + '\n' + x.calls.at(-1).source, source);
  assert.equal(x.frames.filter((m) => providers.antigravity.read(m)?.includes('```')).length, 1);
});

test('Claude keeps a bare opening fence on a start frame across a tool barrier', async (t) => {
  const x = fixture(t, 'claude');
  const code = '```\nfirst line\n\nsecond line\n````\n';
  x.put(providers.claude.start[0]);
  x.put(event('content_block_start', { index: 0, content_block: text('```\n') }));
  x.send('first line\n\n');
  await tick();
  assert.equal(x.shown(), '');
  x.put({ type: 'system', subtype: 'status' });
  x.send('second line\n````\nLast.');
  await x.end(code + 'Last.');
  assert.equal(x.shown(), code + '最后一段。');
  assert.deepEqual(x.calls.map((c) => c.source), [code.trimEnd(), 'Last.']);
});

test('prose before a fence is shown while the code is still arriving', async (t) => {
  const x = fixture(t, 'codex');
  x.start();
  x.send('First.\n```js\nconst a = 1;\n');
  await tick();
  assert.equal(x.shown(), '第一段。\n');
  x.send('```\nLast.');
  await x.end('First.\n```js\nconst a = 1;\n```\nLast.');
  assert.equal(x.shown(), '第一段。\n```js\nconst a = 1;\n```\n最后一段。');
});

test('an oversized stream keeps its shown prefix and renders the full snapshot once', async (t) => {
  for (const name of ['claude', 'codex']) {
    const x = fixture(t, name);
    x.start();
    x.send('First.\n\n');
    await tick();
    const tail = '甲'.repeat(65000);
    x.send(tail);
    await x.end('First.\n\n' + tail);
    const final = x.frames.find((m) => m.type === 'assistant' || m.method === 'item/completed');
    assert.equal(final.message?.content[0].text ?? final.params.item.text, '第一段。\n\n' + tail);
    assert.equal(x.calls.length, 1);
  }
});

test('a streamed request exceeding one translation batch extends its prefix in order', async (t) => {
  const x = fixture(t, 'codex');
  const source = 'First.\n\n'.repeat(700);
  x.send(source);
  await x.end(source);
  assert.equal(x.calls.length, 2);
  assert.deepEqual(x.calls[1].messages.slice(0, -1), [...x.calls[0].messages, { role: 'assistant', content: x.calls[0].content }]);
  assert.equal(x.shown(), render(source));
});

for (const [name, f] of Object.entries(providers)) {
  test(name + ' keeps the last good prefix through a failure and an interrupted translation', async (t) => {
    const entered = Promise.withResolvers();
    const x = fixture(t, name, async (source, signal) => {
      if (source !== 'Second.') return;
      entered.resolve();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error())));
    });
    x.start();
    x.send('First.\n\n');
    await tick();
    x.send('Fail.\n\n');
    await tick();
    x.send('Second.\n\n');
    await entered.promise;
    await x.a.rewriteInput(f.interrupt);
    await x.end();
    await x.ask();
    assert.deepEqual(x.calls.map((c) => c.source), ['First.', 'Fail.', 'Second.', '继续']);
    for (const call of x.calls.slice(1))
      assert.deepEqual(call.messages.slice(0, -1), [...x.calls[0].messages, { role: 'assistant', content: '第一段。' }]);
  });
}

test('pacing preserves inline spans and drains verified text before a non-text barrier', async (t) => {
  const x = fixture(t, 'codex', () => wait(320));
  const literals = ['`file.js`', '[API](https://example.org/a)', '**CLI**'];
  const source = 'Ready. ' + literals.join(' ') + '\n\n';
  x.send(source);
  await once(x.lines, 'data');
  const first = x.shown();
  assert.ok(first && first !== render(source));
  const barrier = { method: 'tool/start', params: {} };
  const start = performance.now();
  x.put(barrier);
  await x.end();
  assert.ok(performance.now() - start < 250);
  assert.deepEqual(x.frames.at(-1), barrier);
  for (const span of literals) assert.ok(x.frames.some((m) => m.params.delta?.includes(span)));
  assert.equal(x.shown(), render(source));
});

for (const provider of ['codex', 'antigravity'])
  test(provider + ' delivers a stop after the prompt that is still being translated', async (t) => {
    const f = providers[provider];
    const started = Promise.withResolvers(), answer = Promise.withResolvers();
    const a = createAdapter(provider, { modelLanguage: 'en', timeoutMs: 2000, model: 'mock' }, async () => {
      started.resolve();
      await answer.promise;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Continue' } }] });
    });
    t.after(() => a.close());
    const sent = [];
    const lines = new JsonLines(a.rewriteInput, undefined, undefined, { urgent: a.urgentInput });
    lines.on('data', (chunk) => sent.push(JSON.parse(chunk)));
    lines.write(JSON.stringify(f.ask('继续')) + '\n');
    await started.promise;
    lines.write(JSON.stringify(f.interrupt) + '\n');
    answer.resolve();
    lines.end();
    await once(lines, 'end');
    assert.deepEqual(sent, [f.ask('Continue'), f.interrupt]);
  });
