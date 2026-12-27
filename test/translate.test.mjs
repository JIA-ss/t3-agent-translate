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
test('translations restore reordered literals by identity and require every key exactly once', async () => {
  const input = 'Remove the auto-save rule from `settings.md`.';
  const swap = (s) => {
    const [rule, file] = s.match(/⟦[^⟧]+⟧/g);
    return `从 ${file} 删除 ${rule} 规则。`;
  };
  const { masked, restore } = protect(input);
  assert.throws(() => restore(swap(masked)), /placeholder/);
  assert.equal(await model(swap)(input, 'out'), '从 `settings.md` 删除 auto-save 规则。');
  assert.equal(
    await model(
      (s) =>
        'Check ' +
        s
          .match(/⟦[^⟧]+⟧/g)
          .reverse()
          .join(' in ')
    )('检查 `one` 里的 `two`', 'in'),
    'Check `two` in `one`'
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
test('opaque values, paths and inline code are masked locally while prose is translated', async () => {
  const values = [
    '`中文标识`',
    '/tmp/私有/test',
    'Bearer ' + 'a'.repeat(36),
    'sk-' + 'b'.repeat(32),
    'password="one two three"',
    'https://example.org/?token=abc',
    '-----BEGIN PRIVATE KEY-----\nsynthetic-only\n-----END PRIVATE KEY-----',
  ];
  let count = 0;
  const t = model((q, req) => {
    count++;
    for (const val of values) assert.ok(!JSON.stringify(req).includes(val));
    assert.doesNotMatch(q, /中文标识|私有|Bearer|aaa|bbb|one two three|synthetic-only|example/);
    return q.replace('检查', 'Check');
  });
  for (const v of values) assert.equal(await t('检查 ' + v, 'in'), 'Check ' + v);
  assert.equal(count, values.length);
  await assert.rejects(t('修复 ```js\nconst x = 1', 'in'), /incomplete fence/);
  assert.equal(count, values.length);
  t.close();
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

test('a displayed multiplier stays attached to its version without relaxing other numbers', async () => {
  const source = 'Rates: 0.1x by default, 0.05x for Ruby 2.4, 0.013x for Lime 2.8.';
  const tokens = (s) => s.match(/⟦[^⟧]+⟧/g);
  const t = model((s) => {
    assert.doesNotMatch(s, /Ruby|Lime|0\.05|0\.013|2\.4|2\.8/);
    const [base, a, x, b, y] = tokens(s);
    return `费率默认为 ${base}，${x} 为 ${a}，${y} 为 ${b}。`;
  });
  assert.equal(await t(source, 'out'), '费率默认为 0.1x，Ruby 2.4 为 0.05x，Lime 2.8 为 0.013x。');
  for (const bad of [
    ([base, a, x, b, y]) => `费率 ${base}，${y} 为 ${a}，${x} 为 ${b}。`,
    ([base, a, x, b, y]) => `费率 ${base}，${x}${a}，${y} 为 ${b}。`,
    ([base, a, x, b]) => `费率 ${base}，${x} 为 ${a}，${x} 为 ${b}。`,
  ])
    await assert.rejects(model((s) => bad(tokens(s)))(source, 'out'), /placeholder/);
  for (const plain of ['Between 2.4 and 2.8.', 'Allow 0.05x\nfor Ruby 2.4.', 'Check 0.05x | Ruby 2.4.'])
    await assert.rejects(
      model((s) => '检查 ' + tokens(s).reverse().join(' 和 '))(plain, 'out'),
      /placeholder/
    );
  assert.equal(
    await model((s) => {
      assert.equal(tokens(s).length, 1);
      return 'Check ' + tokens(s)[0];
    })('检查 0.05x for Ruby 2.4', 'in'),
    'Check 0.05x for Ruby 2.4'
  );
});

test('display measurements can follow Chinese word order within sentences and table cells', async () => {
  const keys = (s) => s.match(/⟦[^⟧]+⟧/g);
  const cases = [
    [
      'The index changed 11 times in 40 seconds.',
      '索引在 40 秒内变化了 11 次。',
      ([n, t]) => `索引在 ${t} 秒内变化了 ${n} 次。`,
    ],
    [
      'The load was 30–34% on the 10-core M4.',
      '这台 10-core M4 的负载为 30–34%。',
      ([load, cores, m]) => `这台 ${cores} ${m} 的负载为 ${load}%。`,
    ],
    [
      '| `worker` | 15–48% | 21 h in 2 days |',
      '| `worker` | 15–48% | 2 天内 21 小时 |',
      ([name, pct, h, d]) => `| ${name} | ${pct}% | ${d} 天内 ${h} 小时 |`,
    ],
    [
      'The `poller` job runs every 15 seconds.',
      '每 15 秒运行一次 `poller` 任务。',
      ([job, n]) => `每 ${n} 秒运行一次 ${job} 任务。`,
    ],
    [
      'It used 7 GB on this 16 GB Mac.',
      '这台 16 GB Mac 上用了 7 GB。',
      ([used, all]) => `这台 ${all} GB Mac 上用了 ${used} GB。`,
    ],
  ];
  for (const [source, expected, render] of cases)
    assert.equal(await model((s) => render(keys(s)))(source, 'out'), expected);
  for (const source of [
    'Used 7 GB. Available 16 GB.',
    '| 7 GB | 16 GB |',
    '7 errors\n16 jobs',
    'Change from 7 to 16.',
    'The file is `one` and 42.',
    'Compare 7 versus 16.',
    '7 times in https://example.net',
    'Check 7 then\n```bash\necho test\n```',
  ])
    await assert.rejects(
      model((s) => '检查 ' + keys(s).reverse().join(' 和 '))(source, 'out'),
      /placeholder/
    );
  await assert.rejects(
    model((s) => '耗时 ' + keys(s).reverse().join(''))('It took 5 hours in 7 days.', 'out'),
    /placeholder/
  );
  assert.equal(
    await model((s) => 'Check ' + keys(s).reverse().join(' changes in ') + ' days')(
      '检查 7 天内 5 次变化',
      'in'
    ),
    'Check 5 changes in 7 days'
  );
});

test('independently valid paragraphs can repair a display from two incomplete translations', async () => {
  let calls = 0;
  const t = model(
    (s) => {
      const [a, b] = s.match(/⟦[^⟧]+⟧/g);
      return ++calls === 1 ? `检查 ${a}。\n\n缺少名称。` : `缺少名称。\n\n保留 ${b}。`;
    },
    { ...local, context: true }
  );
  const text = 'Check `alpha`.\n\nKeep `beta`.';
  const meta = { sessionId: 's', eventId: 'r' };
  for (const replay of [false, true])
    assert.equal(await t(text, 'out', { ...meta, replay }), '检查 `alpha`。\n\n保留 `beta`。');
  assert.equal(calls, 2);
  t.close();
});
test('bare paths and URLs end at Chinese prose, and keep ordinary punctuation', () => {
  for (const [text, literal] of [
    ['目录 /Users/a/autopilot；代码在上级', '/Users/a/autopilot'],
    ['打开 https://example.org/capacity/（每个分组）', 'https://example.org/capacity/'],
    ['见 [https://example.org/4](https://example.org/4)（专业版）', 'https://example.org/4'],
    ['文件 /tmp/a.json,每条都有依据', '/tmp/a.json'],
    ['打开 https://example.org/a,b?c=1,2 查看', 'https://example.org/a,b?c=1,2'],
    ['路由 /app/[id]/page 查看', '/app/[id]/page'],
  ]) {
    const { originals, masked, restore } = protect(text);
    assert.ok(
      originals.some((e) => e.literal === literal),
      text
    );
    assert.ok(
      originals.every((e) => !/\p{Script=Han}/u.test(e.literal)),
      text
    );
    assert.equal(restore(masked), text);
  }
});
test('the deadline grows with message length and stays bounded', async (t) => {
  const deadlines = [];
  const original = AbortSignal.timeout;
  t.after(() => (AbortSignal.timeout = original));
  AbortSignal.timeout = (ms) => (deadlines.push(ms), original.call(AbortSignal, ms));
  const translate = model(async () => '译文。');
  await translate('Hello there.', 'out');
  await translate('word '.repeat(1600), 'out');
  await translate('word '.repeat(6000), 'out');
  assert.ok(deadlines[0] < 12200);
  assert.ok(deadlines[1] > 40000 && deadlines[1] < 60000);
  assert.equal(deadlines[2], 60000);
});

test('reordered input and echo bind Chinese paths and opaque tokens without putting them in history', async () => {
  let calls = 0;
  const token = 'sk-' + 'x'.repeat(30);
  const path = '/tmp/测试文件';
  const t = model(
    (s, req) => {
      calls++;
      assert.doesNotMatch(JSON.stringify(req), /测试文件|xxxxxxxx/);
      if (s.endsWith('继续')) return 'Continue.';
      const [file, value] = s.match(/⟦[^⟧]+⟧/gu);
      return 'Find ' + value + ' in ' + file;
    },
    { ...local, context: true }
  );
  const q = '查看 ' + path + ' 里的 ' + token;
  const en = await t(q, 'in', { sessionId: 'a' });
  assert.equal(en, 'Find ' + token + ' in ' + path);
  assert.equal(await t(en, 'out', { sessionId: 'a', replay: true }), q);
  await t('继续', 'in', { sessionId: 'a' });
  assert.equal(calls, 2);
  t.close();
});
test('a reordered input still needs every original marker exactly once', async () => {
  for (const bad of [([x]) => x, ([x]) => x + x, ([x, y]) => x + y + y, ([x]) => x + '⟦unknown⟧']) {
    const t = model((s) => 'Find ' + bad(s.match(/⟦[^⟧]+⟧/gu)));
    await assert.rejects(t('找 `one` 和 `two`', 'in'), /placeholder/);
    t.close();
  }
});
