import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createAdapter } from '../src/launch.mjs';
import { openUsage, usageReport } from '../src/usage.mjs';

const usageModuleUrl = new URL('../src/usage.mjs', import.meta.url).href;

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 't3-usage-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('empty or missing directory returns clean JSON-serializable report without creating files', async (t) => {
  const base = await tempDir(t);
  const missing = join(base, 'not-yet-created');
  const report = usageReport(missing, { input: 2, cacheHit: 0.2, output: 8, currency: 'usd' });
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
  assert.equal(report.estimatedOnly, true);
  assert.equal(report.hasData, false);
  assert.equal(report.currency, 'USD');
  assert.equal(report.totals.requests, 0);
  assert.equal(report.totals.tokens.prompt, null);
  assert.equal(report.totals.tokens.completion, null);
  assert.equal(report.totals.tokens.cacheHit, null);
  assert.equal(report.totals.cost.status, 'empty');
  assert.equal(report.totals.cost.total, null);
  assert.equal(report.rows.length, 0);
  await assert.rejects(lstat(missing), { code: 'ENOENT' });
});

test('never persists conversation text, user info, paths, session IDs, or raw usage', async (t) => {
  const dir = await tempDir(t);
  const store = openUsage(dir);
  t.after(() => store.close());

  store.record({
    provider: 'alice@example.com secret conversation',
    kind: '/Users/alice/private/session-12345',
    ok: true,
    elapsedMs: 120,
    sessionId: 'sess-SUPER-SECRET-UUID',
    user: 'alice@example.com',
    prompt: 'confidential user prompt',
    path: '/Users/alice/secret.txt',
    usage: {
      prompt_tokens: 100,
      completion_tokens: 40,
      prompt_cache_hit_tokens: 25,
      raw_secret: 'raw-usage-sentinel',
      prompt_tokens_details: { cached_tokens: 25, note: 'nested-secret' },
    },
  });
  store.close();

  const report = usageReport(dir);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].provider, 'unknown');
  assert.equal(report.rows[0].kind, 'other');

  const rawDb = await readFile(join(dir, 'usage.sqlite'));
  const serialized = JSON.stringify(report);
  for (const sentinel of [
    'alice@example.com',
    'secret conversation',
    '/Users/alice',
    'session-12345',
    'sess-SUPER-SECRET-UUID',
    'confidential user prompt',
    'raw-usage-sentinel',
    'nested-secret',
  ]) {
    assert.equal(rawDb.includes(sentinel), false, `sqlite leaked ${sentinel}`);
    assert.equal(serialized.includes(sentinel), false, `report leaked ${sentinel}`);
  }
});

test('keeps unknown usage distinct from real zero across prompt, completion, and cache fields', async (t) => {
  const dir = await tempDir(t);
  const store = openUsage(dir);
  store.record({ provider: 'codex', kind: 'input', ok: false, elapsedMs: 50, usage: undefined });
  store.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 70,
    usage: { prompt_tokens: -5, completion_tokens: '10' },
  });
  store.record({
    provider: 'codex',
    kind: 'output',
    ok: true,
    elapsedMs: 80,
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
  store.record({
    provider: 'claude',
    kind: 'verify',
    ok: true,
    elapsedMs: 30,
    usage: { prompt_tokens: 200, prompt_cache_hit_tokens: 0, completion_tokens: 0 },
  });
  store.record({
    provider: 'claude',
    kind: 'summary',
    ok: true,
    elapsedMs: 40,
    usage: { prompt_tokens: 50, prompt_cache_hit_tokens: 999, completion_tokens: 10 },
  });
  store.close();

  const report = usageReport(dir, { input: 2, cacheHit: 0.2, output: 8, currency: 'USD' });
  const inputRow = report.rows.find((r) => r.provider === 'codex' && r.kind === 'input');
  assert.equal(inputRow.requests, 2);
  assert.equal(inputRow.failures, 1);
  assert.equal(inputRow.elapsedMs, 120);
  assert.equal(inputRow.reported.usage, 0);
  assert.equal(inputRow.missing.usage, 2);
  assert.equal(inputRow.tokens.prompt, null);
  assert.equal(inputRow.tokens.completion, null);
  assert.equal(inputRow.tokens.cacheHit, null);
  assert.equal(inputRow.tokens.cacheMiss, null);
  assert.equal(inputRow.cost.status, 'missing_usage');
  assert.equal(inputRow.cost.total, null);

  const outputRow = report.rows.find((r) => r.provider === 'codex' && r.kind === 'output');
  assert.equal(outputRow.tokens.prompt, 100);
  assert.equal(outputRow.tokens.completion, 20);
  assert.equal(outputRow.tokens.cacheHit, null);
  assert.equal(outputRow.tokens.cacheMiss, null);
  assert.equal(outputRow.tokens.unsplitPrompt, 100);
  assert.equal(outputRow.missing.cacheHit, 1);
  assert.equal(outputRow.cost.status, 'estimated_partial');
  assert.equal(outputRow.cost.complete, false);
  assert.equal(outputRow.cost.cacheHitAssumedUncached, true);
  assert.equal(outputRow.cost.estimatedOnly, true);

  const explicitZeroRow = report.rows.find((r) => r.provider === 'claude' && r.kind === 'verify');
  assert.equal(explicitZeroRow.reported.cacheHit, 1);
  assert.equal(explicitZeroRow.missing.cacheHit, 0);
  assert.equal(explicitZeroRow.tokens.cacheHit, 0);
  assert.equal(explicitZeroRow.tokens.cacheMiss, 200);
  assert.equal(explicitZeroRow.tokens.completion, 0);
  assert.equal(explicitZeroRow.cost.status, 'estimated');
  assert.equal(explicitZeroRow.cost.complete, true);
  assert.equal(explicitZeroRow.cost.cacheHitAssumedUncached, false);

  const impossibleCacheRow = report.rows.find((r) => r.provider === 'claude' && r.kind === 'summary');
  assert.equal(impossibleCacheRow.tokens.prompt, 50);
  assert.equal(impossibleCacheRow.tokens.cacheHit, null);
  assert.equal(impossibleCacheRow.tokens.unsplitPrompt, 50);
  assert.equal(impossibleCacheRow.missing.cacheHit, 1);
});

test('aggregates DeepSeek and OpenAI cache formats and computes estimated cost cleanly', async (t) => {
  const dir = await tempDir(t);
  const store = openUsage(dir);
  store.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 100,
    usage: { prompt_tokens: 1_000_000, prompt_cache_hit_tokens: 400_000, completion_tokens: 200_000 },
  });
  store.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 150,
    usage: {
      prompt_tokens: 500_000,
      prompt_tokens_details: { cached_tokens: 200_000 },
      completion_tokens: 100_000,
    },
  });
  store.close();

  const noRates = usageReport(dir);
  assert.equal(noRates.totals.cost.status, 'missing_rates');
  assert.deepEqual(noRates.totals.cost.missingRates, ['input', 'cacheHit', 'output']);
  assert.equal(noRates.totals.cost.total, null);

  const missingCacheRate = usageReport(dir, { input: 2, output: 8, currency: 'CNY' });
  assert.equal(missingCacheRate.totals.cost.status, 'missing_rates');
  assert.deepEqual(missingCacheRate.totals.cost.missingRates, ['cacheHit']);
  assert.equal(missingCacheRate.totals.cost.input, null);
  assert.equal(missingCacheRate.totals.cost.output, 2.4);
  assert.equal(missingCacheRate.totals.cost.total, null);

  const full = usageReport(dir, { input: 2, cacheHit: 0.2, output: 8, currency: 'CNY' });
  assert.equal(full.totals.requests, 2);
  assert.equal(full.totals.failures, 0);
  assert.equal(full.totals.elapsedMs, 250);
  assert.equal(full.totals.tokens.prompt, 1_500_000);
  assert.equal(full.totals.tokens.completion, 300_000);
  assert.equal(full.totals.tokens.cacheHit, 600_000);
  assert.equal(full.totals.tokens.cacheMiss, 900_000);
  assert.equal(full.totals.tokens.unsplitPrompt, 0);
  assert.equal(full.totals.cost.status, 'estimated');
  assert.equal(full.totals.cost.complete, true);
  assert.equal(full.totals.cost.estimatedOnly, true);
  assert.equal(full.totals.cost.currency, 'CNY');
  // input: (900k * 2 + 600k * 0.2) / 1M = 1.92, output: (300k * 8) / 1M = 2.4
  assert.equal(full.totals.cost.input, 1.92);
  assert.equal(full.totals.cost.output, 2.4);
  assert.equal(full.totals.cost.total, 4.32);
  assert.deepEqual(JSON.parse(JSON.stringify(full)), full);
});

test('enforces private absolute directory and file permissions and rejects symlinks', async (t) => {
  const base = await tempDir(t);
  assert.throws(() => openUsage('relative/path'));
  assert.throws(() => usageReport('relative/path'));

  const valid = join(base, 'private');
  const store = openUsage(valid);
  store.record({ provider: 'antigravity', kind: 'output', ok: true, elapsedMs: 10 });
  store.close();
  if (process.platform !== 'win32') {
    assert.equal((await lstat(valid)).mode & 0o077, 0);
    assert.equal((await lstat(join(valid, 'usage.sqlite'))).mode & 0o077, 0);

    const openDir = join(base, 'world-dir');
    const created = openUsage(openDir);
    created.close();
    await chmod(openDir, 0o755);
    assert.throws(() => openUsage(openDir));
    assert.throws(() => usageReport(openDir));

    const openFileDir = join(base, 'world-file');
    const created2 = openUsage(openFileDir);
    created2.close();
    await chmod(join(openFileDir, 'usage.sqlite'), 0o644);
    assert.throws(() => openUsage(openFileDir));
    assert.throws(() => usageReport(openFileDir));
  }

  const realTarget = join(base, 'target.sqlite');
  await writeFile(realTarget, '', { mode: 0o600 });
  const linkDir = join(base, 'link-dir');
  const s = openUsage(linkDir);
  s.close();
  await rm(join(linkDir, 'usage.sqlite'));
  await symlink(realTarget, join(linkDir, 'usage.sqlite'));
  assert.throws(() => openUsage(linkDir));
  assert.throws(() => usageReport(linkDir));

  const dirLink = join(base, 'dir-link');
  await symlink(valid, dirLink);
  assert.throws(() => openUsage(dirLink));
  assert.throws(() => usageReport(dirLink));
});

test('schema initialization waits out a competing writer for longer than 250 ms', async (t) => {
  const dir = await tempDir(t);
  const path = join(dir, 'usage.sqlite');
  await writeFile(path, '', { mode: 0o600 });
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN EXCLUSIVE');
    process.send('locked');
    setTimeout(() => db.close(), 450);
  `, path], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(writer, 'exit');
  const [ready] = await Promise.race([once(writer, 'message'), exited]);
  assert.equal(ready, 'locked');
  const store = openUsage(dir);
  store.record({ provider: 'codex', kind: 'input', ok: true });
  store.close();
  assert.equal((await exited)[0], 0);
  assert.equal(usageReport(dir).totals.requests, 1);
});

test('supports concurrent multi-process updates without losing counts', async (t) => {
  const dir = await tempDir(t);
  const worker = `
    import { openUsage } from ${JSON.stringify(usageModuleUrl)};
    const store = openUsage(process.argv[1]);
    for (let i = 0; i < 20; i++) {
      store.record({
        provider: 'codex',
        kind: 'input',
        ok: i % 5 !== 0,
        elapsedMs: 10,
        usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 40, completion_tokens: 20 },
      });
    }
    store.close();
  `;
  const run = () =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', worker, dir], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`worker exit ${code}: ${stderr}`))
      );
    });
  await Promise.all([run(), run(), run(), run()]);

  const report = usageReport(dir);
  assert.equal(report.totals.requests, 80);
  assert.equal(report.totals.failures, 16);
  assert.equal(report.totals.elapsedMs, 800);
  assert.equal(report.totals.tokens.prompt, 8000);
  assert.equal(report.totals.tokens.cacheHit, 3200);
  assert.equal(report.totals.tokens.cacheMiss, 4800);
  assert.equal(report.totals.tokens.completion, 1600);
});

test('handles malformed partial usage where cache hits appear without prompt_tokens', async (t) => {
  const dir = await tempDir(t);
  const store = openUsage(dir);
  store.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 15,
    usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 40, completion_tokens: 10 },
  });
  store.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 15,
    usage: { prompt_tokens: 100, completion_tokens: 10 },
  });
  store.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 15,
    usage: { prompt_cache_hit_tokens: 50 },
  });
  store.close();

  const report = usageReport(dir, { input: 2, cacheHit: 0.2, output: 8, currency: 'USD' });
  const row = report.rows[0];
  assert.equal(row.requests, 3);
  assert.equal(row.reported.prompt, 2);
  assert.equal(row.reported.completion, 2);
  assert.equal(row.reported.cacheHit, 2);
  assert.equal(row.tokens.prompt, 200);
  assert.equal(row.tokens.cacheHit, 90);
  assert.equal(row.tokens.cacheMiss, 60);
  assert.equal(row.tokens.unsplitPrompt, 100);
  // paired cache hit is 40 (not 90), miss is 60, unsplit is 100 -> (60*2 + 40*0.2 + 100*2)/1M = 0.000328
  assert.equal(row.cost.input, 0.000328);
  assert.equal(row.cost.output, 0.00016);
  assert.equal(row.cost.total, 0.000488);
  assert.equal(row.cost.status, 'estimated_partial');
  assert.equal(row.cost.complete, false);

  const unpairedDir = join(await tempDir(t), 'unpaired');
  const isolated = openUsage(unpairedDir);
  isolated.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 5,
    usage: { prompt_tokens: 100 },
  });
  isolated.record({
    provider: 'codex',
    kind: 'input',
    ok: true,
    elapsedMs: 5,
    usage: { prompt_cache_hit_tokens: 50 },
  });
  isolated.close();
  const unpaired = usageReport(unpairedDir);
  assert.equal(unpaired.rows[0].tokens.cacheMiss, null);
  assert.equal(unpaired.rows[0].tokens.unsplitPrompt, 100);
});

test('usage initialization and recording faults cannot stop a turn', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, 'regular-file');
  await writeFile(file, 'unavailable');
  for (const usageDir of [file, dir]) {
    let calls = 0;
    const a = createAdapter('claude', { usageDir, timeoutMs: 500, modelLanguage: 'en' }, async () => {
      const content = ['Inspect', '已完成'][calls++];
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    });
    t.after(() => a.close());
    if (usageDir === dir) {
      const db = new DatabaseSync(join(dir, 'usage.sqlite'));
      try {
        db.exec('DROP TABLE usage;');
      } finally {
        db.close();
      }
    }
    const input = await a.rewriteInput({ type: 'user', message: { role: 'user', content: '检查' } });
    assert.equal(input.message.content, 'Inspect');
    const output = await a.rewriteOutput({ type: 'result', subtype: 'success', result: 'Done' });
    assert.equal(output.result, '已完成');
    assert.equal(calls, 2);
  }
});

test('old validation aggregates remain readable without recording new ones', async (t) => {
  const dir = await tempDir(t);
  openUsage(dir).close();
  const db = new DatabaseSync(join(dir, 'usage.sqlite'));
  try {
    db.exec(`CREATE TABLE validation(day,provider,kind,reason,action,count);
      INSERT INTO validation VALUES ('2026-12-27','codex','input','number_mismatch','retry',3)`);
  } finally {
    db.close();
  }
  const store = openUsage(dir);
  store.record({ provider: 'codex', kind: 'input', ok: true });
  store.close();
  const report = usageReport(dir);
  assert.equal(report.totals.requests, 1);
  assert.deepEqual(report.validation.map((row) => ({ ...row })), [
    { day: '2026-12-27', provider: 'codex', kind: 'input', reason: 'number_mismatch', action: 'retry', count: 3 },
  ]);
});
