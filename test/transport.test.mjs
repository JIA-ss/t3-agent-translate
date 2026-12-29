import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { runProcess } from '../src/process.mjs';
import { Batch, JsonLines, LocalReply } from '../src/framing.mjs';
import { invocation, createAdapter } from '../src/launch.mjs';
import { createAntigravity } from '../src/antigravity.mjs';
import { groupChunks } from '../src/chunks.mjs';

async function read(input, rewrite, ...options) {
  const result = [];
  for await (const chunk of Readable.from(input).pipe(new JsonLines(rewrite, ...options))) result.push(chunk);
  return Buffer.concat(result).toString();
}

test('handles split UTF-8 and multiple lines; untouched fields retain formatting', async () => {
  const original = '{"note": "甲", "tool":9007199254740999}\r\n';
  const incoming = Buffer.from(original + '{"note":"乙"}\n{"note":"丙"}');
  const line = await read(
    [...incoming].map((byte) => Buffer.from([byte])),
    async (m) => {
      if (m.note === '乙') return null;
      if (m.note === '丙') m.note = 'done';
      return m;
    }
  );
  assert.equal(line, original + '{"note":"done"}\n');
});
test('only urgent controls overtake a pending rewrite, preserving the original bytes', async () => {
  const gate = Promise.withResolvers();
  const calls = [], checked = [], chunks = [];
  const lines = new JsonLines(async (msg) => {
    calls.push(msg.id);
    if (msg.id === 1) await gate.promise;
    return msg;
  }, undefined, undefined, {
    urgent(msg) {
      checked.push(msg.id);
      return msg.method === 'interrupt';
    },
  });
  lines.on('data', (chunk) => chunks.push(chunk.toString()));
  const urgent = '{"method": "interrupt", "id":3, "n":9007199254740999}\r\n';
  lines.write('{"id":1}\n{"id":2}\n' + urgent.slice(0, 20));
  lines.write(urgent.slice(20) + '{"id":4}\n');
  assert.deepEqual(checked, [2, 3, 4]);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(chunks, [urgent]);
  gate.resolve();
  await tick();
  lines.end('{"method":"interrupt","id":5}');
  await finished(lines);
  assert.deepEqual(calls, [1, 2, 4, 5]);
  assert.deepEqual(checked, [2, 3, 4]);
  assert.deepEqual(chunks.map((line) => JSON.parse(line).id), [3, 1, 2, 4, 5]);
});

test('synchronous rewrites leave no pending work for a control to bypass', async () => {
  const input = '{"id":1}\n{"id":2}\n';
  const result = await read([input], (msg) => ({ id: msg.id + 1 }), undefined, undefined, {
    urgent: () => assert.fail('idle controls must be rewritten'),
  });
  assert.equal(result, '{"id":2}\n{"id":3}\n');
});

test('backpressure stops parsing inside a large chunk and resumes through EOF', async () => {
  const gate = Promise.withResolvers();
  let checked = 0, written = 0, accepted = false;
  const lines = new JsonLines(async (msg) => {
    await gate.promise;
    return msg;
  }, undefined, undefined, {
    urgent() {
      checked++;
      return false;
    },
  });
  lines.on('data', () => written++);
  const line = JSON.stringify({ data: 'x'.repeat(128 * 1024) }) + '\n';
  assert.equal(lines.write(line.repeat(80), () => { accepted = true; }), false);
  lines.end('{}');
  await tick();
  assert.ok(checked > 0 && checked < 79);
  assert.equal(accepted, false);
  gate.resolve();
  await finished(lines);
  assert.equal(accepted, true);
  assert.equal(written, 81);
});

test('a paused reader bounds rewrites until it resumes', async () => {
  let calls = 0;
  const lines = new JsonLines((msg) => {
    calls++;
    return msg;
  });
  lines.end((JSON.stringify({ text: 'x'.repeat(lines.readableHighWaterMark) }) + '\n').repeat(4));
  await tick();
  assert.equal(calls, 1);
  lines.resume();
  await finished(lines);
  assert.equal(calls, 4);
});

for (const output of [false, true]) {
  test((output ? 'output' : 'input') + ' skips malformed and oversized frames without leaking data', async () => {
    const reports = [], calls = [];
    const result = await read(
      ['secret\n[1,2]\nnull\n', Buffer.from([0xff, 10]), '{"id":1}\n{"id":12', '3', 'x'.repeat(1024),
        '{}\n{"id":2}\n', Buffer.from([0xff])],
      (msg) => {
        calls.push(msg.id);
        return msg;
      },
      8, undefined, { output, report: (code) => reports.push(code) }
    );
    assert.equal(result, '{"id":1}\n{"id":2}\n');
    assert.deepEqual(calls, [1, 2]);
    assert.deepEqual(reports, [
      'invalid_frame', 'invalid_frame', 'invalid_frame', 'invalid_frame', 'frame_too_large', 'invalid_frame',
    ]);
  });
}

test('a thrown input rewrite fails the stream before later rewrites', async () => {
  const calls = [];
  await assert.rejects(read(['{"id":1}\n{"id":2}\n'], async (msg) => {
    calls.push(msg.id);
    throw Error('blocked');
  }), /blocked/);
  assert.deepEqual(calls, [1]);
});

// Only a synthetic child and in-memory host pipes. Never inherit provider settings.
async function runChild(script, input, prepared) {
  const output = new PassThrough(), stderr = new PassThrough();
  const reports = [];
  let text = '', errors = '';
  output.on('data', (data) => { text += data; });
  stderr.on('data', (data) => { errors += data; });
  const code = await runProcess({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => process.exit(98), 4000).unref();\n' + script],
    env: {},
    input,
    output,
    stderr,
    report: (event) => reports.push(event),
    prepare: () => ({ rewriteInput: (m) => m, rewriteOutput: (m) => m, ...prepared }),
  });
  assert.equal(errors, '');
  return { code, text, reports };
}

test('a fatal input rewrite still terminates the child and reports failure', async () => {
  const result = await runChild('process.stdin.pipe(process.stdout)', Readable.from(['{}\n']), {
    rewriteInput() { throw Error('private'); },
  });
  assert.deepEqual(result, { code: 1, text: '', reports: ['stdio_forward_failed'] });
});

test('input controls reach the child before EOF and output remains ordered', { timeout: 5000 }, async () => {
  const gate = Promise.withResolvers();
  const script = `process.stdout.write('invalid\\n'); process.stdin.pipe(process.stdout)`;
  const original = '{"id": 1, "n":9007199254740999}\r\n';
  const input = Readable.from(['invalid\n' + original + '{"id":2}\n{"method":"interrupt"}\n']);
  const result = await runChild(script, input, {
    urgentInput: (msg) => msg.method === 'interrupt',
    async rewriteInput(msg) {
      if (msg.id === 1) await gate.promise;
      return msg;
    },
    async rewriteOutput(msg) {
      if (msg.method === 'interrupt') gate.resolve();
      if (msg.id === 1) {
        msg.id = 'mutated';
        throw Error('private');
      }
      return { ...msg, ok: true };
    },
  });
  assert.deepEqual(result, {
    code: 0,
    text: '{"method":"interrupt","ok":true}\n' + original + '{"id":2,"ok":true}\n',
    reports: ['invalid_frame', 'invalid_frame', 'output_rewrite_failed'],
  });
});

test('EOF allows continuous child stdout but stops a silent child', { timeout: 5000 }, async () => {
  const script = `
    process.stdin.resume().on('end', () => {
      let n = 0;
      const timer = setInterval(() => {
        process.stdout.write(JSON.stringify({ n: ++n }) + '\\n');
        if (n === 6) clearInterval(timer);
      }, 200);
    });
  `;
  // Longer than a cold start of Node on a busy machine, shorter than the output.
  const active = await runChild(script, Readable.from([]), { drainMs: 1000 });
  assert.equal(active.code, 0);
  assert.deepEqual(active.text.trim().split('\n').map((s) => JSON.parse(s).n), [1, 2, 3, 4, 5, 6]);
  const silent = await runChild('setInterval(() => {}, 1000)', Readable.from([]), { drainMs: 100 });
  assert.equal(silent.code, 143);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(signal + ' aborts once, drops queued input and drains original output', { timeout: 5000 }, async () => {
    const calls = [];
    const pending = new Promise(() => {});
    const ready = Promise.withResolvers();
    const input = new PassThrough();
    input.write('{"id":1}\n{"id":2}\n');
    const script = `process.stdout.write('{"id": 3}\\n{"id": 4}\\n'); setInterval(() => {}, 1000)`;
    const child = runChild(script, input, {
      rewriteInput(msg) {
        calls.push(msg.id);
        return pending;
      },
      rewriteOutput(msg) {
        calls.push(msg.id);
        msg.id = 'mutated';
        ready.resolve();
        return pending;
      },
      abort() { calls.push('abort'); },
    });
    await ready.promise;
    process.emit(signal);
    assert.deepEqual(calls, [1, 3, 'abort']);
    process.emit(signal);
    assert.deepEqual(await child, {
      code: signal === 'SIGTERM' ? 143 : 130,
      text: '{"id": 3}\n{"id": 4}\n',
      reports: [],
    });
    assert.deepEqual(calls, [1, 3, 'abort']);
  });
}

test('promise replies and batch drafts stay independent of the rewrite queue', async () => {
  const reply = Promise.withResolvers(), draft = Promise.withResolvers();
  const replies = [], output = [];
  const lines = new JsonLines((msg) => {
    if (msg.id === 1) return new LocalReply(reply.promise);
    if (msg.id === 2) return new Batch([msg, { id: 3 }], draft.promise);
    return msg;
  }, undefined, (msg) => replies.push(msg));
  lines.on('data', (chunk) => output.push(JSON.parse(chunk)));
  lines.write('{"id":1}\n{"id":2}\n{"id":4}\n');
  await tick();
  assert.deepEqual(output, [{ id: 2 }, { id: 3 }, { id: 4 }]);
  reply.resolve({ id: 1 });
  draft.resolve({ id: 5 });
  await tick();
  assert.deepEqual(replies, [{ id: 1 }]);
  assert.deepEqual(output.at(-1), { id: 5 });
  lines.end();
  await finished(lines);
});

test('local RPC failures skip the child and keep the channel open', async () => {
  const replies = [];
  const out = await read(
    [Buffer.from('{"id":1}\n{"id":2}\n')],
    (m) => (m.id === 1 ? new LocalReply({ id: m.id, error: { code: -1 } }) : m),
    256,
    (m) => replies.push(m)
  );
  assert.equal(out, '{"id":2}\n');
  assert.equal(replies[0].id, 1);
});
test('accepts only supported stdio chat modes and probe commands', () => {
  assert.equal(invocation('codex', ['app-server', '-c', 'x=y']), 'chat');
  assert.equal(invocation('antigravity', ['acp']), 'chat');
  assert.equal(
    invocation('claude', ['--print', '--input-format', 'stream-json', '--output-format=stream-json']),
    'chat'
  );
  assert.equal(invocation('codex', ['--version']), 'probe');
  assert.throws(() => invocation('codex', ['exec', 'hello']));
  assert.throws(() => invocation('codex', ['app-server', '--listen', 'ws://127.0.0.1:7000']));
});
test('only chat inputs use translation, and text that cannot be sent returns a protocol error', async () => {
  const a = createAdapter('codex', { modelLanguage: 'en' });
  const init = { method: 'initialize', params: { clientInfo: { name: 'fixture' } } };
  assert.equal(await a.rewriteInput(init), init);
  const bad = { jsonrpc: '2.0', method: 'turn/start', id: 'abc', params: { input: [{ type: 'text', text: '长'.repeat(400001) }] } };
  const r = await a.rewriteInput(bad);
  assert.ok(r instanceof LocalReply);
  assert.equal(r.message.id, 'abc');
  assert.equal(r.message.jsonrpc, '2.0');
});
test('ACP word fragments are translated together and flushed before completion', async () => {
  const texts = [];
  const a = groupChunks(
    createAntigravity({
      translate: async (s, d) => {
        if (d === 'in') return s;
        texts.push(s);
        return '您好';
      },
    })
  );
  const msg = (text) => ({
    method: 'session/update',
    params: {
      sessionId: 'x',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
  await a.input({
    id: 1,
    method: 'session/prompt',
    params: { sessionId: 'x', prompt: [{ type: 'text', text: 'read' }] },
  });
  assert.equal(await a.output(msg('Hel')), null);
  assert.equal(await a.output(msg('lo.')), null);
  const end = { id: 1, result: { stopReason: 'end_turn' } };
  const result = await a.output(end);
  assert.deepEqual(texts, ['Hello.']);
  assert.deepEqual(result.messages, [msg('您好'), end]);
});

const interrupt = { type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } };
const user = (uuid, content) => ({ type: 'user', uuid, session_id: 's', message: { role: 'user', content } });
const settings = { modelLanguage: 'en', model: 'mock', timeoutMs: 1000 };
const waitForAbort = (signal) => new Promise((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

for (const active of [false, true]) {
  test('interrupt withdraws translating and queued prompts ' + (active ? 'during a turn' : 'before a turn'), async (t) => {
    const started = Promise.withResolvers();
    const sent = [], local = [], translated = [];
    const a = createAdapter('claude', { ...settings, context: { maxChars: 12000 } }, async (_, opts) => {
      const text = JSON.parse(opts.body).messages.at(-1).content.split('\n').at(-1);
      translated.push(text);
      if (text === '等待') {
        started.resolve(opts.signal);
        return waitForAbort(opts.signal);
      }
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Continue' } }] });
    });
    t.after(() => a.close());
    if (active) await a.rewriteInput(user('active', 'Already English'));
    const lines = new JsonLines(a.rewriteInput, undefined, (m) => local.push(m), { urgent: a.urgentInput });
    lines.on('data', (chunk) => sent.push(JSON.parse(chunk)));
    lines.write(JSON.stringify(user('held', '等待')) + '\n');
    const signal = await started.promise;
    lines.end([user('queued', '不应发送'), interrupt, user('after', '继续')].map((m) => JSON.stringify(m)).join('\n') + '\n');
    await finished(lines);
    assert.equal(signal.aborted, true);
    assert.deepEqual(sent, [interrupt, user('after', 'Continue')]);
    assert.deepEqual(translated, ['等待', '继续']);
    assert.equal(local.length, 2);
    for (const [i, uuid] of ['held', 'queued'].entries()) {
      const reply = local[i];
      if (active) {
        assert.equal(reply.type, 'command_lifecycle');
        assert.equal(reply.command_uuid, uuid);
        assert.equal(reply.state, 'cancelled');
      } else {
        assert.equal(reply.type, 'result');
        assert.equal(reply.user_message_uuid, uuid);
        assert.equal(reply.terminal_reason, 'aborted_streaming');
      }
    }
  });
}

test('interrupt aborts the underlying request even with history disabled', async (t) => {
  const started = Promise.withResolvers();
  const a = createAdapter('claude', settings, async (_, opts) => {
    started.resolve(opts.signal);
    return waitForAbort(opts.signal);
  });
  t.after(() => a.close());
  const input = user('held', '等待');
  const pending = a.rewriteInput(input);
  const signal = await started.promise;
  assert.equal(a.urgentInput(interrupt), true);
  assert.equal((await pending).message.terminal_reason, 'aborted_streaming');
  assert.deepEqual(input, user('held', '等待'));
  assert.equal(signal.aborted, true);
});

test('aborting the translator cancels concurrent requests and displays each original reply', async (t) => {
  const signals = [];
  const started = Promise.withResolvers();
  const a = createAdapter('claude', settings, async (_, opts) => {
    signals.push(opts.signal);
    if (signals.length === 3) started.resolve();
    return waitForAbort(opts.signal);
  });
  t.after(() => a.close());
  const messages = ['First reply.', 'Second reply.', 'Third reply.'].map((text) => ({
    type: 'assistant', message: { id: text, content: [{ type: 'text', text }] },
  }));
  const outputs = structuredClone(messages).map((msg) => a.rewriteOutput(msg));
  await started.promise;
  a.abort();
  assert.ok(signals.every((signal) => signal.aborted));
  assert.deepEqual(await Promise.all(outputs), messages);
  assert.equal(signals.length, 3);
});
