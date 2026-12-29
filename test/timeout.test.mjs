import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { makeTranslator } from '../src/translate.mjs';
import { createAdapter } from '../src/launch.mjs';
import { usageReport } from '../src/usage.mjs';

test('a stalled DeepSeek connection cannot consume the chat retry', async (t) => {
  if (!tls.setDefaultCACertificates) return t.skip('test certificate requires Node 24.5+');
  const dir = await mkdtemp(join(tmpdir(), 'translation-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'tls.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext',
    '[dn]', 'CN=localhost', '[ext]', 'subjectAltName=IP:127.0.0.1',
  ].join('\n'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-config', 'tls.cnf', '-keyout', 'key.pem', '-out', 'cert.pem', '-days', '1',
  ], { cwd: dir, stdio: 'pipe' });
  const cert = await readFile(join(dir, 'cert.pem'), 'utf8');
  const roots = tls.getCACertificates();
  tls.setDefaultCACertificates([cert]);
  t.after(() => tls.setDefaultCACertificates(roots));

  const server = createSecureServer({ cert, key: await readFile(join(dir, 'key.pem')), allowHTTP1: true });
  const sockets = new Set();
  server.on('secureConnection', (socket) => sockets.add(socket));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  let calls, respond, stall;
  server.on('request', (req, res) => {
    const port = req.socket.remotePort;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      calls.push({ port, body, auth: req.headers.authorization, url: req.url });
      if (port === calls[0].port) return stall?.(res);
      respond(res);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = {
    url: 'https://127.0.0.1:' + server.address().port + '/v1/chat/completions',
    model: 'mock', modelLanguage: 'en', key: 'synthetic', timeoutMs: 500, deepseek: true,
    context: { maxChars: 12000 },
  };
  const longInput = '检查'.repeat(250);
  const answer = (res) => res.end('{"choices":[{"message":{"content":"Inspect."},"finish_reason":"stop"}]}');
  await t.test('a silent pool retries before the full deadline and gives HTTPS time to start', async (t) => {
    const timers = t.mock.method(globalThis, 'setTimeout');
    // The first connection must reach the server within the start limit.
    const translate = makeTranslator({ ...settings, timeoutMs: 1000 });
    t.after(translate.close);
    calls = [];
    respond = (res) => setTimeout(answer, 1200, res);
    const start = performance.now();
    assert.equal(await translate(longInput, 'in'), 'Inspect.');
    assert.ok(performance.now() - start < 2900);
    assert.equal(timers.mock.calls.some(({ arguments: [, delay] }) => delay === 300), false);
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].port, calls[1].port);
    assert.equal(calls[0].body, calls[1].body);
  });
  await t.test('input headers stop the start timer while the stream continues and reports usage', async (t) => {
    const schedule = setTimeout;
    let starts = 0;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms === 5000) {
        starts++;
        ms = 250;
      }
      return schedule(fn, ms, ...args);
    });
    const translate = makeTranslator({ ...settings, timeoutMs: 12000, usageDir: dir, provider: 'codex' });
    t.after(translate.close);
    calls = [];
    stall = respond = (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => res.end(
        'data: {"choices":[{"delta":{"content":"Inspect."},"finish_reason":"stop"}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":3}}\n\ndata: [DONE]\n\n'
      ), 450);
    };
    t.after(() => { stall = undefined; });
    const preview = t.mock.fn();
    assert.equal(await translate(longInput, 'in', { piece: { preview } }), 'Inspect.');
    assert.equal(preview.mock.callCount(), 0);
    assert.equal(starts, 1);
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].body);
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    const [row] = usageReport(dir).rows;
    assert.equal(row.kind, 'input');
    assert.equal(row.tokens.prompt, 17);
    assert.equal(row.tokens.completion, 3);
  });
  await t.test('an input may think for longer than a reply may take', async (t) => {
    const translate = makeTranslator(settings);
    t.after(() => translate.close());
    calls = [];
    stall = (res) => {
      res.write('data: {"choices":[{"delta":{"reasoning_content":"谁"}}]}\n\n');
      setTimeout(() => res.end('data: {"choices":[{"delta":{"content":"Inspect."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'), 800);
    };
    respond = () => assert.fail('the answer was already on its way');
    assert.equal(await translate('检查', 'in', { sessionId: 'thinking' }), 'Inspect.');
    assert.equal(calls.length, 1);
    stall = undefined;
  });
  await t.test('during an input outage the sole pooled attempt can start after the short limit', async (t) => {
    const translate = makeTranslator({ ...settings, timeoutMs: 250 });
    t.after(translate.close);
    calls = [];
    stall = respond = (res) => {
      if (calls.length === 1) res.writeHead(402).end();
      else setTimeout(answer, 450, res);
    };
    t.after(() => { stall = undefined; });
    await assert.rejects(translate('检查', 'in'), { reason: 'balance' });
    assert.equal(await translate(longInput, 'in'), 'Inspect.');
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[1].body).stream, true);
  });
  async function retry(reply) {
    const adapter = createAdapter('claude', settings);
    calls = [];
    respond = (res) => reply(res, adapter);
    try {
      const input = { type: 'user', session_id: 's', uuid: 'prompt', message: { role: 'user', content: '检查' } };
      const result = await adapter.rewriteInput(input);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[1].port, calls[0].port);
      assert.deepEqual(calls[1], { ...calls[0], port: calls[1].port });
      assert.equal(calls[1].auth, 'Bearer synthetic');
      return result.message;
    } finally {
      adapter.close();
    }
  }
  await t.test('only the fresh connection can deliver the translation', async () => {
    const result = await retry((res) => {
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Inspect.' } }] }));
    });
    assert.equal(result.content, 'Inspect.');
  });
  await t.test('a second timeout during the body is terminal', async () => {
    const result = await retry((res) => res.write('{"choices":['));
    assert.equal(result.num_turns, 0);
    assert.match(result.errors[0], /翻译超时/);
  });
  await t.test('the retry cannot follow redirects or disclose the response body', async () => {
    const result = await retry((res) => res.writeHead(307, { location: '/other' }).end('private response'));
    assert.equal(result.num_turns, 0);
    assert.doesNotMatch(JSON.stringify(result), /synthetic|private response|检查/);
  });
  await t.test('a refused credential on the retry keeps its diagnosis', async () => {
    const result = await retry((res) => res.writeHead(401).end('private response'));
    assert.match(result.errors[0], /拒绝访问/);
  });
  await t.test('interrupting the retry withdraws the input', async () => {
    const result = await retry((res, adapter) => {
      res.write('{"choices":[');
      adapter.urgentInput({ type: 'control_request', request: { subtype: 'interrupt' } });
    });
    assert.equal(result.terminal_reason, 'aborted_streaming');
    assert.equal(result.num_turns, 0);
  });

  for (const streamed of [false, true]) {
    await t.test('a timed-out ' + (streamed ? 'streamed' : 'plain') + ' reply switches both directions to HTTPS', async (t) => {
      const translate = makeTranslator(settings);
      t.after(() => translate.close());
      calls = [];
      respond = (res) => {
        assert.equal(res.req.httpVersion, '1.1');
        const content = '完成';
        if (JSON.parse(calls.at(-1).body).stream)
          res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
        else res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
      };
      const piece = { preview(read) { this.shown = read(); } };
      const reply = await translate('First reply.', 'out', { sessionId: 's', piece: streamed ? piece : undefined });
      assert.equal(reply, '完成');
      if (streamed) assert.equal(piece.shown, reply);
      assert.equal(calls.length, 2);
      assert.notEqual(calls[1].port, calls[0].port);
      assert.equal(calls[1].body, calls[0].body);
      assert.equal(JSON.parse(calls[1].body).stream, streamed);
      await translate('Second reply.', 'out', { sessionId: 's' });
      await translate('继续', 'in', { sessionId: 's' });
      assert.equal(calls.length, 4);
      const now = Date.now();
      let offset = 599000;
      t.mock.method(Date, 'now', () => now + offset);
      const normal = t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ choices: [{ message: { content: '恢复' }, finish_reason: 'stop' }] }));
      assert.equal(await translate('Still in the window.', 'out'), '完成');
      assert.equal(normal.mock.callCount(), 0);
      offset = 600001;
      assert.equal(await translate('After the window.', 'out'), '恢复');
      assert.equal(normal.mock.callCount(), 1);
    });
  }
  await t.test('a partially displayed reply switches the next request but never retries the visible piece', async (t) => {
    const translate = makeTranslator(settings);
    t.after(() => translate.close());
    calls = [];
    const piece = { preview(read) { this.shown = read(); } };
    stall = (res) => res.write('data: {"choices":[{"delta":{"content":"部分"}}]}\n\n');
    respond = (res) => res.end('{"choices":[{"message":{"content":"完成"},"finish_reason":"stop"}]}');
    await assert.rejects(translate('First reply.', 'out', { piece }), { display: '部分\n\nFirst reply.' });
    assert.equal(calls.length, 1);
    stall = undefined;
    assert.equal(await translate('Next reply.', 'out'), '完成');
    assert.equal(calls.length, 2);
    assert.notEqual(calls[1].port, calls[0].port);
  });
});
