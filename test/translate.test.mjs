import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTranslator } from '../src/translate.mjs';
import { translatorSettings } from '../src/config.mjs';
import { protect } from '../src/protect.mjs';

const local = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'local' };
function model(answer, config = local) {
  return makeTranslator(translatorSettings(config, ''), async (url, opts) => {
    const req = JSON.parse(opts.body);
    const content = await answer(req.messages.at(-1).content, req, opts, url);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}

test('masking is reversible and strictly validates token count, order and identity', () => {
  const input = '检查 `main()` 与 https://example.org/a?b=1\n```js\nconst x=42\n```';
  const { masked, restore } = protect(input);
  assert.doesNotMatch(masked, /main|example|const/);
  assert.equal(restore(masked), input);
  for (const bad of ['', masked + masked, masked.replace('0⟧', '2⟧')]) assert.throws(() => restore(bad));
});
test('only display text can move inline literals, and every original key must occur exactly once', async () => {
  const input = 'Remove the auto-save rule from `settings.md`.';
  const swap = (s) => {
    const [rule, file] = s.match(/⟦[^⟧]+⟧/g);
    return `从 ${file} 删除 ${rule} 规则。`;
  };
  const { masked, restore } = protect(input);
  assert.throws(() => restore(swap(masked)), /placeholder/);
  assert.equal(await model(swap)(input, 'out'), '从 `settings.md` 删除 auto-save 规则。');
  await assert.rejects(
    model((s) =>
      s
        .match(/⟦[^⟧]+⟧/g)
        .reverse()
        .join(' then ')
    )('检查 `one` 和 `two`', 'in'),
    /placeholder/
  );
  for (const bad of [
    ([a]) => a,
    ([a]) => a + a,
    ([a, b]) => b + a + b,
    ([a, b]) => b + a.replace('_0', '_9'),
    ([a, b]) => b + a + '⟦',
    ([a, b]) => b + a + '⟦other_0⟧',
  ]) {
    await assert.rejects(model((s) => '检查' + bad(s.match(/⟦[^⟧]+⟧/g)))(input, 'out'), /placeholder/);
  }
  for (const source of [
    'Check `one`\nCheck `two`',
    'Check `one` and 42',
    'Check `one` and https://example.org',
    'Check [`one`](`two`)',
    'Check `one`\n```js\nexample()\n```',
  ]) {
    await assert.rejects(model(swap)(source, 'out'), /placeholder/);
  }
});
test('only masked prose goes to a translator, no tools or previous history', async () => {
  let count = 0;
  const translate = model((s, req, options, url) => {
    count++;
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(req.messages.length, 2);
    assert.equal(req.tools, undefined);
    assert.doesNotMatch(s, /secretName|Users|example.org|1\.25/);
    return s.replace('修复', 'Fix').replace('Check', '检查');
  });
  const question = '修复 `secretName` /Users/example/path https://example.org 1.25';
  assert.equal(await translate(question, 'in'), question.replace('修复', 'Fix'));
  assert.equal(await translate('Check `x`', 'out'), '检查 `x`');
  assert.equal(count, 2);
});
test('rejects malformed, untranslated, or truncated input and missing code', async () => {
  for (const answer of ['', '请检查', 'Inspect', 'Refuse request 23']) {
    await assert.rejects(model(() => answer)('请检查 `value`', 'in'));
  }
  const bad = makeTranslator(translatorSettings(local, ''), async () =>
    Response.json({ choices: [{ finish_reason: 'length', message: { content: 'Check' } }] })
  );
  await assert.rejects(bad('请检查', 'in'));
});
test('no guessing a cloud default or plaintext remote endpoint', () => {
  for (const baseUrl of [
    'http://example.org',
    'https://x:y@host',
    'https://host?token=a',
    'http://localhost.something:1234',
    'file:///tmp/f',
    'https://api.deepseek.com',
  ]) {
    assert.throws(() => translatorSettings({ ...local, baseUrl }, ''));
  }
  assert.throws(() => translatorSettings({ ...local, modelLanguage: 'invalid' }, ''));
});
test('sensitive and protected Chinese input blocked before external translation', async () => {
  let calls = 0;
  const t = model(() => {
    calls++;
    return 'bad';
  });
  for (const input of [
    '检查 `中文不能修改`',
    '检查 Bearer ' + 'a'.repeat(36),
    '查看 /tmp/私有/test',
    '修复 ```js\nconst x = 1',
  ]) {
    await assert.rejects(t(input, 'in'));
  }
  assert.equal(calls, 0);
});
test('translation failures are never cached and simultaneous duplicates coalesce', async () => {
  let calls = 0;
  const t = model(() => {
    if (++calls === 1) throw Error('offline');
    return 'Check';
  });
  await assert.rejects(t('检查', 'in'));
  assert.deepEqual(await Promise.all([t('检查', 'in'), t('检查', 'in')]), ['Check', 'Check']);
  assert.equal(calls, 2);
});
test('API settings and key are restricted to the configured translation backend', async () => {
  const config = translatorSettings(
    { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
    'example-only'
  );
  let calls = 0;
  const t = makeTranslator(config, async (url, opts) => {
    calls++;
    const body = JSON.parse(opts.body);
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal(opts.headers.authorization, 'Bearer example-only');
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(opts.redirect, 'error');
    return Response.json({ choices: [{ message: { content: 'Check' }, finish_reason: 'stop' }] });
  });
  assert.equal(await t('检查', 'in'), 'Check');
  assert.equal(await t('Already English.', 'in'), 'Already English.');
  assert.equal(calls, 1);
});
