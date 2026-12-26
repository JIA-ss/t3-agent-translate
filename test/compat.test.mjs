import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { probeCompatibility } from '../src/compat.mjs';

const execFileAsync = promisify(execFile);
const SECRET = 'SECRET_SHOULD_NEVER_APPEAR_987654';
const CODEX_KEYS = [
  'version',
  'schemaGenerated',
  'turnStart',
  'turnSteer',
  'textInput',
  'agentMessageDelta',
  'agentMessageCompleted',
  'contextCompaction',
  'threadCompacted',
  'compaction',
];
const AGY_KEYS = ['version', 'initialize', 'protocolVersion', 'capabilities'];

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 't3-compat-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeScript(dir, name, body) {
  const file = path.join(dir, name);
  const src = `#!/usr/bin/env node\n${body}\n`;
  await writeFile(file, src, 'utf8');
  await chmod(file, 0o755);
  return file;
}

function assertOnlyBooleans(checks, expectedKeys) {
  assert.deepEqual(Object.keys(checks).sort(), [...expectedKeys].sort());
  for (const key of expectedKeys) {
    assert.equal(typeof checks[key], 'boolean', `check ${key} must be boolean`);
  }
}

function assertSanitized(result) {
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(SECRET), false);
  assert.equal(typeof result.ok, 'boolean');
  assert.equal(typeof result.version, 'string');
  if (result.ok) {
    assert.equal('error' in result, false);
  } else {
    assert.equal(typeof result.error, 'string');
    assert.match(result.error, /^[a-z0-9_]+$/);
  }
}

function makeCodexSchemas({
  includeSteer = true,
  includeText = true,
  includeDeltaItemId = true,
  deltaType = 'string',
  includeAgentMessage = true,
  includeContextCompaction = true,
  includeThreadCompacted = true,
  compactionStatus = undefined,
  useConst = false,
} = {}) {
  const lit = (value) => (useConst ? { const: value, type: 'string' } : { enum: [value], type: 'string' });
  const userInputOneOf = [];
  if (includeText) {
    userInputOneOf.push({
      type: 'object',
      required: ['type', 'text'],
      properties: {
        type: lit('text'),
        text: { type: 'string' },
        text_elements: { type: 'array', default: [], items: { type: 'object' } },
      },
    });
  } else {
    userInputOneOf.push({
      type: 'object',
      required: ['type', 'url'],
      properties: { type: lit('image'), url: { type: 'string' } },
    });
  }

  const clientOneOf = [
    {
      type: 'object',
      required: ['id', 'method', 'params'],
      properties: {
        method: lit('turn/start'),
        params: { $ref: '#/definitions/TurnStartParams' },
      },
    },
  ];
  if (includeSteer) {
    clientOneOf.push({
      type: 'object',
      required: ['id', 'method', 'params'],
      properties: {
        method: lit('turn/steer'),
        params: { $ref: '#/definitions/TurnSteerParams' },
      },
    });
  }

  const clientRequest = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      UserInput: { oneOf: userInputOneOf },
      TurnStartParams: {
        type: 'object',
        required: ['threadId', 'input'],
        properties: {
          threadId: { type: 'string' },
          input: { type: 'array', items: { $ref: '#/definitions/UserInput' } },
          turnTrigger: { type: ['string', 'null'] },
        },
      },
      TurnSteerParams: {
        type: 'object',
        required: ['threadId', 'expectedTurnId', 'input'],
        properties: {
          threadId: { type: 'string' },
          expectedTurnId: { type: 'string' },
          input: { type: 'array', items: { $ref: '#/definitions/UserInput' } },
        },
      },
    },
    oneOf: clientOneOf,
  };

  const threadItemOneOf = [];
  if (includeAgentMessage) {
    threadItemOneOf.push({
      type: 'object',
      required: ['type', 'id', 'text'],
      properties: {
        type: lit('agentMessage'),
        id: { type: 'string' },
        text: { type: 'string' },
      },
    });
  }
  if (includeContextCompaction) {
    const props = { type: lit('contextCompaction'), id: { type: 'string' } };
    const req = ['type', 'id'];
    if (compactionStatus) {
      props.status = compactionStatus;
      req.push('status');
    }
    threadItemOneOf.push({ type: 'object', required: req, properties: props });
  }

  const serverOneOf = [
    {
      type: 'object',
      required: ['method', 'params'],
      properties: {
        method: lit('item/agentMessage/delta'),
        params: { $ref: '#/definitions/AgentMessageDeltaNotification' },
      },
    },
    {
      type: 'object',
      required: ['method', 'params'],
      properties: {
        method: lit('item/completed'),
        params: { $ref: '#/definitions/ItemCompletedNotification' },
      },
    },
  ];
  if (includeThreadCompacted) {
    serverOneOf.push({
      type: 'object',
      required: ['method', 'params'],
      properties: {
        method: lit('thread/compacted'),
        params: { $ref: '#/definitions/ContextCompactedNotification' },
      },
    });
  }

  const deltaRequired = includeDeltaItemId
    ? ['threadId', 'turnId', 'itemId', 'delta']
    : ['threadId', 'turnId', 'delta'];

  const serverNotification = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      AgentMessageDeltaNotification: {
        type: 'object',
        required: deltaRequired,
        properties: {
          threadId: { type: 'string' },
          turnId: { type: 'string' },
          itemId: { type: 'string' },
          delta: { type: deltaType },
        },
      },
      ItemCompletedNotification: {
        type: 'object',
        required: ['threadId', 'turnId', 'item'],
        properties: {
          threadId: { type: 'string' },
          turnId: { type: 'string' },
          item: { $ref: '#/definitions/ThreadItem' },
        },
      },
      ThreadItem: { oneOf: threadItemOneOf },
      ContextCompactedNotification: {
        type: 'object',
        required: ['threadId', 'turnId'],
        properties: {
          threadId: { type: 'string' },
          turnId: { type: 'string' },
        },
      },
    },
    oneOf: serverOneOf,
  };

  return { clientRequest, serverNotification };
}

test('rejects unsupported providers and invalid executable paths with sanitized errors', async () => {
  await assert.rejects(
    () => probeCompatibility('unregistered', '/usr/bin/env'),
    /^Error: unsupported_provider$/
  );
  await assert.rejects(() => probeCompatibility('other', '/usr/bin/env'), /^Error: unsupported_provider$/);
  await assert.rejects(() => probeCompatibility('', '/usr/bin/env'), /^Error: unsupported_provider$/);
  await assert.rejects(() => probeCompatibility('codex', 'codex'), /^Error: invalid_executable$/);
  await assert.rejects(() => probeCompatibility('codex', ''), /^Error: invalid_executable$/);
  await assert.rejects(() => probeCompatibility('antigravity', '/tmp/a\0b'), /^Error: invalid_executable$/);
});

test('reports executable_unavailable for missing or directory paths', async (t) => {
  const dir = await makeTempDir(t);
  const missing = await probeCompatibility('codex', path.join(dir, 'nope'));
  assertSanitized(missing);
  assert.equal(missing.ok, false);
  assert.equal(missing.version, '');
  assert.equal(missing.error, 'executable_unavailable');
  assertOnlyBooleans(missing.checks, CODEX_KEYS);

  const asDir = await probeCompatibility('antigravity', dir);
  assertSanitized(asDir);
  assert.equal(asDir.ok, false);
  assert.equal(asDir.error, 'executable_unavailable');
  assertOnlyBooleans(asDir.checks, AGY_KEYS);
});

test('runs child with empty temporary HOME, telemetry disabled, and no credentials', async (t) => {
  const dir = await makeTempDir(t);
  const captureFile = path.join(dir, 'env-report.json');
  const savedEnv = {};
  const injected = {
    OPENAI_API_KEY: 'sk-synthetic',
    CODEX_API_KEY: 'sk-synthetic',
    ANTHROPIC_API_KEY: 'sk-synthetic',
    GOOGLE_API_KEY: 'sk-synthetic',
    GEMINI_API_KEY: 'sk-synthetic',
    T3_TRANSLATE_API_KEY: 'sk-synthetic',
    T3_TRANSLATE_CONFIG: '/tmp/synthetic-config.json',
    HTTP_PROXY: 'http://127.0.0.1:9999',
    HTTPS_PROXY: 'http://127.0.0.1:9999',
    SSH_AUTH_SOCK: '/tmp/synthetic-agent.sock',
  };
  for (const [k, v] of Object.entries(injected)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const bin = await makeScript(
    dir,
    'fake-env-agy',
    `
import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('agy 2.1.0');
  process.exit(0);
}
if (args[0] === 'acp') {
  const report = {
    cwd: process.cwd(),
    home: process.env.HOME,
    homeEntries: fs.readdirSync(process.env.HOME),
    leaked: ${JSON.stringify(Object.keys(injected).filter((k) => !k.endsWith('_PROXY')))}.filter((k) => k in process.env),
    loopbackOnly: ['HTTP_PROXY','HTTPS_PROXY'].every(k=>process.env[k]==='http://127.0.0.1:1'),
    telemetry: {
      DO_NOT_TRACK: process.env.DO_NOT_TRACK,
      NO_UPDATE_NOTIFIER: process.env.NO_UPDATE_NOTIFIER,
      DISABLE_AUTOUPDATER: process.env.DISABLE_AUTOUPDATER,
      DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY,
      AGY_DISABLE_TELEMETRY: process.env.AGY_DISABLE_TELEMETRY,
      AGY_DISABLE_UPDATE_CHECK: process.env.AGY_DISABLE_UPDATE_CHECK,
    },
    methods: [],
  };
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    const msg = JSON.parse(line);
    report.methods.push(msg.method);
    fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(report));
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
          agentInfo: { name: '${SECRET}' },
        },
      }) + '\\n');
    }
  }
}
`
  );

  const res = await probeCompatibility('antigravity', bin);
  assertSanitized(res);
  assert.equal(res.ok, true);
  assert.equal(res.version, '2.1.0');
  assertOnlyBooleans(res.checks, AGY_KEYS);
  assert.deepEqual(res.checks, {
    version: true,
    initialize: true,
    protocolVersion: true,
    capabilities: true,
  });

  const report = JSON.parse(await readFile(captureFile, 'utf8'));
  assert.deepEqual(report.leaked, []);
  assert.equal(report.loopbackOnly, true);
  assert.notEqual(report.home, process.env.HOME);
  assert.deepEqual(report.homeEntries, []);
  assert.notEqual(report.cwd, process.cwd());
  assert.equal(existsSync(report.home), false, 'temporary HOME must be cleaned up');
  assert.equal(report.telemetry.DO_NOT_TRACK, '1');
  assert.equal(report.telemetry.NO_UPDATE_NOTIFIER, '1');
  assert.equal(report.telemetry.DISABLE_AUTOUPDATER, '1');
  assert.equal(report.telemetry.DISABLE_TELEMETRY, '1');
  assert.equal(report.telemetry.AGY_DISABLE_TELEMETRY, '1');
  assert.equal(report.telemetry.AGY_DISABLE_UPDATE_CHECK, '1');
  assert.deepEqual(report.methods, ['initialize']);
});

test('codex synthetic schema checks cover full, partial, const, and incompatible contracts', async (t) => {
  const dir = await makeTempDir(t);
  const makeFakeCodex = (name, schemaSpec, versionOut = 'codex-cli 1.2.3-rc.1') =>
    makeScript(
      dir,
      name,
      `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(${JSON.stringify(`${versionOut} ${SECRET}`)});
  console.error(${JSON.stringify(SECRET)});
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'generate-json-schema') {
  const outIdx = args.indexOf('--out');
  const outDir = args[outIdx + 1];
  fs.mkdirSync(outDir, { recursive: true });
  const spec = ${JSON.stringify(schemaSpec)};
  fs.writeFileSync(path.join(outDir, 'ClientRequest.json'), JSON.stringify(spec.clientRequest));
  fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), JSON.stringify(spec.serverNotification));
  process.exit(0);
}
process.exit(2);
`
    );

  // Full pass
  const fullBin = await makeFakeCodex('codex-full', makeCodexSchemas());
  const full = await probeCompatibility('codex', fullBin);
  assertSanitized(full);
  assert.equal(full.ok, true);
  assert.equal(full.version, '1.2.3-rc.1');
  assertOnlyBooleans(full.checks, CODEX_KEYS);
  assert.deepEqual(full.checks, {
    version: true,
    schemaGenerated: true,
    turnStart: true,
    turnSteer: true,
    textInput: true,
    agentMessageDelta: true,
    agentMessageCompleted: true,
    contextCompaction: true,
    threadCompacted: true,
    compaction: true,
  });

  // contextCompaction only with const + required status enum allowing completed
  const modernBin = await makeFakeCodex(
    'codex-modern',
    makeCodexSchemas({
      includeThreadCompacted: false,
      useConst: true,
      compactionStatus: { enum: ['inProgress', 'completed'], type: 'string' },
    })
  );
  const modern = await probeCompatibility('codex', modernBin);
  assertSanitized(modern);
  assert.equal(modern.ok, true);
  assert.equal(modern.checks.contextCompaction, true);
  assert.equal(modern.checks.threadCompacted, false);
  assert.equal(modern.checks.compaction, true);

  // legacy thread/compacted only
  const legacyBin = await makeFakeCodex(
    'codex-legacy',
    makeCodexSchemas({ includeContextCompaction: false, includeThreadCompacted: true })
  );
  const legacy = await probeCompatibility('codex', legacyBin);
  assertSanitized(legacy);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.checks.contextCompaction, false);
  assert.equal(legacy.checks.threadCompacted, true);
  assert.equal(legacy.checks.compaction, true);

  // Missing turn/steer
  const noSteerBin = await makeFakeCodex('codex-no-steer', makeCodexSchemas({ includeSteer: false }));
  const noSteer = await probeCompatibility('codex', noSteerBin);
  assertSanitized(noSteer);
  assert.equal(noSteer.ok, false);
  assert.equal(noSteer.error, 'incompatible');
  assert.equal(noSteer.checks.turnSteer, false);
  assert.equal(noSteer.checks.textInput, false);

  // Missing text input variant
  const noTextBin = await makeFakeCodex('codex-no-text', makeCodexSchemas({ includeText: false }));
  const noText = await probeCompatibility('codex', noTextBin);
  assertSanitized(noText);
  assert.equal(noText.ok, false);
  assert.equal(noText.checks.turnStart, true);
  assert.equal(noText.checks.turnSteer, true);
  assert.equal(noText.checks.textInput, false);

  // Missing delta itemId
  const badDeltaBin = await makeFakeCodex('codex-bad-delta', makeCodexSchemas({ includeDeltaItemId: false }));
  const badDelta = await probeCompatibility('codex', badDeltaBin);
  assertSanitized(badDelta);
  assert.equal(badDelta.ok, false);
  assert.equal(badDelta.checks.agentMessageDelta, false);

  // Non-string delta
  const nullDeltaBin = await makeFakeCodex('codex-null-delta', makeCodexSchemas({ deltaType: 'object' }));
  const nullDelta = await probeCompatibility('codex', nullDeltaBin);
  assertSanitized(nullDelta);
  assert.equal(nullDelta.ok, false);
  assert.equal(nullDelta.checks.agentMessageDelta, false);

  // Missing agentMessage + all compaction
  const brokenOutBin = await makeFakeCodex(
    'codex-broken-out',
    makeCodexSchemas({
      includeAgentMessage: false,
      includeContextCompaction: false,
      includeThreadCompacted: false,
    })
  );
  const brokenOut = await probeCompatibility('codex', brokenOutBin);
  assertSanitized(brokenOut);
  assert.equal(brokenOut.ok, false);
  assert.equal(brokenOut.checks.agentMessageCompleted, false);
  assert.equal(brokenOut.checks.compaction, false);
});

test('codex handles schema errors, symlinks, unparseable version, exit errors, and timeouts', async (t) => {
  const dir = await makeTempDir(t);

  // Symlinked schema file rejected
  const outside = path.join(dir, 'outside.json');
  await writeFile(outside, JSON.stringify(makeCodexSchemas().clientRequest), 'utf8');
  const symlinkBin = await makeScript(
    dir,
    'codex-symlink',
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.5.0'); process.exit(0); }
const outDir = args[args.indexOf('--out') + 1];
fs.mkdirSync(outDir, { recursive: true });
fs.symlinkSync(${JSON.stringify(outside)}, path.join(outDir, 'ClientRequest.json'));
fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), '{}');
`
  );
  const symRes = await probeCompatibility('codex', symlinkBin);
  assertSanitized(symRes);
  assert.equal(symRes.ok, false);
  assert.equal(symRes.error, 'schema_missing');

  // Invalid JSON schema
  const badJsonBin = await makeScript(
    dir,
    'codex-bad-json',
    `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.5.0'); process.exit(0); }
const outDir = args[args.indexOf('--out') + 1];
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'ClientRequest.json'), '{not-json ${SECRET}');
fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), '{}');
`
  );
  const badJsonRes = await probeCompatibility('codex', badJsonBin);
  assertSanitized(badJsonRes);
  assert.equal(badJsonRes.ok, false);
  assert.equal(badJsonRes.error, 'schema_invalid');

  // Non-zero exit with secret output
  const failBin = await makeScript(
    dir,
    'codex-fail',
    `
if (process.argv[2] === '--version') { console.log('0.5.0'); process.exit(0); }
console.log('${SECRET}');
console.error('${SECRET}');
process.exit(1);
`
  );
  const failRes = await probeCompatibility('codex', failBin);
  assertSanitized(failRes);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.version, '0.5.0');
  assert.equal(failRes.error, 'exit_error');

  // Unparseable version still completes schema check and flags version_unavailable
  const badVerBin = await makeScript(
    dir,
    'codex-bad-ver',
    `
import fs from 'node:fs';
import path from 'node:path';
if (process.argv[2] === '--version') { console.log('${SECRET} dev-build'); process.exit(0); }
const outDir = process.argv[process.argv.indexOf('--out') + 1];
fs.mkdirSync(outDir, { recursive: true });
const spec = ${JSON.stringify(makeCodexSchemas())};
fs.writeFileSync(path.join(outDir, 'ClientRequest.json'), JSON.stringify(spec.clientRequest));
fs.writeFileSync(path.join(outDir, 'ServerNotification.json'), JSON.stringify(spec.serverNotification));
`
  );
  const badVerRes = await probeCompatibility('codex', badVerBin);
  assertSanitized(badVerRes);
  assert.equal(badVerRes.ok, false);
  assert.equal(badVerRes.version, '');
  assert.equal(badVerRes.checks.version, false);
  assert.equal(badVerRes.checks.schemaGenerated, true);
  assert.equal(badVerRes.error, 'version_unavailable');

  // Timeout on generate-json-schema
  const slowBin = await makeScript(
    dir,
    'codex-slow',
    `
if (process.argv[2] === '--version') { console.log('0.5.0'); process.exit(0); }
setTimeout(() => {}, 30000);
`
  );
  const slowRes = await probeCompatibility('codex', slowBin, { timeoutMs: 1000 });
  assertSanitized(slowRes);
  assert.equal(slowRes.ok, false);
  assert.equal(slowRes.version, '0.5.0');
  assert.equal(slowRes.error, 'timeout');

  // Timeout on --version itself
  const slowVerBin = await makeScript(dir, 'codex-slow-ver', `setTimeout(() => {}, 30000);`);
  const slowVerRes = await probeCompatibility('codex', slowVerBin, { timeoutMs: 120 });
  assertSanitized(slowVerRes);
  assert.equal(slowVerRes.ok, false);
  assert.equal(slowVerRes.version, '');
  assert.equal(slowVerRes.error, 'timeout');
});

test('antigravity handles v2, unsupported version, bad caps, JSON-RPC errors, malformed output, overflow, and timeout', async (t) => {
  const dir = await makeTempDir(t);
  const makeAgy = (name, onInitBody) =>
    makeScript(
      dir,
      name,
      `
import readline from 'node:readline';
if (process.argv[2] === '--version') { console.log('agy 3.4.5'); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  const msg = JSON.parse(line);
  if (msg.method !== 'initialize') process.exit(99);
  ${onInitBody}
}
`
    );

  // ACP v2 + benign notification beforehand
  const v2Bin = await makeAgy(
    'agy-v2',
    `
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notify/ready', params: { note: '${SECRET}' } }) + '\\n');
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0',
  id: msg.id,
  result: { protocolVersion: 2, agentCapabilities: { loadSession: false, promptCapabilities: {} } },
}) + '\\n');
`
  );
  const v2Res = await probeCompatibility('antigravity', v2Bin);
  assertSanitized(v2Res);
  assert.equal(v2Res.ok, true);
  assert.equal(v2Res.version, '3.4.5');
  assertOnlyBooleans(v2Res.checks, AGY_KEYS);

  // Unsupported protocolVersion 3
  const v3Bin = await makeAgy(
    'agy-v3',
    `
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0',
  id: msg.id,
  result: { protocolVersion: 3, agentCapabilities: {} },
}) + '\\n');
`
  );
  const v3Res = await probeCompatibility('antigravity', v3Bin);
  assertSanitized(v3Res);
  assert.equal(v3Res.ok, false);
  assert.equal(v3Res.checks.initialize, true);
  assert.equal(v3Res.checks.protocolVersion, false);
  assert.equal(v3Res.checks.capabilities, true);
  assert.equal(v3Res.error, 'incompatible');

  // Bad capabilities shape
  const badCapsBin = await makeAgy(
    'agy-bad-caps',
    `
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0',
  id: msg.id,
  result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: 'nope' } },
}) + '\\n');
`
  );
  const badCapsRes = await probeCompatibility('antigravity', badCapsBin);
  assertSanitized(badCapsRes);
  assert.equal(badCapsRes.ok, false);
  assert.equal(badCapsRes.checks.capabilities, false);
  assert.equal(badCapsRes.error, 'incompatible');

  // JSON-RPC error with secret
  const rpcErrBin = await makeAgy(
    'agy-rpc-err',
    `
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0',
  id: msg.id,
  error: { code: -32000, message: '${SECRET}' },
}) + '\\n');
`
  );
  const rpcErrRes = await probeCompatibility('antigravity', rpcErrBin);
  assertSanitized(rpcErrRes);
  assert.equal(rpcErrRes.ok, false);
  assert.equal(rpcErrRes.checks.initialize, false);
  assert.equal(rpcErrRes.error, 'protocol_error');

  // Malformed stdout with secret
  const badOutBin = await makeAgy('agy-bad-out', `process.stdout.write('not-json ${SECRET}\\n');`);
  const badOutRes = await probeCompatibility('antigravity', badOutBin);
  assertSanitized(badOutRes);
  assert.equal(badOutRes.ok, false);
  assert.equal(badOutRes.error, 'invalid_output');

  // Oversized stdout
  const bigOutBin = await makeAgy('agy-big-out', `process.stdout.write('x'.repeat(300 * 1024));`);
  const bigOutRes = await probeCompatibility('antigravity', bigOutBin);
  assertSanitized(bigOutRes);
  assert.equal(bigOutRes.ok, false);
  assert.equal(bigOutRes.error, 'output_too_large');

  // Timeout
  const hangBin = await makeAgy('agy-hang', `setTimeout(() => {}, 30000);`);
  const hangRes = await probeCompatibility('antigravity', hangBin, { timeoutMs: 120 });
  assertSanitized(hangRes);
  assert.equal(hangRes.ok, false);
  assert.equal(hangRes.error, 'timeout');
});

test('version output overflow is rejected cleanly', async (t) => {
  const dir = await makeTempDir(t);
  const bigVerBin = await makeScript(
    dir,
    'big-ver',
    `process.stdout.write('${SECRET}' + 'a'.repeat(80 * 1024));`
  );
  const res = await probeCompatibility('codex', bigVerBin);
  assertSanitized(res);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'output_too_large');
});

test('real local codex CLI schema passes offline compatibility probe if installed', async () => {
  let codexPath = '';
  try {
    const { stdout } = await execFileAsync('which', ['codex']);
    codexPath = stdout.trim();
  } catch {
    return;
  }
  if (!codexPath) return;

  const before = new Set(await readdir(tmpdir()));
  const res = await probeCompatibility('codex', codexPath);
  const after = new Set(await readdir(tmpdir()));
  const leaked = [...after].filter((name) => name.startsWith('t3-translate-compat-') && !before.has(name));

  assertSanitized(res);
  assertOnlyBooleans(res.checks, CODEX_KEYS);
  assert.deepEqual(leaked, [], 'probe must remove its temporary directory');
  assert.equal(res.ok, true, `unexpected codex probe failure: ${JSON.stringify(res)}`);
  assert.match(res.version, /^\d+\.\d+\.\d+/);
});
