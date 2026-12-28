// One paid two-turn run: node site/demo-record.mjs --live NEW_PRIVATE_DIRECTORY
// Offline conversion: node site/demo-record.mjs --convert DIRECTORY
// Review DIRECTORY/demo.json before copying it to site/. Never publish the logs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [, script, mode, directory] = process.argv;
const dir = resolve(directory || '.');
const read = (file) => readFileSync(file, 'utf8');
const lines = (input) => createInterface({ input, crlfDelay: Infinity });
const clock = () => Number(process.hrtime.bigint() / 1000000n);

// Log chat events only. Both processes use the same monotonic clock.
function log(way, m) {
  const { method, params } = m;
  if (method !== 'turn/start' && method !== 'item/agentMessage/delta' &&
      !(method === 'item/completed' && params.item.type === 'agentMessage')) return;
  const file = way.startsWith('agent') ? 'wire' : 'visible';
  appendFileSync(dir + '/' + file + '.jsonl', JSON.stringify({ t: clock(), way, m }) + '\n');
}

function shim() {
  const env = { ...process.env };
  for (const key of ['NO_PROXY', 'no_proxy']) env[key] = env[key]?.split(',').filter((s) => s !== 'api.deepseek.com').join(',');
  const child = spawn(process.argv[4], process.argv.slice(5), { env, stdio: ['pipe', 'pipe', 'inherit'] });
  function forward(input, output, way) {
    const stream = lines(input);
    stream.on('line', (line) => {
      log(way, JSON.parse(line));
      output.write(line + '\n');
    });
    stream.on('close', () => output.end());
  }
  forward(process.stdin, child.stdin, 'agent-in');
  forward(child.stdout, process.stdout, 'agent-out');
  process.on('SIGTERM', () => child.kill());
  child.on('exit', () => process.stdin.destroy());
}

// Steps contain milliseconds from the first request and cumulative UTF-16
// lengths in the original Markdown. Completion can deliver the final suffix.
function convert() {
  const events = ['visible', 'wire'].flatMap((name) =>
    read(dir + '/' + name + '.jsonl').trim().split('\n').map((line) => JSON.parse(line))
  ).sort((a, b) => a.t - b.t);
  const messages = new Map();
  let turn = 0;
  for (const { t, way, m: { method, params } } of events) {
    const input = method === 'turn/start';
    const complete = method === 'item/completed' && params.item.type === 'agentMessage';
    if (!input && !complete && method !== 'item/agentMessage/delta') continue;
    if (way === 'client-in') turn++;
    const id = input ? 'request' + turn : params.itemId ?? params.item.id;
    if (!messages.has(id)) messages.set(id, { kind: input ? 'in' : 'out', en: '', zh: '', steps: { en: [], zh: [] } });
    const message = messages.get(id);
    const lang = way.startsWith('agent') ? 'en' : 'zh';
    const before = message[lang];
    const text = input ? params.input[0].text : complete ? params.item.text : before + params.delta;
    assert(text.startsWith(before), 'Final text differs from the stream');
    if (text === before) continue;
    const steps = message.steps[lang];
    const ms = t - events[0].t;
    if (steps.at(-1)?.[0] === ms) steps.pop();
    steps.push([ms, text.length]);
    message[lang] = text;
  }
  assert.equal(turn, 2);
  const result = [...messages.values()];
  for (const m of result) {
    assert(m.zh && m.en && /\p{Script=Han}/u.test(m.zh), 'Missing translation');
    assert(!m.zh.includes(dir) && !m.en.includes(dir), 'Private path in conversation');
  }
  const json = JSON.stringify(result, null, 2).replace(/\[\s+(\d+),\s+(\d+)\s+\]/g, '[$1, $2]');
  writeFileSync(dir + '/demo.json', json + '\n');
}

function sample() {
  const path = dir + '/sample';
  mkdirSync(path + '/src', { recursive: true });
  writeFileSync(path + '/package.json', '{"name":"price-kit","private":true,"type":"module","scripts":{"test":"node --test"}}\n');
  writeFileSync(path + '/src/price.ts', `// Prices are in cents. Round each line once, to the nearest cent.
// Example: 3 items at 1698.3 cents each after discount should cost 5095 cents.
export function discountedTotal(unitPrice: number, quantity: number, discountPercent: number) {
  const discountedUnit = Math.round(unitPrice * (100 - discountPercent) / 100);
  return discountedUnit * quantity;
}
`);
  writeFileSync(path + '/price.test.js', `import test from 'node:test';
import assert from 'node:assert/strict';
import { discountedTotal } from './src/price.ts';

test('full price', () => assert.equal(discountedTotal(1998, 2, 0), 3996));
test('single unit', () => assert.equal(discountedTotal(1998, 1, 15), 1698));
test('round the line only once', () => assert.equal(discountedTotal(1998, 3, 15), 5095));
`);
  const cwd = dir + '/price-kit';
  cpSync(path, cwd, { recursive: true });
  return cwd;
}

async function record() {
  mkdirSync(dir, { mode: 0o700 });
  const cwd = sample();
  const config = JSON.parse(read(homedir() + '/.config/t3-agent-translate/config.json'));
  assert(config.translator.apiKeyFile && !('apiKey' in config.translator));
  const codex = config.executables.codex;
  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  const run = [process.execPath, script, '--shim', dir, codex].map(quote).join(' ');
  // Version and schema probes use the original executable directly.
  writeFileSync(dir + '/shim', `#!/bin/sh
if [ "$1" = app-server ] && [ "$#" = 1 ]; then exec ${run} "$@"; fi
exec ${quote(codex)} "$@"
`, { mode: 0o700 });
  config.executables.codex = dir + '/shim';
  config.translator.context = { ...config.translator.context, stateDir: dir + '/state' };
  config.translator.usageDir = dir + '/usage';
  const file = dir + '/private.json';
  const env = { ...process.env, T3_TRANSLATE_CONFIG: file };
  for (const key of ['NO_PROXY', 'no_proxy']) env[key] = [env[key] || env.NO_PROXY, 'api.deepseek.com'].filter(Boolean).join(',');
  const bin = fileURLToPath(new URL('../bin/t3-codex-translate.mjs', import.meta.url));
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const cleanup = () => rmSync(file, { force: true });
  process.once('exit', cleanup);
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  const child = spawn(process.execPath, [bin, 'app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const stream = lines(child.stdout)[Symbol.asyncIterator]();
  const send = (m) => {
    log('client-in', m);
    child.stdin.write(JSON.stringify(m) + '\n');
  };
  async function receive(key) {
    while (true) {
      const { value, done } = await stream.next();
      assert(!done, 'Wrapper stopped');
      const m = JSON.parse(value);
      log('client-out', m);
      if (m.error) throw Error(m.error.message);
      if ((m.id ?? m.method) === key) return m.result ?? m.params;
    }
  }
  const timer = setTimeout(() => child.kill(), 180000);
  try {
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'price-kit-demo', version: '1.0' }, capabilities: { experimentalApi: true },
    } });
    await receive(1);
    send({ method: 'initialized', params: {} });
    const model = 'gpt-6-luna';
    send({ id: 2, method: 'thread/start', params: {
      cwd, model, sandbox: 'workspace-write', approvalPolicy: 'never', ephemeral: true,
      developerInstructions: 'Work only within this tiny writable sample project. If asked to fix it, use apply_patch and run node --test. Use only local shell and file edits, no network, messages, delegation or commits. Use English with one short sentence per paragraph, separated by blank lines. Plain text, no links, paths or code. Keep each sentence under 15 words. Show how rounding each unit first changes the example total in cents without percentages. No code or formulas in the fix. Report the fix and test outcome in a single sentence. Do not send progress updates for trivial tasks.',
    } });
    const result = await receive(2);
    assert.equal(result.model, model);
    const queries = ['只看 `src/price.ts`，先别改。折后金额为什么不对？分三小段讲原因、例子和改法。', '修好它，然后跑一遍测试。'];
    for (const [i, text] of queries.entries()) {
      send({ id: 3 + i, method: 'turn/start', params: {
        threadId: result.thread.id, cwd, model, effort: 'medium', input: [{ type: 'text', text }],
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
      } });
      await receive(3 + i);
      assert.equal((await receive('turn/completed')).turn.status, 'completed');
      if (!i) execFileSync('diff', ['-ru', dir + '/sample', cwd]);
    }
    execFileSync(process.execPath, ['--test'], { cwd, stdio: 'inherit' });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    cleanup();
  }
}

if (mode === '--shim') shim();
else if (directory && (mode === '--convert' || mode === '--live')) {
  if (mode === '--live') await record();
  convert();
} else throw Error('Use --live NEW_PRIVATE_DIRECTORY or --convert DIRECTORY');
