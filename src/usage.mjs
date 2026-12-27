import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';

const filename = 'usage.sqlite';
const providers = new Set(['codex', 'antigravity', 'claude']);
// Keep the historical verify category readable for pre-0.4.4 ledgers.
const kinds = new Set(['input', 'output', 'verify', 'summary', 'suggestion']);
const validationReasons = new Map([
  ['placeholder mismatch', 'placeholder_mismatch'],
  ['lost placeholder', 'lost_placeholder'],
  ['untranslated reply', 'untranslated'],
  ['untranslated input', 'untranslated'],
  ['unsafe output', 'unsafe_output'],
  ['unsafe translation', 'unsafe_output'],
  ['incomplete translation', 'incomplete'],
  ['number mismatch', 'number_mismatch'],
  ['layout mismatch', 'layout_mismatch'],
]);
const safeCurrency = /^[a-z]{3,8}$/i;
const numericFields = [
  'requests',
  'failures',
  'elapsed_ms',
  'usage_reported',
  'prompt_reported',
  'completion_reported',
  'cache_reported',
  'prompt_tokens',
  'completion_tokens',
  'cache_hit_tokens',
  'cache_miss_tokens',
  'unsplit_prompt_tokens',
];

const schema = `
  CREATE TABLE IF NOT EXISTS usage (
    day TEXT NOT NULL,
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    usage_reported INTEGER NOT NULL DEFAULT 0,
    prompt_reported INTEGER NOT NULL DEFAULT 0,
    completion_reported INTEGER NOT NULL DEFAULT 0,
    cache_reported INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
    cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
    unsplit_prompt_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, provider, kind)
  );
  CREATE TABLE IF NOT EXISTS validation (
    day TEXT NOT NULL,
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    action TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (day, provider, kind, reason, action)
  )
`;

const upsertSql = `
  INSERT INTO usage (
    day, provider, kind, requests, failures, elapsed_ms,
    usage_reported, prompt_reported, completion_reported, cache_reported,
    prompt_tokens, completion_tokens, cache_hit_tokens, cache_miss_tokens, unsplit_prompt_tokens
  ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(day, provider, kind) DO UPDATE SET
    requests = requests + 1,
    failures = failures + excluded.failures,
    elapsed_ms = elapsed_ms + excluded.elapsed_ms,
    usage_reported = usage_reported + excluded.usage_reported,
    prompt_reported = prompt_reported + excluded.prompt_reported,
    completion_reported = completion_reported + excluded.completion_reported,
    cache_reported = cache_reported + excluded.cache_reported,
    prompt_tokens = prompt_tokens + excluded.prompt_tokens,
    completion_tokens = completion_tokens + excluded.completion_tokens,
    cache_hit_tokens = cache_hit_tokens + excluded.cache_hit_tokens,
    cache_miss_tokens = cache_miss_tokens + excluded.cache_miss_tokens,
    unsplit_prompt_tokens = unsplit_prompt_tokens + excluded.unsplit_prompt_tokens
`;

function loadSqlite() {
  return createRequire(import.meta.url)('node:sqlite').DatabaseSync;
}

function assertAbsoluteDir(dir) {
  if (typeof dir !== 'string' || !dir || dir.includes('\0') || !isAbsolute(dir)) {
    throw Error('Insecure usage storage');
  }
}

function verify(path, directory = false) {
  const stat = lstatSync(path);
  if (
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))
  ) {
    throw Error('Insecure usage storage');
  }
}

function tokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function rateValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function roundCost(value) {
  return value === 0 ? 0 : Number(value.toPrecision(12));
}

function extractUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return {
      usageReported: 0,
      promptReported: 0,
      completionReported: 0,
      cacheReported: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      unsplitPromptTokens: 0,
    };
  }
  const prompt = tokenCount(usage.prompt_tokens);
  const completion = tokenCount(usage.completion_tokens);
  const rawCacheHit =
    tokenCount(usage.prompt_cache_hit_tokens) ?? tokenCount(usage.prompt_tokens_details?.cached_tokens);
  const cacheHit = rawCacheHit !== null && (prompt === null || rawCacheHit <= prompt) ? rawCacheHit : null;
  const hasAny = prompt !== null || completion !== null || cacheHit !== null;
  return {
    usageReported: hasAny ? 1 : 0,
    promptReported: prompt !== null ? 1 : 0,
    completionReported: completion !== null ? 1 : 0,
    cacheReported: cacheHit !== null ? 1 : 0,
    promptTokens: prompt ?? 0,
    completionTokens: completion ?? 0,
    cacheHitTokens: cacheHit ?? 0,
    cacheMissTokens: prompt !== null && cacheHit !== null ? prompt - cacheHit : 0,
    unsplitPromptTokens: prompt !== null && cacheHit === null ? prompt : 0,
  };
}

function normalizeRates(rates) {
  if (!rates || typeof rates !== 'object' || Array.isArray(rates)) return null;
  const currency =
    typeof rates.currency === 'string' && safeCurrency.test(rates.currency.trim())
      ? rates.currency.trim().toUpperCase()
      : null;
  return {
    input: rateValue(rates.input),
    cacheHit: rateValue(rates.cacheHit),
    output: rateValue(rates.output),
    currency,
    hasCacheHitKey: Object.hasOwn(rates, 'cacheHit') && rates.cacheHit !== undefined,
  };
}

function zeroRow() {
  const row = {};
  for (const field of numericFields) row[field] = 0;
  return row;
}

function estimateCost(row, rates, tokens, missing) {
  const base = {
    estimatedOnly: true,
    status: 'empty',
    complete: false,
    currency: rates?.currency ?? null,
    input: null,
    output: null,
    total: null,
    missingRates: [],
    missingUsageRequests: missing.usage,
    missingCacheRequests: missing.cacheHit,
    unsplitPromptTokens: tokens.unsplitPrompt,
    cacheHitAssumedUncached: false,
  };
  if (row.requests === 0) return base;
  if (!rates) {
    base.status = 'missing_rates';
    base.missingRates = ['input', 'cacheHit', 'output'];
    return base;
  }
  const missingRates = [];
  if (rates.input === null) missingRates.push('input');
  if (rates.cacheHit === null && ((tokens.cacheHit ?? 0) > 0 || rates.hasCacheHitKey)) {
    missingRates.push('cacheHit');
  }
  if (rates.output === null) missingRates.push('output');
  base.missingRates = missingRates;

  const pairedCacheHit = Math.max(0, row.prompt_tokens - row.unsplit_prompt_tokens - row.cache_miss_tokens);
  if (tokens.prompt !== null && rates.input !== null && !(pairedCacheHit > 0 && rates.cacheHit === null)) {
    base.input = roundCost(
      (row.cache_miss_tokens * rates.input +
        pairedCacheHit * (rates.cacheHit ?? 0) +
        row.unsplit_prompt_tokens * rates.input) /
        1_000_000
    );
    base.cacheHitAssumedUncached = row.unsplit_prompt_tokens > 0;
  }
  if (tokens.completion !== null && rates.output !== null) {
    base.output = roundCost((tokens.completion * rates.output) / 1_000_000);
  }
  if (base.input !== null && base.output !== null) {
    base.total = roundCost(base.input + base.output);
  }

  if (row.usage_reported === 0) {
    base.status = 'missing_usage';
  } else if (base.total === null && missingRates.length > 0) {
    base.status = 'missing_rates';
  } else if (base.total === null) {
    base.status = 'missing_usage';
  } else if (missing.prompt > 0 || missing.completion > 0 || missing.cacheHit > 0) {
    base.status = 'estimated_partial';
  } else {
    base.status = 'estimated';
    base.complete = true;
  }
  return base;
}

function summarize(row, rates) {
  const reported = {
    usage: row.usage_reported,
    prompt: row.prompt_reported,
    completion: row.completion_reported,
    cacheHit: row.cache_reported,
  };
  const missing = {
    usage: row.requests - row.usage_reported,
    prompt: row.requests - row.prompt_reported,
    completion: row.requests - row.completion_reported,
    cacheHit: row.requests - row.cache_reported,
  };
  const hasPairedCache =
    row.prompt_tokens > row.unsplit_prompt_tokens ||
    (row.prompt_reported > 0 &&
      row.cache_reported > 0 &&
      row.prompt_tokens === 0 &&
      row.unsplit_prompt_tokens === 0);
  const tokens = {
    prompt: row.prompt_reported > 0 ? row.prompt_tokens : null,
    completion: row.completion_reported > 0 ? row.completion_tokens : null,
    cacheHit: row.cache_reported > 0 ? row.cache_hit_tokens : null,
    cacheMiss: hasPairedCache ? row.cache_miss_tokens : null,
    unsplitPrompt: row.unsplit_prompt_tokens,
  };
  const accounted = row.prompt_tokens - row.unsplit_prompt_tokens;
  return {
    averageMs: row.requests ? row.elapsed_ms / row.requests : null,
    cacheHitRatio: accounted ? (accounted - row.cache_miss_tokens) / accounted : null,
    requests: row.requests,
    failures: row.failures,
    elapsedMs: row.elapsed_ms,
    reported,
    missing,
    tokens,
    cost: estimateCost(row, rates, tokens, missing),
  };
}

function publicRates(rates) {
  return rates
    ? { input: rates.input, cacheHit: rates.cacheHit, output: rates.output, currency: rates.currency }
    : null;
}

export function openUsage(dir) {
  assertAbsoluteDir(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  verify(dir, true);
  const path = join(dir, filename);
  closeSync(
    openSync(
      path,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600
    )
  );
  verify(path);
  const DatabaseSync = loadSqlite();
  const db = new DatabaseSync(path);
  // Metering runs on the chat path. Never let a lock hold up a message.
  db.exec('PRAGMA busy_timeout=250; PRAGMA secure_delete=ON;');
  db.exec(schema);
  const upsert = db.prepare(upsertSql);
  const rejection = db.prepare(`INSERT INTO validation (day,provider,kind,reason,action,count)
    VALUES (?,?,?,?,?,1) ON CONFLICT(day,provider,kind,reason,action) DO UPDATE SET count=count+1`);
  let closed = false;
  return {
    validation(provider, kind, reason, retry) {
      if (closed) throw Error('Usage store is closed');
      rejection.run(
        new Date().toISOString().slice(0, 10),
        providers.has(provider) ? provider : 'unknown',
        kind === 'input' || kind === 'output' ? kind : 'other',
        validationReasons.get(reason) ?? 'other',
        retry ? 'retry' : 'blocked'
      );
    },
    record(entry) {
      if (closed) throw Error('Usage store is closed');
      const { provider, kind, ok, elapsedMs, usage } = entry ?? {};
      const day = new Date().toISOString().slice(0, 10);
      const safeProvider = providers.has(provider) ? provider : 'unknown';
      const safeKind = kinds.has(kind) ? kind : 'other';
      const failure = ok === false ? 1 : 0;
      const elapsed =
        typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0
          ? Math.round(elapsedMs)
          : 0;
      const u = extractUsage(usage);
      upsert.run(
        day,
        safeProvider,
        safeKind,
        failure,
        elapsed,
        u.usageReported,
        u.promptReported,
        u.completionReported,
        u.cacheReported,
        u.promptTokens,
        u.completionTokens,
        u.cacheHitTokens,
        u.cacheMissTokens,
        u.unsplitPromptTokens
      );
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

export function usageReport(dir, rates = undefined) {
  assertAbsoluteDir(dir);
  const normalizedRates = normalizeRates(rates);
  const empty = () => ({
    estimatedOnly: true,
    hasData: false,
    currency: normalizedRates?.currency ?? null,
    rates: publicRates(normalizedRates),
    totals: summarize(zeroRow(), normalizedRates),
    validation: [],
    rows: [],
  });
  let dirExists = false;
  try {
    verify(dir, true);
    dirExists = true;
  } catch (error) {
    if (error?.code === 'ENOENT') return empty();
    throw error;
  }
  if (!dirExists) return empty();
  const path = join(dir, filename);
  try {
    verify(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return empty();
    throw error;
  }
  const DatabaseSync = loadSqlite();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get();
    if (!table) return empty();
    const rawRows = db.prepare('SELECT * FROM usage ORDER BY day ASC, provider ASC, kind ASC').all();
    const validation = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='validation'")
      .get()
      ? db
          .prepare(
            'SELECT day,provider,kind,reason,action,count FROM validation ORDER BY day,provider,kind,reason,action'
          )
          .all()
      : [];
    const total = zeroRow();
    const rows = rawRows.map((row) => {
      for (const field of numericFields) total[field] += row[field];
      return {
        day: row.day,
        provider: row.provider,
        kind: row.kind,
        ...summarize(row, normalizedRates),
      };
    });
    return {
      estimatedOnly: true,
      hasData: rows.length > 0,
      currency: normalizedRates?.currency ?? null,
      rates: publicRates(normalizedRates),
      totals: summarize(total, normalizedRates),
      validation,
      rows,
    };
  } finally {
    db.close();
  }
}
