import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm, chmod, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { translationConfig } from '../src/config.mjs';
import { executablePath } from '../src/launch.mjs';
const bin = (file) => fileURLToPath(new URL('../bin/' + file, import.meta.url));
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 't3-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test('rejects recursive paths including symlinks', async (t) => {
  const link = join(await directory(t), 'cmd');
  await symlink(bin('t3-codex-translate.mjs'), link);
  await assert.rejects(executablePath({ executables: { codex: link } }, 'codex'));
});
test('key file must be private and is read only by the wrapper', async (t) => {
  const file = join(await directory(t), 'token');
  await writeFile(file, 'offline-example\n', { mode: 0o600 });
  const settings = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKeyFile: file };
  assert.equal((await translationConfig(settings)).key, 'offline-example');
  await chmod(file, 0o644);
  if (process.platform !== 'win32') await assert.rejects(translationConfig(settings));
});
test('doctor validates without connecting or echoing credentials', async (t) => {
  const home = await directory(t);
  const config = join(home, 'test-config.json');
  const check = (apiKey, baseUrl) => {
    const cfg = { executables: { codex: process.execPath }, translator: { baseUrl, model: 'translate' } };
    writeFileSync(config, JSON.stringify(cfg));
    return spawnSync(process.execPath, [bin('doctor.mjs'), 'doctor', 'codex'], {
      encoding: 'utf8',
      env: { HOME: home, T3_TRANSLATE_CONFIG: config, T3_TRANSLATE_API_KEY: apiKey },
    });
  };

  const ok = check('offline-example', 'https://api.deepseek.com');
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /t3-codex-translate/);
  assert.doesNotMatch(ok.stdout + ok.stderr, /offline-example/);
  const bad = check('offline-example', 'http://untrusted.invalid?key=bad');
  assert.notEqual(bad.status, 0);
  assert.doesNotMatch(bad.stdout + bad.stderr, /untrusted|offline-example|key=bad/);
});
