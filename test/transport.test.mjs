import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { JsonLines, LocalReply } from '../src/framing.mjs';
import { invocation, createAdapter } from '../src/launch.mjs';
import { createAntigravity } from '../src/antigravity.mjs';
import { groupChunks } from '../src/chunks.mjs';

async function read(input, rewrite, max, reply) {
  const result = [];
  for await (const chunk of Readable.from(input).pipe(new JsonLines(rewrite, max, reply))) result.push(chunk);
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
test('corrupt or excessive frames never pass through', async () => {
  for (const data of [
    Buffer.from('not-json\n'),
    Buffer.from('[1,2]\n'),
    Buffer.from([0xff]),
    Buffer.from('{"id":1234}'),
  ]) {
    await assert.rejects(read([data], (m) => m, 8));
  }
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
test('only chat inputs use translation and unsupported content returns a protocol error', async () => {
  const a = createAdapter('codex', { modelLanguage: 'en' });
  const init = { method: 'initialize', params: { clientInfo: { name: 'fixture' } } };
  assert.equal(await a.rewriteInput(init), init);
  const bad = { jsonrpc: '2.0', method: 'turn/start', id: 'abc', params: { input: [{ type: 'image' }] } };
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
