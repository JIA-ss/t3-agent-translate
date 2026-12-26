import { spawn } from 'node:child_process';
import { access, constants, lstat, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { usesWindowsCommandShell, windowsShellInputIsSafe } from './process.mjs';

const PROVIDERS = new Set(['codex', 'antigravity', 'claude']);
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 250;
const MAX_VERSION_BYTES = 64 * 1024;
const MAX_ACP_BYTES = 256 * 1024;
const MAX_ACP_LINES = 64;
const MAX_SCHEMA_BYTES = 16 * 1024 * 1024;
const VERSION_RE = /\b(\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?)\b/;
const CLEAN_VERSION_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?$/;
const SUPPORTED_ACP_VERSIONS = new Set([1, 2]);
const UTF8 = new TextDecoder('utf8', { fatal: true });

function emptyChecks(provider) {
  if (provider === 'claude')
    return {
      version: false,
      streamInput: false,
      streamOutput: false,
      partialMessages: false,
      promptSuggestions: false,
    };
  if (provider === 'codex') {
    return {
      version: false,
      schemaGenerated: false,
      turnStart: false,
      turnSteer: false,
      textInput: false,
      agentMessageDelta: false,
      agentMessageCompleted: false,
      contextCompaction: false,
      threadCompacted: false,
      compaction: false,
    };
  }
  return {
    version: false,
    initialize: false,
    protocolVersion: false,
    capabilities: false,
  };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampTimeout(options) {
  const raw = options?.timeoutMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(raw)));
}

function buildProbeEnv(homeDir, tempDir) {
  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    XDG_STATE_HOME: path.join(homeDir, '.local', 'state'),
    CODEX_HOME: path.join(homeDir, '.codex'),
    NO_COLOR: '1',
    TERM: 'dumb',
    CI: '1',
    DO_NOT_TRACK: '1',
    NO_UPDATE_NOTIFIER: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    TELEMETRY_DISABLED: '1',
    CHECKPOINT_DISABLE: '1',
    CODEX_DISABLE_UPDATE_CHECK: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: 'localhost,127.0.0.1',
    AGY_DISABLE_TELEMETRY: '1',
    AGY_DISABLE_UPDATE_CHECK: '1',
  };
  const allow =
    process.platform === 'win32' ? ['PATH', 'PATHEXT', 'SYSTEMROOT', 'COMSPEC', 'WINDIR'] : ['PATH'];
  for (const key of allow) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      env[key] = process.env[key];
    }
  }
  return env;
}

function killGroup(child, signal) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      /* Process group may have already exited. */
    }
  }
  try {
    child.kill(signal);
  } catch {
    /* Already exited. */
  }
}

async function stopChild(child, closed) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  killGroup(child, 'SIGTERM');
  let grace;
  const force = new Promise((resolve) => {
    grace = setTimeout(() => {
      killGroup(child, 'SIGKILL');
      resolve();
    }, KILL_GRACE_MS);
    grace.unref();
  });
  await Promise.race([closed.catch(() => {}), force]);
  clearTimeout(grace);
  // Bounded wait after SIGKILL so a stuck child cannot hang the probe.
  let finalWait;
  await Promise.race([
    closed.catch(() => {}),
    new Promise((resolve) => {
      finalWait = setTimeout(resolve, KILL_GRACE_MS);
      finalWait.unref();
    }),
  ]);
  clearTimeout(finalWait);
}

function spawnIsolated(executable, args, { env, cwd }) {
  const shell = usesWindowsCommandShell(executable);
  const child = spawn(executable, args, {
    cwd,
    env,
    shell,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise((resolve) => {
    let settled = false;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    child.once('error', () => done({ code: null, signal: null, spawnError: true }));
    child.once('close', (code, signal) => done({ code, signal, spawnError: false }));
  });
  return { child, closed };
}

async function runBuffered(executable, args, { env, cwd, timeoutMs, maxStdoutBytes }) {
  const { child, closed } = spawnIsolated(executable, args, { env, cwd });
  const stdoutChunks = [];
  const stderrChunks = [];
  let stdoutSize = 0;
  let stderrSize = 0;
  let overflow = false;
  let timedOut = false;

  child.stdin.on('error', () => {});
  child.stdin.end();
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});

  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child, 'SIGTERM');
  }, timeoutMs);
  timer.unref();

  if (maxStdoutBytes > 0) {
    child.stdout.on('data', (chunk) => {
      stdoutSize += chunk.length;
      if (stdoutSize > maxStdoutBytes) {
        overflow = true;
        killGroup(child, 'SIGTERM');
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      // Only keep a bounded window in case a CLI prints --version to stderr.
      if (stderrSize >= maxStdoutBytes) return;
      const room = maxStdoutBytes - stderrSize;
      stderrChunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      stderrSize += Math.min(chunk.length, room);
    });
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }

  let killTimer;
  const onStopWatch = new Promise((resolve) => {
    const check = setInterval(() => {
      if (timedOut || overflow) {
        clearInterval(check);
        killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS);
        killTimer.unref();
        resolve();
      }
    }, 25);
    check.unref();
    closed.finally(() => {
      clearInterval(check);
      resolve();
    });
  });

  const outcome = await closed;
  clearTimeout(timer);
  clearTimeout(killTimer);
  await onStopWatch;

  const stdout =
    maxStdoutBytes > 0 ? Buffer.concat(stdoutChunks, Math.min(stdoutSize, maxStdoutBytes)) : null;
  const stderr = maxStdoutBytes > 0 ? Buffer.concat(stderrChunks, stderrSize) : null;
  return {
    code: outcome.code,
    signal: outcome.signal,
    spawnError: outcome.spawnError,
    timedOut,
    overflow,
    stdout,
    stderr,
  };
}

function extractCleanVersion(buffer) {
  if (!buffer || buffer.length === 0) return '';
  let text;
  try {
    text = UTF8.decode(buffer);
  } catch {
    return '';
  }
  const match = VERSION_RE.exec(text);
  if (!match) return '';
  const candidate = match[1];
  return CLEAN_VERSION_RE.test(candidate) ? candidate : '';
}

async function probeVersion(executable, context) {
  const result = await runBuffered(executable, ['--version'], {
    env: context.env,
    cwd: context.cwd,
    timeoutMs: context.timeoutMs,
    maxStdoutBytes: MAX_VERSION_BYTES,
  });
  if (result.spawnError) return { ok: false, version: '', error: 'spawn_failed' };
  if (result.timedOut) return { ok: false, version: '', error: 'timeout' };
  if (result.overflow) return { ok: false, version: '', error: 'output_too_large' };
  if (result.code !== 0 || result.signal !== null) return { ok: false, version: '', error: 'exit_error' };
  const version = extractCleanVersion(result.stdout) || extractCleanVersion(result.stderr);
  return version ? { ok: true, version } : { ok: false, version: '', error: 'version_unavailable' };
}

function decodePointerSegment(segment) {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveRef(node, root, seen = new Set()) {
  let current = node;
  while (isPlainObject(current) && typeof current.$ref === 'string') {
    const ref = current.$ref;
    if (!ref.startsWith('#/') || seen.has(ref)) return undefined;
    seen.add(ref);
    const parts = ref.slice(2).split('/').map(decodePointerSegment);
    let target = root;
    for (const part of parts) {
      if (!isPlainObject(target) || !Object.hasOwn(target, part)) return undefined;
      target = target[part];
    }
    current = target;
  }
  return isPlainObject(current) ? current : undefined;
}

function collectObjectVariants(schema, root, seen = new Set(), out = []) {
  const resolved = resolveRef(schema, root, new Set(seen));
  if (!resolved) return out;
  const refId = isPlainObject(schema) && typeof schema.$ref === 'string' ? schema.$ref : undefined;
  if (refId) {
    if (seen.has(refId)) return out;
    seen = new Set(seen);
    seen.add(refId);
  }
  if (isPlainObject(resolved.properties)) out.push(resolved);
  for (const key of ['oneOf', 'anyOf']) {
    if (Array.isArray(resolved[key])) {
      for (const branch of resolved[key]) {
        collectObjectVariants(branch, root, seen, out);
      }
    }
  }
  return out;
}

function matchesLiteral(schema, root, expected) {
  const resolved = resolveRef(schema, root);
  if (!resolved) return false;
  if (resolved.const === expected) return true;
  if (Array.isArray(resolved.enum) && resolved.enum.length === 1 && resolved.enum[0] === expected) {
    return true;
  }
  return false;
}

function allowsLiteral(schema, root, expected) {
  const resolved = resolveRef(schema, root);
  if (!resolved) return false;
  if (resolved.const === expected) return true;
  if (Array.isArray(resolved.enum) && resolved.enum.includes(expected)) return true;
  for (const key of ['oneOf', 'anyOf']) {
    if (Array.isArray(resolved[key]) && resolved[key].some((b) => allowsLiteral(b, root, expected))) {
      return true;
    }
  }
  return false;
}

function hasRequired(schema, name) {
  return Array.isArray(schema?.required) && schema.required.includes(name);
}

function hasStringProp(schema, root, name, required = true) {
  if (required && !hasRequired(schema, name)) return false;
  const prop = resolveRef(schema?.properties?.[name], root);
  return prop?.type === 'string';
}

function findMethodParams(doc, methodName) {
  const variants = collectObjectVariants(doc, doc);
  for (const variant of variants) {
    if (!matchesLiteral(variant.properties?.method, doc, methodName)) continue;
    const params = resolveRef(variant.properties?.params, doc);
    if (params) return params;
  }
  return undefined;
}

function checkTurnMethod(clientRequestDoc, methodName) {
  const params = findMethodParams(clientRequestDoc, methodName);
  if (!params) return { ok: false, inputItems: undefined };
  if (!hasStringProp(params, clientRequestDoc, 'threadId', true)) {
    return { ok: false, inputItems: undefined };
  }
  if (!hasRequired(params, 'input')) return { ok: false, inputItems: undefined };
  const input = resolveRef(params.properties?.input, clientRequestDoc);
  if (input?.type !== 'array' || !isPlainObject(input.items)) {
    return { ok: false, inputItems: undefined };
  }
  return { ok: true, inputItems: input.items };
}

function checkTextInputVariant(itemsSchema, root) {
  const variants = collectObjectVariants(itemsSchema, root);
  return variants.some((variant) => {
    if (!matchesLiteral(variant.properties?.type, root, 'text')) return false;
    if (!hasStringProp(variant, root, 'text', true)) return false;
    for (const elemField of ['text_elements', 'textElements']) {
      if (hasRequired(variant, elemField)) {
        const elemSchema = resolveRef(variant.properties?.[elemField], root);
        if (elemSchema?.type !== 'array') return false;
      }
    }
    return true;
  });
}

function checkCodexSchemaDocs(clientRequest, serverNotification) {
  const start = checkTurnMethod(clientRequest, 'turn/start');
  const steer = checkTurnMethod(clientRequest, 'turn/steer');
  const textInput =
    start.ok &&
    steer.ok &&
    checkTextInputVariant(start.inputItems, clientRequest) &&
    checkTextInputVariant(steer.inputItems, clientRequest);

  const deltaParams = findMethodParams(serverNotification, 'item/agentMessage/delta');
  const agentMessageDelta =
    Boolean(deltaParams) &&
    hasStringProp(deltaParams, serverNotification, 'threadId', true) &&
    hasStringProp(deltaParams, serverNotification, 'turnId', true) &&
    hasStringProp(deltaParams, serverNotification, 'itemId', true) &&
    hasStringProp(deltaParams, serverNotification, 'delta', true);

  const itemCompletedParams = findMethodParams(serverNotification, 'item/completed');
  const itemCompletedBase =
    Boolean(itemCompletedParams) &&
    hasStringProp(itemCompletedParams, serverNotification, 'threadId', true) &&
    hasStringProp(itemCompletedParams, serverNotification, 'turnId', true) &&
    hasRequired(itemCompletedParams, 'item');

  const itemVariants = itemCompletedBase
    ? collectObjectVariants(itemCompletedParams.properties?.item, serverNotification)
    : [];

  const agentMessageCompleted = itemVariants.some(
    (variant) =>
      matchesLiteral(variant.properties?.type, serverNotification, 'agentMessage') &&
      hasStringProp(variant, serverNotification, 'id', true) &&
      hasStringProp(variant, serverNotification, 'text', true)
  );

  const contextCompaction = itemVariants.some((variant) => {
    if (!matchesLiteral(variant.properties?.type, serverNotification, 'contextCompaction')) return false;
    if (!hasStringProp(variant, serverNotification, 'id', true)) return false;
    if (hasRequired(variant, 'status')) {
      return allowsLiteral(variant.properties?.status, serverNotification, 'completed');
    }
    return true;
  });

  const compactedParams = findMethodParams(serverNotification, 'thread/compacted');
  const threadCompacted =
    Boolean(compactedParams) &&
    hasStringProp(compactedParams, serverNotification, 'threadId', true) &&
    hasStringProp(compactedParams, serverNotification, 'turnId', true);

  return {
    turnStart: start.ok,
    turnSteer: steer.ok,
    textInput,
    agentMessageDelta,
    agentMessageCompleted,
    contextCompaction,
    threadCompacted,
    compaction: contextCompaction || threadCompacted,
  };
}

async function readSchemaFile(schemaDir, fileName) {
  const fullPath = path.join(schemaDir, fileName);
  let info;
  try {
    info = await lstat(fullPath);
  } catch {
    return { error: 'schema_missing' };
  }
  if (!info.isFile() || info.isSymbolicLink()) return { error: 'schema_missing' };
  if (info.size > MAX_SCHEMA_BYTES) return { error: 'schema_invalid' };
  let raw;
  try {
    raw = await readFile(fullPath, 'utf8');
  } catch {
    return { error: 'schema_missing' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'schema_invalid' };
  }
  if (!isPlainObject(parsed)) return { error: 'schema_invalid' };
  return { doc: parsed };
}

async function probeCodex(executable, context) {
  const checks = emptyChecks('codex');
  const ver = await probeVersion(executable, context);
  checks.version = ver.ok;
  if (!ver.ok && ver.error !== 'version_unavailable') {
    return { ok: false, version: '', checks, error: ver.error };
  }

  const schemaDir = path.join(context.rootDir, 'schema');
  const gen = await runBuffered(executable, ['app-server', 'generate-json-schema', '--out', schemaDir], {
    env: context.env,
    cwd: context.cwd,
    timeoutMs: context.timeoutMs,
    maxStdoutBytes: 0,
  });
  if (gen.spawnError) return { ok: false, version: ver.version, checks, error: 'spawn_failed' };
  if (gen.timedOut) return { ok: false, version: ver.version, checks, error: 'timeout' };
  if (gen.code !== 0 || gen.signal !== null) {
    return { ok: false, version: ver.version, checks, error: 'exit_error' };
  }

  const clientReq = await readSchemaFile(schemaDir, 'ClientRequest.json');
  if (clientReq.error) return { ok: false, version: ver.version, checks, error: clientReq.error };
  const serverNotif = await readSchemaFile(schemaDir, 'ServerNotification.json');
  if (serverNotif.error) return { ok: false, version: ver.version, checks, error: serverNotif.error };

  checks.schemaGenerated = true;
  Object.assign(checks, checkCodexSchemaDocs(clientReq.doc, serverNotif.doc));

  const ok =
    checks.version &&
    checks.schemaGenerated &&
    checks.turnStart &&
    checks.turnSteer &&
    checks.textInput &&
    checks.agentMessageDelta &&
    checks.agentMessageCompleted &&
    checks.compaction;

  if (ok) return { ok: true, version: ver.version, checks };
  return {
    ok: false,
    version: ver.version,
    checks,
    error: checks.version ? 'incompatible' : 'version_unavailable',
  };
}

function validateAcpInitializeResult(result) {
  const protocolVersion =
    Number.isInteger(result.protocolVersion) && SUPPORTED_ACP_VERSIONS.has(result.protocolVersion);
  const caps = result.agentCapabilities;
  const capabilities =
    isPlainObject(caps) &&
    (caps.loadSession === undefined || typeof caps.loadSession === 'boolean') &&
    (caps.promptCapabilities === undefined || isPlainObject(caps.promptCapabilities));
  return { protocolVersion, capabilities };
}

async function runAcpInitialize(executable, context) {
  const { child, closed } = spawnIsolated(executable, ['acp'], {
    env: context.env,
    cwd: context.cwd,
  });

  const outcome = await new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    let lineCount = 0;
    let pending = Buffer.alloc(0);

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => finish({ error: 'timeout' }), context.timeoutMs);
    timer.unref();

    child.stdin.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stderr.resume();
    child.stdout.on('error', () => finish({ error: 'invalid_output' }));

    const handleLine = (rawLine) => {
      if (settled) return;
      lineCount += 1;
      if (lineCount > MAX_ACP_LINES) {
        finish({ error: 'output_too_large' });
        return;
      }
      let text;
      try {
        text = UTF8.decode(rawLine);
      } catch {
        finish({ error: 'invalid_output' });
        return;
      }
      if (!text.trim()) return;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        finish({ error: 'invalid_output' });
        return;
      }
      if (!isPlainObject(msg)) {
        finish({ error: 'invalid_output' });
        return;
      }
      if (msg.id === undefined) {
        // Ignore benign notifications emitted before the initialize reply.
        return;
      }
      if (msg.jsonrpc !== '2.0' || msg.id !== 1) {
        finish({ error: 'protocol_error' });
        return;
      }
      if (msg.error !== undefined) {
        finish({ error: 'protocol_error' });
        return;
      }
      if (!isPlainObject(msg.result)) {
        finish({ error: 'invalid_output' });
        return;
      }
      finish({ result: msg.result });
    };

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_ACP_BYTES) {
        finish({ error: 'output_too_large' });
        return;
      }
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let newlineIndex;
      while ((newlineIndex = pending.indexOf(10)) !== -1) {
        const line = pending.subarray(0, newlineIndex);
        pending = pending.subarray(newlineIndex + 1);
        handleLine(line);
        if (settled) return;
      }
    });

    closed.then((exit) => {
      if (settled) return;
      if (exit.spawnError) {
        finish({ error: 'spawn_failed' });
        return;
      }
      if (pending.length > 0) {
        handleLine(pending);
        if (settled) return;
      }
      finish({ error: exit.code !== 0 || exit.signal !== null ? 'exit_error' : 'invalid_output' });
    });

    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 't3-agent-translate-compat', version: '0.0.0' },
      },
    };
    try {
      child.stdin.write(JSON.stringify(request) + '\n');
    } catch {
      finish({ error: 'spawn_failed' });
    }
  });

  try {
    child.stdin.end();
  } catch {
    /* Already closed. */
  }
  await stopChild(child, closed);
  return outcome;
}

async function probeAntigravity(executable, context) {
  const checks = emptyChecks('antigravity');
  const ver = await probeVersion(executable, context);
  checks.version = ver.ok;
  if (!ver.ok && ver.error !== 'version_unavailable') {
    return { ok: false, version: '', checks, error: ver.error };
  }

  const init = await runAcpInitialize(executable, context);
  if (init.error) {
    return { ok: false, version: ver.version, checks, error: init.error };
  }

  checks.initialize = true;
  const validated = validateAcpInitializeResult(init.result);
  checks.protocolVersion = validated.protocolVersion;
  checks.capabilities = validated.capabilities;

  const ok = checks.version && checks.initialize && checks.protocolVersion && checks.capabilities;
  if (ok) return { ok: true, version: ver.version, checks };
  return {
    ok: false,
    version: ver.version,
    checks,
    error: checks.version ? 'incompatible' : 'version_unavailable',
  };
}

async function probeClaude(executable, context) {
  const checks = emptyChecks('claude');
  const ver = await probeVersion(executable, context);
  if (!ver.ok) return { ok: false, version: '', checks, error: ver.error };
  checks.version = true;
  const help = await runBuffered(executable, ['--help'], { ...context, maxStdoutBytes: 128 * 1024 });
  const text = help.code === 0 && !help.overflow && !help.timedOut ? help.stdout.toString('utf8') : '';
  checks.streamInput = /--input-format[\s\S]{0,450}stream-json/.test(text);
  checks.streamOutput = /--output-format[\s\S]{0,450}stream-json/.test(text);
  checks.partialMessages = text.includes('--include-partial-messages');
  checks.promptSuggestions = text.includes('--prompt-suggestions');
  const ok = Object.values(checks).every(Boolean);
  return { ok, version: ver.version, checks, ...(ok ? {} : { error: 'incompatible' }) };
}

async function checkExecutable(executable) {
  if (usesWindowsCommandShell(executable) && !windowsShellInputIsSafe(executable)) return false;
  try {
    const info = await stat(executable);
    if (!info.isFile()) return false;
    await access(executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function probeCompatibility(provider, executable, options) {
  if (!PROVIDERS.has(provider)) {
    throw new Error('unsupported_provider');
  }
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || executable.includes('\0')) {
    throw new Error('invalid_executable');
  }
  if (!(await checkExecutable(executable))) {
    return {
      ok: false,
      version: '',
      checks: emptyChecks(provider),
      error: 'executable_unavailable',
    };
  }

  const rootDir = await mkdtemp(path.join(tmpdir(), 't3-translate-compat-'));
  try {
    const homeDir = path.join(rootDir, 'home');
    const tempDir = path.join(rootDir, 'tmp');
    await mkdir(homeDir, { mode: 0o700 });
    await mkdir(tempDir, { mode: 0o700 });
    const context = {
      rootDir,
      cwd: rootDir,
      env: buildProbeEnv(homeDir, tempDir),
      timeoutMs: clampTimeout(options),
    };
    if (provider === 'claude') return await probeClaude(executable, context);
    return provider === 'codex'
      ? await probeCodex(executable, context)
      : await probeAntigravity(executable, context);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}
