import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export async function loopback({
  command,
  provider = 'codex',
  context = false,
  args = ['app-server'],
  handle,
  env = {},
  timeout = 12000,
  suggestions,
}) {
  const home = await mkdtemp(join(tmpdir(), 't3-translate-fixture-'));
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try {
      if (!chunks.length) {
        res.writeHead(404);
        res.end();
        return;
      }
      await handle(req.url, JSON.parse(Buffer.concat(chunks)), res, req.headers);
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const cfg = join(home, 'translation.json');
  const executable = provider === 'antigravity' ? 'agy' : 't3-' + provider + '-translate.mjs';
  const wrapper = fileURLToPath(new URL('../bin/' + executable, import.meta.url));
  await writeFile(
    cfg,
    JSON.stringify({
      executables: { [provider]: command },
      translator: { baseUrl, model: 'fake', timeoutMs: 1000, context, suggestions },
    })
  );
  const wd = join(home, 'empty');
  await mkdir(wd);
  const codexHome = join(home, 'codex-home');
  await mkdir(codexHome);
  await writeFile(
    join(codexHome, 'config.toml'),
    [
      'model_provider = "test-local"',
      'model = "gpt-5.4"',
      'check_for_update_on_startup = false',
      '[model_providers.test-local]',
      'name = "Mock"',
      'base_url = "' + baseUrl + '"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '[analytics]',
      'enabled = false',
    ].join('\n')
  );
  const child = spawn(process.execPath, [wrapper, ...args], {
    cwd: wd,
    env: {
      HOME: home,
      TMPDIR: home,
      CODEX_HOME: codexHome,
      T3_TRANSLATE_CONFIG: cfg,
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      T3_TRANSLATE_API_KEY: 'synthetic-key',
      NO_PROXY: 'localhost,127.0.0.1',
      DO_NOT_TRACK: '1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      ...(typeof env === 'function' ? env({ baseUrl, home }) : env),
    },
    stdio: 'pipe',
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', (data) => {
    stderr += data.toString();
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const events = [];
  async function receive(check) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timed out waiting for provider')), timeout);
    });
    try {
      while (true) {
        const item = await Promise.race([lines.next(), deadline]);
        if (item.done) throw Error('Provider closed before expected reply');
        const msg = JSON.parse(item.value);
        events.push(msg);
        if (check(msg)) return msg;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  async function call(id, method, params) {
    send({ id, method, params });
    const r = await receive((m) => m.id === id);
    if (r.error) throw Error('Unexpected RPC error ' + r.error.code + ' on ' + method);
    return r.result;
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGTERM'), 4000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
      server.closeAllConnections();
      server.close();
      await rm(home, { recursive: true, force: true });
    }
  }
  return { call, send, receive, close, wd, child, events, stderr: () => stderr, closed };
}

export function completion(res, text) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] })
  );
}

export function assistantEventStream(res, i, text, tokens = 5) {
  const obj = {
    id: 'msg_test_' + i,
    role: 'assistant',
    type: 'message',
    content: [{ type: 'output_text', text }],
  };
  const id = 'resp_test_' + i;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type, data) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  emit('response.created', { response: { id, status: 'in_progress' } });
  emit('response.output_item.added', { output_index: 0, item: { ...obj, content: [] } });
  for (const delta of [text.slice(0, 3), text.slice(3)])
    emit('response.output_text.delta', { output_index: 0, item_id: obj.id, content_index: 0, delta });
  emit('response.output_item.done', { output_index: 0, item: obj });
  emit('response.completed', {
    response: {
      id,
      status: 'completed',
      output: [obj],
      usage: { input_tokens: tokens, output_tokens: 2, total_tokens: tokens + 2 },
    },
  });
  res.end();
}
