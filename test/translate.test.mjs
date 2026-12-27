import test from 'node:test';
import assert from 'node:assert/strict';
import { standalone, conversational, finalRequest } from '../src/rules.mjs';
import { makeTranslator, TranslationUnavailable } from '../src/translate.mjs';
import { translatorSettings } from '../src/config.mjs';
import { protect, keysOf } from '../src/protect.mjs';

const local = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'local' };
function model(answer, config = local) {
  return makeTranslator(translatorSettings(config, ''), async (url, opts) => {
    const req = JSON.parse(opts.body);
    const content = await answer(req.messages.at(-1).content, req, opts, url);
    if (content instanceof Response) return content;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}

test('masking is reversible and strictly validates token count and identity', () => {
  const input = '检查 `main()` 与 https://example.org/a?b=1\n```js\nconst x=42\n```';
  const { masked, restore } = protect(input);
  assert.doesNotMatch(masked, /main|example|const/);
  assert.equal(restore(masked), input);
  for (const bad of ['', masked + masked, masked.replace('0⟧', '2⟧')]) assert.throws(() => restore(bad));
});
test('translations restore reordered literals by identity and require every key exactly once', async () => {
  const input = 'Remove the `auto-save` rule from `settings.md`.';
  const swap = (s) => {
    const [rule, file] = keysOf(s);
    return `从 ${file} 删除 ${rule} 规则。`;
  };
  const { masked, restore } = protect(input);
  const expected = '从 `settings.md` 删除 `auto-save` 规则。';
  assert.equal(restore(swap(masked)), expected);
  assert.equal(await model(swap)(input, 'out'), expected);
  assert.equal(
    await model((s) => 'Check ' + keysOf(s).reverse().join(' in '))('检查 `one` 里的 `two`', 'in'),
    'Check `two` in `one`'
  );
  for (const bad of [
    ([a]) => a,
    ([a]) => a + a,
    ([a, b]) => b + a + b,
    ([a, b]) => b + a.replace('_0', '_9'),
    ([a, b]) => b + a + '⟦',
    ([a, b]) => b + a + '⟦other_0⟧',
  ]) assert.throws(() => restore(bad(keysOf(masked))), /placeholder/);
});

test('link targets stay in destinations and fenced code stays on separate lines', async () => {
  for (const source of ['Check [`one`](custom:two)', 'Check `one`\n```js\nexample()\n```']) {
    const guard = protect(source);
    const [first, second] = keysOf(guard.masked);
    assert.doesNotThrow(() => guard.checkPlacement(guard.masked, guard.masked));
    assert.throws(() => guard.checkPlacement(guard.masked, `检查 ${second} 和 ${first}`), /placeholder/);
    let calls = 0;
    const t = model((s) => ++calls === 1 ? `检查 ${keysOf(s).join(' 和 ')}` : s.replace('Check', '检查'));
    assert.equal(await t(source, 'out'), source.replace('Check', '检查'));
    assert.equal(calls, 2);
  }
  const t = model((s) => s.replace('Check', '检查').replace('](', '] （ ').replace(')', ' ）'));
  assert.equal(await t('Check [link](file:///tmp/a b)', 'out'), '检查 [link](file:///tmp/a b)');
});
test('only masked prose goes to a translator, no tools or previous history', async () => {
  let count = 0;
  const translate = model((s, req, options, url) => {
    count++;
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(req.messages.length, 2);
    assert.equal(req.tools, undefined);
    assert.doesNotMatch(s, /secretName|Users|example.org/);
    if (s.includes('修复')) assert.match(s, /1\.25/);
    return s.replace('修复', 'Fix').replace('Check', '检查');
  });
  const question = '修复 `secretName` /Users/example/path https://example.org 1.25';
  assert.equal(await translate(question, 'in'), question.replace('修复', 'Fix'));
  assert.equal(await translate('Check `x`', 'out'), '检查 `x`');
  assert.equal(count, 2);
});
test('rejects malformed, untranslated, or truncated input and missing code', async () => {
  for (const answer of ['', '请检查', 'Inspect⟦unknown⟧', 'Inspect\u0000now']) {
    await assert.rejects(model(() => answer)('请检查 `value`', 'in'));
  }
  assert.equal(await model(() => 'Inspect')('请检查 `value`', 'in'), 'Inspect `value`');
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
    'data:image/png;base64,synthetic-only',
    '⟦existing_0⟧',
    '⟦',
    '⟧',
    '--dry-run',
    'abc1234',
    'example@test.invalid',
    '<system-reminder>',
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
    assert.match(q, /^检查\s+⟦[0-9a-f]+_0⟧$/);
    assert.doesNotMatch(JSON.stringify(req), /中文标识|私有|Bearer|a{20}|b{20}|one two three|synthetic-only|example|const x/);
    return q.replace('检查', 'Check');
  });
  for (const v of values) assert.equal(await t('检查 ' + v, 'in'), 'Check ' + v);
  assert.equal(count, values.length);
  const fence = '\n```js\nconst x = 1';
  assert.equal(await t('检查' + fence, 'in'), 'Check' + fence);
  assert.equal(await t(fence, 'in'), fence);
  assert.equal(count, values.length + 1);
  t.close();
});
test('translation failures are never cached and simultaneous duplicates coalesce', async () => {
  let calls = 0;
  const t = model(() => {
    if (++calls === 1) return new Response(null, { status: 401 });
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

test('dates, times, rates, ranges and hyphenated words are readable in either direction', async () => {
  const source = 'The auto-save check ran on 2026-12-27 at 14:35 for 20-30 minutes.';
  const rates = 'Rates: 0.1x by default, 0.05x for Ruby 2.4, 0.013x for Lime 2.8.';
  const cases = [
    [source, 'auto-save 检查于 2026-12-27 14:35 运行了 20-30 分钟。'],
    [rates, '费率默认为 0.1x，Ruby 2.4 为 0.05x，Lime 2.8 为 0.013x。'],
    ['Between 2.4 and 2.8.', '介于 2.4 和 2.8 之间。'],
    ['Allow 0.05x\nfor Ruby 2.4.', '允许 0.05x\n用于 Ruby 2.4。'],
    ['Check 0.05x | Ruby 2.4.', '检查 0.05x | Ruby 2.4。'],
    ['The index changed 11 times in 40 seconds.', '索引在 40 秒内变化了 11 次。'],
    ['The load was 30–34% on the 10-core M4.', '这台 10-core M4 的负载为 30–34%。'],
    ['It used 7 GB on this 16 GB Mac.', '这台 16 GB Mac 上用了 7 GB。'],
    ['Used 7 GB. Available 16 GB.', '已用 7 GB。可用 16 GB。'],
    ['| Used 7 GB | 16 GB |', '| 已用 7 GB | 16 GB |'],
    ['7 errors\n16 jobs', '16 项任务\n7 个错误'],
    ['Change from 7 to 16.', '变为 16，原为 7。'],
    ['Compare 7 versus 16.', '比较 16 和 7。'],
    ['It took 5 hours in 7 days.', '7 天内耗时 5 小时。'],
  ];
  for (const [english, chinese] of cases) {
    const calls = [];
    const t = model((s) => {
      calls.push(s);
      return s === english ? chinese : english;
    });
    assert.equal(await t(english, 'out'), chinese);
    assert.equal(await t(chinese, 'in'), english);
    assert.deepEqual(calls, [english, chinese]);
    t.close();
  }
});

test('measurements may move relative to literal keys across prose, lines and table cells', async () => {
  for (const [source, target, literal] of [
    ['| `worker` | 15–48% | 21 h in 2 days |', '| KEY | 15–48% | 2 天内 21 小时 |', '`worker`'],
    ['The `poller` job runs every 15 seconds.', '每 15 秒运行一次 KEY 任务。', '`poller`'],
    ['The file is `one` and 42.', '42 和文件 KEY。', '`one`'],
    ['7 times in https://example.net', '在 KEY 中有 7 次', 'https://example.net'],
    ['Check 7 then\n```bash\necho test\n```', '检查 7 后\nKEY', '```bash\necho test\n```'],
  ]) {
    const calls = [];
    const t = model((s) => {
      calls.push(s);
      return target.replace('KEY', keysOf(s)[0]);
    });
    assert.equal(await t(source, 'out'), target.replace('KEY', literal));
    assert.deepEqual(calls, [source.replace(literal, keysOf(calls[0])[0])]);
  }
});

test('independently valid paragraphs can repair a display from two incomplete translations', async () => {
  let calls = 0;
  const t = model(
    (s) => {
      const [key] = keysOf(s);
      if (++calls === 1) return `检查 ${key}。\n\n缺少名称。`;
      assert.equal(s, 'Keep ' + key + '.');
      return `保留 ${key}。`;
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
  const translate = model((s) => s.replaceAll('word', '文字').replace('Hello there.', '您好。'));
  await translate('Hello there.', 'out');
  await translate('word '.repeat(1600), 'out');
  assert.deepEqual(deadlines, [12048, 27996, 27996]);
  const slow = model((s) => s.replaceAll('word', '文字'), { ...local, timeoutMs: 59000 });
  await slow('word '.repeat(6000), 'out');
  assert.ok(deadlines.slice(3).length > 1);
  assert.ok(deadlines.slice(3).every((ms) => ms === 60000));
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
    const source = '找 `one` 和 `two`';
    const { masked, restore } = protect(source);
    assert.throws(() => restore('Find ' + bad(keysOf(masked))), /placeholder/);
    const t = model((s) => keysOf(s).length ? 'Find ' + bad(keysOf(s)) : s === '找' ? 'Find' : 'and');
    assert.equal(await t(source, 'in'), 'Find `one` and `two`');
    t.close();
  }
});

test('transient faults retry after 300 ms and suppress extra attempts for 20 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  for (const fault of [429, 503, new TypeError('network'), new DOMException('expired', 'TimeoutError')]) {
    let calls = 0;
    const translate = model(() => {
      calls++;
      if (fault instanceof Error) throw fault;
      return new Response(null, { status: fault });
    });
    const attempt = () => assert.rejects(translate('检查', 'in'), TranslationUnavailable);
    const first = attempt();
    await tick();
    t.mock.timers.tick(299);
    await tick();
    assert.equal(calls, 1);
    t.mock.timers.tick(1);
    await first;
    assert.equal(calls, 2);
    t.mock.timers.tick(19999);
    await attempt();
    assert.equal(calls, 3);
    t.mock.timers.tick(20001);
    const next = attempt();
    await tick();
    t.mock.timers.tick(300);
    await next;
    assert.equal(calls, 5);
    translate.close();
  }
});

test('a successful retry delivers once and permanent backend errors never retry', async () => {
  let calls = 0;
  const recover = model(() => ++calls === 1 ? new Response(null, { status: 502 }) : 'Inspect');
  assert.equal(await recover('检查', 'in'), 'Inspect');
  assert.equal(calls, 2);
  for (const status of [401, 403, 404]) {
    let count = 0;
    const translate = model(() => {
      count++;
      return new Response(null, { status });
    });
    await assert.rejects(translate('检查', 'in'), TranslationUnavailable);
    assert.equal(count, 1);
  }
});

test('service refusals split the batch without putting the translator in outage mode', async () => {
  for (const status of [400, 413, 422]) {
    const calls = [];
    const translate = model((s) => {
      calls.push(s);
      if (s.includes('\n')) return new Response(null, { status });
      return s === '运行' ? 'Run' : 'Inspect';
    });
    assert.equal(await translate('检查\n\n运行', 'in'), 'Inspect\n\nRun');
    assert.deepEqual(calls, ['检查\n\n运行', '检查', '运行']);
  }
});

test('conversation and standalone requests use the same rules, including isolated retries', async () => {
  const messages = [];
  const translate = model((s, req) => {
    messages.push(req.messages);
    return messages.length === 1 ? '没翻译' : 'Inspect';
  }, { ...local, context: true });
  await translate('检查', 'in', { sessionId: 'thread' });
  assert.deepEqual(messages[0], [
    { role: 'system', content: conversational },
    { role: 'user', content: finalRequest('English', '检查') },
  ]);
  assert.deepEqual(messages[1], [
    { role: 'system', content: standalone('English') },
    { role: 'user', content: '检查' },
  ]);
  const rules = conversational.slice(conversational.indexOf('Rules:'));
  assert.match(rules, /every token exactly once/);
  assert.ok(standalone('English').endsWith(rules));
  assert.ok(standalone('Simplified Chinese').endsWith(rules));
});

test('only untranslated paragraphs are batched, with original gaps, order and four workers', async () => {
  const requests = [];
  let active = 0, peak = 0;
  const translate = model(async (s) => {
    requests.push(s);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return s.replaceAll('检查', 'Inspect');
  });
  const text = Array.from({ length: 99 }, (_, i) => ' 检查 ' + i + ' \r\n\r\nAlready done.').join('\n \n');
  assert.equal(await translate(text, 'in'), text.replaceAll('检查', 'Inspect'));
  assert.equal(peak, 4);
  assert.deepEqual(requests.map((s) => s.split('\n\n').length), [24, 24, 24, 24, 3]);
  assert.doesNotMatch(requests.join(''), /Already/);
  requests.length = 0;
  const long = '查'.repeat(400000);
  const bulk = model((s) => {
    requests.push(s);
    return s.replaceAll('查', 'x');
  });
  assert.ok((await bulk(long, 'in')) === 'x'.repeat(400000));
  assert.ok(requests.join('') === long);
  assert.ok(requests.every((s) => s.length <= 5000));
  await assert.rejects(bulk(long + '查', 'in'), /too long/);
});

test('a batch stays within 5000 characters including paragraph separators', async () => {
  const calls = [];
  const source = '查'.repeat(2500) + '\n\n' + '看'.repeat(2500);
  const translate = model((s) => {
    calls.push(s.length);
    return s.replace(/[查看]/g, 'x');
  });
  assert.equal(await translate(source, 'in'), source.replace(/[查看]/g, 'x'));
  assert.deepEqual(calls, [2500, 2500]);
});

test('a paragraph wrapped at a fixed width may be reflowed, separate short lines may not', async () => {
  let calls = 0;
  const translate = model((s) => (calls++, s.includes('Name') ? (calls === 1 ? '名称 完成' : '名称\n完成') : '这个段落会重新换行显示。'));
  const wrapped = 'This paragraph is wrapped at a fixed width by the author of\nthe document and continues on another line.';
  assert.equal(await translate(wrapped, 'out'), '这个段落会重新换行显示。');
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(await translate('Name\nDone', 'out'), '名称\n完成');
  assert.equal(calls, 2);
});

test('signatures, commands and names may stay unchanged after one retry', async () => {
  for (const source of [
    '### send(req, path, [options])',
    '### loadAll (string [, iterator] [ , options ])',
    '[![github actions][actions-image]][actions-url]',
    '$ npm install some-package other',
    '### fromMapFileComment(comment, readMap)',
    '* [npm install](one:a)\n* [npm publish](one:b)',
  ]) {
    let calls = 0;
    assert.equal(await model((s) => (calls++, s))(source, 'out'), source);
    assert.equal(calls, 2, source);
  }
  await assert.rejects(model((s) => s)('This sentence stayed in English.', 'out'), /untranslated/);
});

test('a retry never replaces a usable answer with nothing', async () => {
  for (const retry of ['# libexample\n\nA library.', '⟦other_0⟧', '']) {
    let calls = 0;
    const translate = model((s) => (calls++ ? retry : s.replace('Ready.', '就绪。')));
    assert.equal(await translate('# libexample\n\nReady.', 'out'), '# libexample\n\n就绪。');
    assert.equal(calls, 3);
  }
});

test('a changed number retries only that unit, then masks its digits', async () => {
  const calls = [];
  const translate = model((s) => {
    calls.push(s);
    return s.replace('Ready', '就绪').replace('Count', '数量').replace('145', '154');
  });
  assert.equal(await translate('Ready\n\nCount 145', 'out'), '就绪\n\n数量 145');
  assert.deepEqual(calls.slice(0, 2), ['Ready\n\nCount 145', 'Count 145']);
  assert.equal(calls.length, 3);
  assert.match(calls[2], /^Count ⟦[a-f0-9]+_0⟧$/);
});

test('unusable units fall back to lines then prose between keys, usable ones survive failed repair', async () => {
  const calls = [];
  const translate = model((s) => {
    calls.push(s);
    if (s.includes('⟦')) return '标记丢失';
    return { Run: '运行', then: '然后', Continue: '继续' }[s];
  });
  assert.equal(await translate('Run `first` then `second`\nContinue', 'out'), '运行 `first` 然后 `second`\n继续');
  assert.equal(calls.filter((s) => s.includes('\n')).length, 3);
  assert.equal(calls.filter((s) => s.startsWith('Run ⟦') && !s.includes('\n')).length, 2);
  assert.deepEqual(calls.filter((s) => !s.includes('⟦')).sort(), ['Continue', 'Run', 'then']);
  let attempts = 0;
  const imperfect = model(() => ++attempts === 3 ? '' : '检查清单');
  assert.equal(await imperfect('- Checklist', 'out'), '检查清单');
  assert.equal(attempts, 3);
});

test('commands, skills, alert markers, quote references and Insight headings retain exact spelling', async () => {
  const calls = [];
  const translate = model((s) => {
    calls.push(s);
    return s.replaceAll('检查', 'Inspect').replaceAll('Check', '检查');
  });
  for (const prefix of ['/review:branch', '$skill-name']) {
    const input = prefix + '  检查 [assistant-quote-1]';
    assert.equal(await translate(input, 'in'), input.replace('检查', 'Inspect'));
  }
  const text = '> [!NOTE]\n> Check\n\n[!WARNING] Check\n\n★ Insight ────\nCheck';
  assert.equal(await translate(text, 'out'), text.replaceAll('Check', '检查'));
  assert.doesNotMatch(calls.join(''), /review:branch|skill-name|assistant-quote|NOTE|WARNING|Insight/);
});

test('citations translate only the four prose fields, escape HTML and retain surrounding text', async () => {
  const calls = [];
  const translate = model((s) => {
    calls.push(s);
    return s.replaceAll('检查', 'Inspect').replaceAll('前文', 'Before').replaceAll('后文', 'After')
      .replaceAll('评论', 'Comment <new> & "quoted"');
  });
  const block = (citation) => '<assistant_citations>\nQuoted text\n' +
    JSON.stringify([{ id: 'keep-this-id', citation }], null, 2) + '\n</assistant_citations>';
  const input = { text: '检查', prefix: ' 前文', suffix: '后文 ', comment: '评论', offset: 18, label: '不改' };
  const source = '检查\n' + block(input) + '\n后文';
  const expected = block({ ...input, text: 'Inspect', prefix: ' Before', suffix: 'After ', comment: 'Comment <new> & "quoted"' })
    .replace('<new> &', '\\u003cnew\\u003e \\u0026');
  assert.equal(await translate(source, 'in'), 'Inspect\n' + expected + '\nAfter');
  assert.doesNotMatch(calls.join(''), /keep-this-id|不改|offset|Quoted text|assistant_citations/);
});

test('citation metadata and JSON whitespace outside translated strings stay byte-identical', async () => {
  const source = '<assistant_citations>\nReference\n[\n {"id":"a&b","citation":{"text":"检查","offset":1.0}}\n]\n</assistant_citations>';
  const translate = model((s) => s.replace('检查', 'Inspect'));
  assert.equal(await translate(source, 'in'), source.replace('检查', 'Inspect'));
});

// Change every visible word, including names and attributes if they leak.
function rendering(change = (s) => s) {
  const calls = [];
  const translate = model((source) => {
    calls.push(source);
    return change(source.replace(/⟦[^⟧]+⟧|[a-zA-Z]+/g, (word) => word.startsWith('⟦') ? word : '译'));
  });
  return async (source, expected, hidden) => {
    assert.equal(await translate(source, 'out'), expected);
    assert.equal(calls.length, 1);
    if (hidden) assert.doesNotMatch(calls[0], hidden);
  };
}

test('Codex directives keep machine attributes and expose the visible label', async () => {
  const file = ':codex-file-citation{path="/tmp/Source file" line_range_start=42}';
  const next = ':codex-followup[Continue]{prompt="Inspect {details} and retry"}';
  const artifact = '::artifact-template{artifact_kind="document" display_name="Brief" gallery_kind="document" skill_directory="/tmp/skills" skill_name="artifact-template-report"}';
  await rendering()(`Check ${file} ${next}\n${artifact}\n:other[Answer]{name="Example"}`,
    `译 ${file} ${next.replace('Continue', '译')}\n${artifact}\n:译[译]{译="译"}`, /codex|prompt|Source|artifact|Inspect/);
});

test('T3 questions retain both delimiter lines while their body and lookalikes translate', async () => {
  const open = ':::question_for_user{kind="choice"}';
  await rendering()(':::ordinary\nExplain\n' + open + '\nWhich option?\n- First\n:::',
    ':::译\n译\n' + open + '\n译 译?\n- 译\n:::', /question_for_user|choice/);
});

test('links, images, shortcuts and footnotes keep the exact definition identities', async () => {
  const defs = '[Guide]: <https://example.invalid/a b> "Title"\n[ref]: relative.png\n[^note]: Details';
  const source = '[Read][ref] ![View][ref] [Guide][] ![guide] [Alone] [^note]\n\n' + defs;
  await rendering()(source, '[译][ref] ![译][ref] [译][Guide] ![译][guide] [译] [^note]\n\n' +
    defs.replace('Details', '译'), /Title|relative|note|ref/);
  const guard = protect(source);
  assert.equal(guard.restore(guard.masked), source);
  await rendering()('See [Guide]\n\n[Guide]: file', '译 [译][Guide]\n\n[Guide]: file');
});

test('a reduced price stated the Chinese way keeps its number', async () => {
  let requests = 0;
  const translate = model((text) => {
    requests++;
    return text.includes('20%') ? '现在打 8 折。' : text.includes('15%') ? '现在打 85 折。' : text.includes('25%') ? '现在打七五折。' : '现在打 6 折。';
  });
  assert.equal(await translate('It is now 20% off.', 'out'), '现在打 8 折。');
  assert.equal(await translate('There is a 15% discount now.', 'out'), '现在打 85 折。');
  assert.equal(await translate('Take 25% off the price.', 'out'), '现在打七五折。');
  assert.equal(requests, 3);
  await translate('It is now 30% off today.', 'out');
  assert.ok(requests > 4, 'a wrong discount is checked again');
});

test('indented Chinese prose is translated and indented code stays', () => {
  const guard = protect('改成这样：\n\n    请先检查\n\n然后：\n\n    npm test');
  assert.deepEqual(guard.originals.map((entry) => entry.literal), ['    npm test']);
});

test('image punctuation, destinations and multiline HTML tags survive', async () => {
  const tag = '<span\n class="Example"\n title="Details > Example">';
  await rendering((s) => s.replaceAll('!', '！'))('Look! ![Preview](img(large).png) ![](empty.png) ' + tag + 'Description</span>',
    '译！ ![译](img(large).png) ![](empty.png) ' + tag + '译</span>', /Example|Details|img|span/);
});

test('task states, ordered numbers, table pipes and alignment are repaired before validation', async () => {
  const source = '- [x] Done\n- [ ] Pending\n23. Next\n24) Last\n\n| Name | State |\n| :--- | ---: |\n| Status: ready | Yes |\n\nNote: Today';
  const expected = '- [x] 译\n- [ ] 译\n23. 译\n24) 译\n\n| 译 | 译 |\n| :--- | ---: |\n| 译： 译 | 译 |\n\n译： 译';
  await rendering((s) => s.replace('[译]', '[ ]').replace('- [ ] 译\n- [ ]', '- [ ] 译\n- [x]')
    .replace(/\d+[.)]/g, '1.').replaceAll('|', '｜').replaceAll(':', '：').replaceAll('---', '--'))(source, expected);
});

test('inline math, indented code and code elements leave prices and list prose readable', async () => {
  const math = '$x$ and $E = mc^2$, $2 + y$, $ z $';
  const code = '<pre class="source">Keep\nthis</pre> <code>Other</code>';
  const sample = '    echo Keep\n    echo Other';
  await rendering()(`Use ${math}. Pay $5 and $10.\n\n${sample}\n\n${code}\n\n- List\n\n    Continue here`,
    `译 ${math.replace('and', '译')}. 译 \\$5 译 \\$10.\n\n${sample}\n\n${code}\n\n- 译\n\n    译 译`, /echo|Keep|Other|mc/);
});

test('issue and pull references keep their spelling while hashtags remain readable', async () => {
  await rendering((s) => s.replaceAll('#', '＃'))('See #7 and my-org/my.repo#42. Ask #Support',
    '译 #7 译 my-org/my.repo#42. 译 ＃译', /org|repo|42\./);
});

test('literal scans stay bounded on 200,000 characters per syntax family', () => {
  for (const pattern of [
    '[Terminal: ', ':codex-followup[A]{prompt="', ':::question_for_user{', '[Guide][', '[^footnote',
    '![alt](', '<span attr=', 'a'.repeat(500), 'a-', '|:---', '$5 and ', '<pre>', '<code title="', '\n    line\n', 'org/repo#',
  ]) {
    const text = pattern.repeat(Math.ceil(200000 / pattern.length)).slice(0, 200000);
    const start = performance.now();
    const guard = protect(text);
    assert.ok(performance.now() - start < 1000, pattern);
    assert.equal(guard.restore(guard.masked), text);
  }
});
