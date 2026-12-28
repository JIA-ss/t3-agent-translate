import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaude } from '../src/claude.mjs';
import { Batch } from '../src/framing.mjs';

const text = (text) => ({ type: 'text', text });
const event = (type, fields) => ({ type: 'stream_event', session_id: 's', event: { type, ...fields } });
const begin = (id = 'm', model) => event('message_start', { message: { id, model, content: [] } });
const start = (index = 0, value = '') => event('content_block_start', { index, content_block: text(value) });
const delta = (text, index = 0) => event('content_block_delta', { index, delta: { type: 'text_delta', text } });
const stop = (index = 0) => event('content_block_stop', { index });
const snapshot = (source, uuid = 'u', id = 'm') => ({
  type: 'assistant', session_id: 's', uuid, message: { id, content: [text(source)] },
});
const result = (result) => ({ type: 'result', session_id: 's', result });

// T3 assigns ordinals independently on each side, even to empty text.
// A snapshot replaces the streamed item or creates a standalone message.
function displayed(frames) {
  const starts = new Map(), snapshots = new Map(), seen = new Set(), abandoned = new Set();
  const items = new Map(), open = new Map();
  let id;
  function next(counts, message) {
    const n = counts.get(message) ?? 0;
    counts.set(message, n + 1);
    return message + ':text:' + n;
  }
  function withdraw(message) {
    for (const old of abandoned) {
      if (old === message) continue;
      for (let n = snapshots.get(old) ?? 0; n < starts.get(old); n++) items.delete(old + ':text:' + n);
    }
    abandoned.clear();
  }
  for (const msg of frames) {
    if (msg.parent_tool_use_id) continue;
    const e = msg.event;
    if (e?.type === 'message_start') {
      id = e.message.id;
      open.clear();
    }
    if (e?.type === 'message_stop') abandoned.add(id);
    if (e?.content_block?.type === 'text') {
      const key = next(starts, id);
      open.set(e.index, key);
      items.set(key, e.content_block.text);
    }
    if (e?.delta?.type === 'text_delta') {
      if (e.delta.text.trim()) withdraw(id);
      const key = open.get(e.index);
      assert.ok(key);
      items.set(key, items.get(key) + e.delta.text);
    }
    if (e?.type === 'content_block_stop') open.delete(e.index);
    if (msg.type !== 'assistant' || seen.has(msg.uuid)) continue;
    seen.add(msg.uuid);
    for (const b of msg.message.content) {
      if (b.type !== 'text') continue;
      if (msg.message.model !== '<synthetic>' && b.text.trim()) withdraw(msg.message.id);
      const key = next(snapshots, msg.message.id);
      if (b.text) items.set(items.has(key) ? key : msg.uuid + key, b.text);
    }
  }
  return [...items.values()].filter((s) => s.trim());
}

function fixture(options) {
  const frames = [], calls = [], events = [];
  const a = createClaude({
    async translate(s, direction, meta) {
      if (direction === 'in') return 'Continue';
      calls.push(s);
      events.push(meta.eventId);
      if (s.startsWith('Fail')) throw Object.assign(Error(), { reason: 'balance' });
      return s.replaceAll('First', '甲').replaceAll('Second', '乙').replaceAll('Last', '丙');
    },
    ...options,
  });
  async function send(...messages) {
    for (const msg of messages) {
      const output = await a.output(structuredClone(msg));
      if (output) frames.push(...(output instanceof Batch ? output.messages : [output]));
    }
  }
  return { ...a, frames, calls, events, send, check: (...expected) => assert.deepEqual(displayed(frames), expected) };
}

for (const early of [true, false]) test('Claude keeps translated paragraphs across a ' + (early ? 'preceding' : 'following') + ' stop', async () => {
  const a = fixture();
  const full = 'First\n\nSecond\n\nLast', shown = '甲\n\n乙\n\n丙';
  await a.send(begin(), start(0, 'Fi'), delta('rst\n'), delta('\nSec'), delta('ond\n\nLa'), delta('st'));
  assert.deepEqual(a.frames, [begin(), start(), delta('甲\n\n'), delta('乙\n\n')]);
  if (early) await a.send(stop());
  await a.send(snapshot(full), snapshot(full));
  if (!early) await a.send(stop());
  await a.send(result(full));
  assert.deepEqual(a.frames.at(-1), result(shown));
  assert.deepEqual(a.calls, ['First\n\n', 'Second\n\n', 'Last']);
  assert.equal(new Set(a.events).size, 3);
  a.check(shown);
});

test('tools, whitespace and repeated snapshots do not advance the wrong text block', async () => {
  const a = fixture();
  const tool = { type: 'tool_use', name: 'Read', id: 'file' };
  await a.send(begin(), start(), delta('First'), snapshot('First'), stop(),
    event('content_block_start', { index: 1, content_block: tool }), stop(1),
    start(2), delta(' ', 2), stop(2), snapshot(' ', 'space'),
    start(3), delta('Second\n\n', 3), snapshot('First'), snapshot('Second\n\nLast', 'end'), stop(3),
    result('First\n\nSecond\n\nLast'));
  assert.deepEqual(a.calls, ['First', 'Second\n\n', 'Last']);
  assert.equal(a.frames.at(-1).result, '甲\n\n乙\n\n丙');
  a.check('甲', '乙\n\n丙');
});

test('a projected narration or an unstreamed snapshot switches that message to snapshots', async () => {
  for (const narration of [true, false]) {
    const a = fixture();
    const frame = snapshot('First');
    if (narration) {
      frame.message.content = [{ type: 'thinking', thinking: 'First' }];
      frame.thinking_display = 'summarized';
      frame.narration_block_indexes = [0];
    }
    await a.send(begin(), frame, frame, start(1), delta('Second\n\n', 1), stop(1), snapshot('Second\n\nLast', 'v'));
    assert.equal(a.frames.length, 4);
    assert.equal(a.calls.length, 2);
    a.check('甲', '乙\n\n丙');
  }
});

test('a missing snapshot cannot leave an extra streamed copy of the next block', async () => {
  const a = fixture();
  await a.send(begin(), start(), delta('First\n\n'), stop(), start(1), delta('Second\n\n', 1),
    snapshot('Second\n\nLast'), stop(1));
  a.check('乙\n\n丙');
});

test('a retry replaces an abandoned stream, while a mismatched snapshot replaces its own prefix', async () => {
  const a = fixture();
  await a.send(begin('old'), start(), delta('First\n\nunfinished'), event('message_stop'),
    begin(), start(), delta('Second\n\n'), snapshot('Last'), stop(), result('Last'));
  assert.deepEqual(a.calls, ['First\n\n', 'Second\n\n', 'Last']);
  a.check('丙');
});

test('an account fault is reported before the fallback and later paragraphs recover', async () => {
  const a = fixture();
  const source = 'Fail\n\nFail again\n\nSecond\n\nLast';
  await a.send(begin(), start(), delta('Fail\n\n'), delta('Fail again\n\n'), delta('Second\n\n'),
    snapshot(source), result(source));
  assert.equal(a.frames.filter((msg) => msg.type === 'system').length, 1);
  assert.match(a.frames[2].content, /余额/);
  assert.equal(a.calls.length, 4);
  a.check('Fail\n\nFail again\n\n乙\n\n丙');
});

test('interrupt, new prompt, result and restart discard unflushed text', async () => {
  for (const action of ['interrupt', 'prompt', 'result', 'restart']) {
    const a = fixture();
    await a.send(begin(), start(), delta('unfinished'));
    if (action === 'interrupt') await a.input({ type: 'control_request', request: { subtype: 'interrupt' } });
    if (action === 'prompt') await a.input({ type: 'user', session_id: 's', message: { role: 'user', content: '继续' } });
    if (action === 'result') await a.send(result(''));
    if (action === 'restart') await a.send(begin('retry'));
    await a.send(delta('First\n\n'), stop());
    assert.deepEqual(a.calls, []);
    a.check();
  }
});

test('subagent, synthetic, missing id and opt-out streams never expose partial text', async () => {
  for (const mode of ['child', 'synthetic', 'absent', 'empty', 'disabled']) {
    const a = fixture({ partialMessages: mode !== 'disabled' });
    const messages = [start(), delta('First\n\n'), stop()];
    if (mode !== 'absent') messages.unshift(begin(mode === 'empty' ? ' ' : 'm', mode === 'synthetic' ? '<synthetic>' : undefined));
    if (mode === 'child') for (const m of messages) m.parent_tool_use_id = 'child';
    await a.send(...messages);
    assert.ok(!a.frames.some((m) => m.event?.type.startsWith('content')));
    a.check();
  }
});

for (const [open, close] of [['```js', '````'], ['1. ```', '   ```'], ['> ~~~~', '> ~~~~~']])
  test('Claude holds blank lines in ' + open, async () => {
    const a = fixture();
    const body = open + '\n42\n\n0\n';
    await a.send(begin(), start(), delta('First\n\n' + body));
    assert.deepEqual(a.calls, ['First\n\n']);
    await a.send(delta(close + '\n\nLast'), snapshot('First\n\n' + body + close + '\n\nLast'));
    a.check('甲\n\n' + body + close + '\n\n丙');
  });

test('a matching snapshot without an id replaces the visible stream in the same session', async () => {
  const a = fixture();
  const m = snapshot('First\n\nLast');
  delete m.message.id;
  await a.send(begin(), start(), delta('First\n\n'), m, stop());
  assert.deepEqual(a.calls, ['First\n\n', 'Last']);
  a.check('甲\n\n丙');
});
