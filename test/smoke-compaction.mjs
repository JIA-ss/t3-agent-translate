// Run locally with a real Codex CLI. Both HTTP endpoints are offline fixtures.
import { toAgent } from '../src/rules.mjs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { loopback, completion, assistantEventStream } from './loopback.mjs';

const command = process.env.CODEX_BIN || execFileSync('which', ['codex'], { encoding: 'utf8' }).trim();
// The first input fits alone but fills the 1024-character window with its reply.
const questions = ['检查发票。'.repeat(31), '请复核', '继续'];
const replies = ['The invoice test passed. '.repeat(12).trim(), 'Rechecked the invoice.', 'Done.'];
const marker = 'MODEL_INTERNAL_COMPACT_MARKER';
const summary = 'The translation topic is billing.';
for (const automatic of [false, true]) {
  const summaries = [],
    calls = [],
    requests = [];
  function handle(path, body, res) {
    if (path === '/v1/chat/completions') {
      const last = body.messages.at(-1).content;
      if (body.max_tokens) {
        summaries.push(last);
        return completion(res, summary);
      }
      calls.push(body.messages);
      const input = last.endsWith(questions[0]) ? 'Inspect invoices. '.repeat(31).trim() : 'Inspect invoices.';
      const output = last.endsWith(replies[0]) ? '检查完成。'.repeat(12) : '检查完成。';
      return completion(res, last.startsWith(toAgent('')) ? input : output);
    }
    if (path !== '/v1/responses') {
      res.writeHead(404);
      res.end();
      return;
    }
    const n = requests.length;
    requests.push(JSON.stringify(body.input));
    // The second inference call is Codex's own compactor.
    assistantEventStream(
      res,
      n,
      n === 1 ? marker : replies[n === 0 ? 0 : n - 1],
      automatic && n === 0 ? 105000 : 5
    );
  }
  const args = ['app-server'];
  if (automatic) args.push('-c', 'model_context_window=180000', '-c', 'model_auto_compact_token_limit=50000');
  const api = await loopback({ command, args, handle, context: { compaction: 'follow', maxChars: 1024 } });
  try {
    await api.call(1, 'initialize', {
      clientInfo: { name: 'translate-test', version: '0.3.0' },
      capabilities: { experimentalApi: true },
    });
    api.send({ method: 'initialized', params: {} });
    const { thread } = await api.call(2, 'thread/start', {
      cwd: api.wd,
      modelProvider: 'test-local',
      sandbox: 'read-only',
      ephemeral: true,
    });
    const threadId = thread.id;
    const complete = async () =>
      assert.equal((await api.receive((m) => m.method === 'turn/completed')).params.turn.status, 'completed');
    for (const [i, text] of questions.entries()) {
      if (!automatic && i === 1) {
        await api.call(12, 'thread/compact/start', { threadId });
        await complete();
      }
      await api.call(3 + i, 'turn/start', { threadId, input: [{ type: 'text', text }] });
      await complete();
    }
    assert.equal(requests.length, 4);
    assert.ok(requests[2].includes(marker));
    assert.ok(
      api.events.some((e) => e.method === 'item/completed' && e.params.item.type === 'contextCompaction')
    );
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0].includes(questions[0]));
    // The reply is stored in pieces. Each is summarized or still kept verbatim.
    const sentences = (text) => text.split('The invoice test passed.').length - 1;
    assert.equal(sentences(summaries[0]) + sentences(JSON.stringify(calls.at(-1))), sentences(replies[0]));
    assert.ok(!JSON.stringify([summaries, calls]).includes(marker));
    assert.ok(!JSON.stringify(requests).includes(summary));
    assert.ok(JSON.stringify(calls.at(-1)).includes(summary));
    console.log(
      automatic ? 'Automatic' : 'Manual',
      'compaction verified with independent provider and translator contexts.'
    );
  } finally {
    await api.close();
  }
}
