import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { createAdapter } from '../src/launch.mjs';

test('a stalled DeepSeek connection cannot consume the input retry', async (t) => {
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
  let calls, respond;
  server.on('request', (req, res) => {
    const port = req.socket.remotePort;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      calls.push({ port, body, auth: req.headers.authorization, url: req.url });
      if (port === calls[0].port) return;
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
});
