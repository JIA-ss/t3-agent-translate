import { agentReply, outbound, requestText } from './requests.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises';
import { createAdapter } from '../src/launch.mjs';
import { JsonLines } from '../src/framing.mjs';
import { protect } from '../src/protect.mjs';
import { usageReport } from '../src/usage.mjs';
import { nextPiece } from '../src/stream.mjs';
import { makeTranslator } from '../src/translate.mjs';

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
function fixture(t, provider, hook, stateDir, settings) {
  const f = providers[provider];
  const frames = [], calls = [];
  const a = createAdapter(provider, {
    modelLanguage: 'en', timeoutMs: 2000, model: 'mock', context: { maxChars: 24000, stateDir }, ...settings,
  }, async (_, opts) => {
    const { messages, stream, stream_options } = JSON.parse(opts.body);
    const source = requestText(messages.at(-1).content);
    const content = render(source);
    calls.push({ messages, source, content, stream, stream_options });
    if (source === 'Fail.') return new Response(null, { status: 401 });
    const response = await hook?.(source, opts.signal);
    if (response instanceof Response) return response;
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
    const [input, first, last, next] = x.calls;
    assert.deepEqual(first.messages.slice(1, -1), outbound('继续', 'Continue'));
    assert.deepEqual(last.messages.slice(0, -1), [...first.messages, { role: 'assistant', content: first.content }]);
    assert.deepEqual(next.messages.slice(0, -1), [
      ...input.messages, { role: 'assistant', content: 'Continue' },
      ...agentReply(first.content, first.source), ...agentReply(last.content, last.source),
    ]);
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
  test(name + ' paces a translated fence by line and replays the whole response after restart', async (t) => {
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
    const deltas = x.frames.map(f.read).filter(Boolean);
    assert.ok(deltas.some((d) => d.includes('1. ~~~js\n')));
    assert.ok(deltas.some((d) => d.includes('const hiddenValue = "sk-fake-stream-example-only";\n')));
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
  assert.equal(x.frames.filter((m) => providers.antigravity.read(m)?.includes('```')).length, 2);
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
    for (const call of x.calls.slice(1, -1))
      assert.deepEqual(call.messages.slice(0, -1), [...x.calls[0].messages, { role: 'assistant', content: '第一段。' }]);
    assert.deepEqual(x.calls.at(-1).messages.slice(1, -1), agentReply('第一段。', 'First.'));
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

const data = (body) => 'data: ' + JSON.stringify(body) + '\r\n\r\n';
const token = (content) => data({ choices: [{ delta: { content }, finish_reason: null }] });
const stop = data({ choices: [{ delta: {}, finish_reason: 'stop' }] });
const done = 'data: [DONE]\r\n\r\n';
function sse(start) {
  return new Response(new ReadableStream({ start }), { headers: { 'content-type': 'text/event-stream' } });
}
function snapshot(x) {
  const m = x.frames.find((m) => m.type === 'assistant' || m.method === 'item/completed' ||
    m.params?.update?.sessionUpdate === 'agent_message');
  return m.message?.content[0].text ?? m.params.item?.text ?? m.params.update.content[0].text;
}

for (const [name, f] of Object.entries(providers)) {
  for (const code of [false, true]) test(name + ' shows live ' + (code ? 'code lines' : 'short prose') + ' before stop', async (t) => {
    const source = code ? '1. ~~~js\r\nconst answer = 2;\r\n   ~~~' : '  Ready.';
    const first = code ? '1. ~~~js\r\nconst 结果 = 2;\r\n' : '已经准备';
    const tail = code ? '   ~~~' : '好了。';
    const gate = Promise.withResolvers();
    const x = fixture(t, name, (s) => s === '继续' ? undefined : sse(async (c) => {
      for (const b of Buffer.from(': keepalive\r\n\r\n' + token(first + tail[0]))) c.enqueue(Uint8Array.of(b));
      await gate.promise;
      c.enqueue(Buffer.from(token(tail.slice(1)) + stop + done));
      c.close();
    }));
    x.start();
    x.send(source);
    const ended = x.end(source);
    await tick();
    assert.equal(x.shown(), (code ? '' : '  ') + first + (code ? '' : tail[0]));
    assert.equal(x.calls[0].stream, true);
    assert.deepEqual(x.calls[0].stream_options, { include_usage: true });
    gate.resolve();
    await ended;
    assert.equal(x.shown(), (code ? '' : '  ') + first + tail);
    assert.equal(snapshot(x), x.shown());
    await x.ask();
    assert.deepEqual(x.calls[1].messages.slice(1, -1), agentReply(first + tail, x.calls[0].source));
    assert.equal(x.calls[1].stream, false);
  });

  test(name + ' interrupt stops a live translation and drops the incomplete exchange', async (t) => {
    let signal, controller;
    const x = fixture(t, name, (s, abort) => {
      if (s === '继续') return;
      signal = abort;
      return sse((c) => {
        controller = c;
        c.enqueue(Buffer.from(token('正在检查')));
      });
    });
    x.start();
    x.send('Ready.\n\n');
    await tick();
    assert.equal(x.shown(), '正在检查');
    await x.a.rewriteInput(f.interrupt);
    assert.ok(signal.aborted);
    controller.enqueue(Buffer.from(token('后续文字。') + stop + done));
    controller.close();
    await x.end();
    await x.ask();
    assert.equal(x.shown(), '正在检查');
    assert.equal(x.calls[1].messages.length, 2);
  });

  test(name + ' on disconnect keeps shown text and appends the whole original piece once', async (t) => {
    // No source offset can be inferred from the shown translation. Never
    // restart it, save the fragment, or guess where the original resumes.
    const x = fixture(t, name, (s) => s === '继续' ? undefined : new Response(token('部分译文') + 'data: {'));
    x.start();
    x.send('Ready.');
    await x.end('Ready.');
    assert.equal(x.shown(), '部分译文\n\nReady.');
    assert.equal(snapshot(x), x.shown());
    assert.equal(x.calls.length, 1);
    await x.ask();
    assert.equal(x.calls[1].messages.length, 2);
  });
}

test('the framing of a long stream does not count towards the size limit', async () => {
  const word = '译文'.repeat(2);
  const event = 'data: ' + JSON.stringify({ id: 'x'.repeat(260), choices: [{ delta: { content: word } }] }) + '\n\n';
  const stream = (count) => new Response(ReadableStream.from((function* () {
    for (let i = 0; i < count; i += 100) yield Buffer.from(event.repeat(100));
    yield Buffer.from(stop + done);
  })()));
  assert.ok(event.length * 2000 > 512 * 1024);
  const settings = { url: 'http://127.0.0.1/v1/chat/completions', model: 'mock', modelLanguage: 'en', timeoutMs: 5000 };
  const translate = makeTranslator(settings, async () => stream(2000));
  assert.equal(await translate('A long report.', 'out'), word.repeat(2000));
  const endless = makeTranslator(settings, async () => stream(140000));
  await assert.rejects(endless('A long report.', 'out'));
});

test('SSE usage, missing usage, retry before display, oversized and incomplete streams', async (t) => {
  const usageDir = await mkdtemp(join(tmpdir(), 'stream-usage-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  const usage = { prompt_tokens: 20, completion_tokens: 3, prompt_cache_hit_tokens: 15 };
  const replies = [
    token('**未显示') + 'data: {',
    token('重试成功') + stop + data({ choices: [], usage }) + done,
    token('没有用量') + stop + done,
    token('已显示') + data({ choices: [{ finish_reason: 'length' }] }) + done,
    sse((c) => {
      c.enqueue(Buffer.from(token('太大')));
      c.enqueue(Buffer.alloc(512 * 1024, 32));
      c.close();
    }),
  ];
  const x = fixture(t, 'codex', () => {
    const reply = replies.shift();
    return reply instanceof Response ? reply : new Response(reply);
  }, undefined, { usageDir });
  for (const source of ['First.', 'Second.', 'Third.', 'Last.']) {
    x.send(source + '\n\n');
    x.put({ method: 'tool/start', params: {} });
  }
  await x.end();
  assert.equal(x.shown(), '重试成功\n\n没有用量\n\n已显示\n\nThird.\n\n太大\n\nLast.\n\n');
  const { totals } = usageReport(usageDir);
  assert.equal(totals.requests, 5);
  assert.equal(totals.failures, 3);
  assert.equal(totals.reported.usage, 1);
  assert.deepEqual(totals.tokens, { prompt: 20, completion: 3, cacheHit: 15, cacheMiss: 5, unsplitPrompt: 0 });
});

test('final JSON fallback is paced even for short prose, with a bounded tail', async (t) => {
  let arrived;
  const x = fixture(t, 'codex', async () => { await wait(450); arrived = performance.now(); });
  x.send('Ready.');
  await x.end('Ready.');
  const tail = performance.now() - arrived;
  assert.ok(tail >= 40 && tail < 420, String(tail));
  assert.ok(x.frames.filter(providers.codex.read).length > 1);
  assert.equal(snapshot(x), render('Ready.'));
});

const markdown = [
  ['| Name | Value |\r\n| --- | --- |\r\n| A | B |', '｜名称｜值｜\r\n｜—｜—｜\r\n｜甲｜乙｜'],
  ['1. Parent\r\n   - Child\r\n     wrapped', '１、父级\r\n• 子项\r\n续行'],
  ['Check **Note:** text', '检查**注意：**正文。'],
  ['See [link](https://a.test)', '查看［链接］（https://a.test）'],
  ['- ```js\r\nconst a = 1;\r\n  ```', '- ```js\r\nconst a = "中😀";\r\n  ```'],
  ['> ~~~sh\n> echo hello\n> ~~~', '> ~~~sh\n> echo 你好\n> ~~~'],
  ['Ordinary text', '没有标记的开头。还有 $5，按 6.7/$计算。'],
  ['Hard break  \nnext', '换行\n继续'],
];
function split(value, seed, max) {
  const parts = [];
  for (let i = 0; i < value.length;) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const end = i + 1 + seed % max;
    parts.push(value.slice(i, end));
    i = end;
  }
  return parts;
}
for (const [name, f] of Object.entries(providers)) {
  test(name + ' random Markdown, translation and wire splits preserve every repaired prefix', async (t) => {
    await Promise.all(markdown.map(async ([source, raw], i) => {
      const guard = protect(source);
      const expected = guard.restore(guard.tidy(guard.masked.trim(), guard.hide(guard.masked, raw)), { display: 'chat' });
      // Exercise every boundary even when real-time pacing coalesces deltas.
      for (let j = 1; j <= raw.length; j++)
        assert.ok(expected.startsWith(guard.stablePrefix(raw.slice(0, j))), source + ' at ' + j);
      for (const seed of [3, 71, 131]) {
        const wire = split(raw, seed + i, 7).map(token).join('') + stop + done;
        const x = fixture(t, name, () => sse((c) => {
          for (const bytes of split(Buffer.from(wire), seed, 17)) c.enqueue(bytes);
          c.close();
        }));
        x.start();
        for (const delta of split(source, seed, 5)) x.send(delta);
        await x.end(source);
        let visible = '';
        for (const frame of x.frames) {
          visible += f.read(frame) ?? '';
          assert.ok(expected.startsWith(visible), JSON.stringify({ seed, source, visible, expected }));
        }
        assert.equal(visible, expected);
        assert.equal(snapshot(x), visible);
        assert.equal(x.calls.length, 1);
        await x.ask();
        assert.deepEqual(x.calls[1].messages.slice(1, -1), agentReply(raw, x.calls[0].source));
        x.close();
      }
    }));
  });
}

test('usage excludes intentional tail merges, interrupts and shutdown but counts timeouts and network errors', async (t) => {
  const usageDir = await mkdtemp(join(tmpdir(), 'stream-abort-'));
  t.after(() => rm(usageDir, { recursive: true, force: true }));
  const totals = () => usageReport(usageDir).totals;
  const pending = (_, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const x = fixture(t, 'claude', (s, signal) => s === 'First.' ? pending(s, signal) : undefined, undefined, { usageDir });
  x.start();
  x.send('First.\n\n');
  await wait(300);
  x.send('Last.');
  await x.end('First.\n\nLast.');
  assert.deepEqual(x.calls.map((c) => c.source), ['First.', 'First.\n\nLast.']);
  assert.equal(x.shown(), '第一段。\n\n最后一段。');
  for (const action of ['interrupt', 'abort', 'close']) {
    const a = fixture(t, 'codex', pending, undefined, { usageDir });
    a.send('First.\n\n');
    await tick();
    if (action === 'interrupt') await a.a.rewriteInput(providers.codex.interrupt);
    else a.a[action]();
    await tick();
    a.close();
  }
  assert.ok(totals().requests >= 4);
  assert.equal(totals().failures, 0);
  for (const hook of [pending, () => { throw Error('network'); }]) {
    const a = fixture(t, 'codex', hook, undefined, { usageDir, timeoutMs: 10 });
    a.send('First.');
    const keepAlive = setTimeout(() => {}, 3000);
    try { await a.end('First.'); } finally { clearTimeout(keepAlive); }
    assert.equal(a.shown(), 'First.');
    assert.equal(a.calls.length, 2);
  }
  assert.equal(totals().failures, 4);
});

test('a burst is coalesced while the reply stays open and a visible piece cannot be merged away', async (t) => {
  const gate = Promise.withResolvers();
  const x = fixture(t, 'claude', (s) => s !== 'First.' ? undefined : sse(async (c) => {
    c.enqueue(Buffer.from(Array.from('完整的第一句。', token).join('')));
    await gate.promise;
    c.enqueue(Buffer.from(stop + done));
    c.close();
  }));
  x.start();
  x.send('First.\n\n');
  await wait(300);
  assert.equal(x.shown(), '完整的第一句。');
  assert.equal(x.frames.filter(providers.claude.read).length, 2);
  x.send('Last.');
  const ended = x.end('First.\n\nLast.');
  await tick();
  gate.resolve();
  await ended;
  assert.deepEqual(x.calls.map((call) => call.source), ['First.', 'Last.']);
  assert.equal(x.shown(), '完整的第一句。\n\n最后一段。');
  assert.equal(snapshot(x), x.shown());
});
