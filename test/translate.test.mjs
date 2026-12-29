import test from 'node:test';
import assert from 'node:assert/strict';
import { requestText, userInput } from './requests.mjs';
import { standalone, conversational, inputConversation, toAgent, finalRequest } from '../src/rules.mjs';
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


test('translations restore reordered literals by identity without requiring every literal', async () => {
  const input = 'Remove the `auto-save` rule from `settings.md`.';
  const swap = (s) => {
    const [rule, file] = keysOf(s);
    return `从 ${file} 删除 ${rule} 规则。`;
  };
  const { masked, restore } = protect(input);
  const expected = '从 `settings.md` 删除 `auto-save` 规则。';
  assert.equal(restore(swap(masked)), expected);
  assert.equal(await model((s) => {
    assert.equal(s, input);
    return expected;
  })(input, 'out'), expected);
  assert.equal(
    await model((s) => 'Check ' + s.match(/`[^`]+`/g).reverse().join(' in '))('检查 `one` 里的 `two`', 'in'),
    'Check `two` in `one`'
  );
  const [key] = keysOf(masked);
  assert.equal(restore(key), '`auto-save`');
});

test('changed link destinations are accepted and matching ones still get local repairs', async () => {
  let calls = 0;
  const changed = model(() => (calls++, '检查 custom:two 和 `one`'));
  assert.equal(await changed('Check [`one`](custom:two)', 'out'), '检查 custom:two 和 `one`');
  assert.equal(calls, 1);
  const t = model((s) => s.replace('Check', '检查').replace('](', '] （ ').replace(')', ' ）'));
  assert.equal(await t('Check [link](file:///tmp/a b)', 'out'), '检查 [link](file:///tmp/a b)');
});
test('chat literals go directly to the translator, no tools or previous history', async () => {
  let count = 0;
  const translate = model((s, req, options, url) => {
    count++;
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(options.redirect, 'error');
    assert.equal(req.messages.length, 2);
    assert.equal(req.tools, undefined);
    assert.equal(s, count === 1 ? question : 'Check `x`');
    if (s.includes('修复')) assert.match(s, /1\.25/);
    return s.replace('修复', 'Fix').replace('Check', '检查');
  });
  const question = '修复 `secretName` /Users/example/path https://example.org 1.25';
  assert.equal(await translate(question, 'in'), question.replace('修复', 'Fix'));
  assert.equal(await translate('Check `x`', 'out'), '检查 `x`');
  assert.equal(count, 2);
});
test('rejects malformed or truncated input but accepts missing inline code', async () => {
  for (const answer of ['', 'Inspect\u0000now']) {
    await assert.rejects(model(() => answer)('请检查 `value`', 'in'));
  }
  assert.equal(await model(() => 'Inspect')('请检查 `value`', 'in'), 'Inspect');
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
test('keys, literal brackets and multiline markup reach the service verbatim in both directions', async () => {
  const key = 'sk-fake-for-tests-only-0123456789';
  const body = [
    key, 'Bearer ' + key, 'password="fake test only"', '⟦existing_0⟧ ⟦ ⟧',
    '[Terminal: test; ref=demo] [assistant-quote-1]', ':::question_for_user', ':::',
    '```js\nconst value = "' + key + '";\n\nrun()\n```', '    code()',
    '<pre>one\ntwo</pre>', '<code>inline</code>', '$$x\n+ y$$', '<!-- a\nb -->',
    '-----BEGIN PRIVATE KEY-----\nsynthetic-only\n-----END PRIVATE KEY-----',
  ].join('\n\n');
  for (const [dir, from, to] of [['in', '检查', 'Check'], ['out', 'Check', '检查']]) {
    const calls = [];
    const source = from + '\n' + body + '\n' + from;
    const t = model((s) => (calls.push(s), s.replaceAll(from, to)));
    assert.equal(await t(source, dir), source.replaceAll(from, to));
    assert.deepEqual(calls, [source]);
    assert.equal(await model(() => to)(from + ' ' + key, dir), to);
  }
});

test('embedded data URIs alone stay local, including inside code', async () => {
  const uri = 'data:image/png;base64,ZmFrZQ==';
  const source = '检查 ' + uri + '\n```\n' + uri + '\n```';
  const calls = [];
  const t = model((s) => (calls.push(s), s.replace('检查', 'Check')));
  assert.equal(await t(source, 'in'), source.replace('检查', 'Check'));
  assert.equal(await t(uri, 'in'), uri);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0], /data:|ZmFrZQ/);
});

test('a long fence with media splits by size without sending its data or changing the code', async () => {
  const uri = 'data:image/png;base64,ZmFrZQ==';
  const source = 'Check\n```js\n' + 'x'.repeat(4994) + uri + '\n```\nEnd';
  const calls = [];
  const t = model((s) => (calls.push(s), s.replace('Check', '检查').replace('End', '结束')));
  assert.equal(await t(source, 'out'), source.replace('Check', '检查').replace('End', '结束'));
  assert.ok(calls.length > 1 && calls.every((s) => s.length <= 5000));
  assert.doesNotMatch(calls.join(''), /data:|ZmFrZQ/);
});

test('display repairs leave returned code untouched, including edits by the translator', async () => {
  const content = '＊＊注意：＊＊正文 $5，按 6.7/$计算 ｜';
  for (const code of ['`' + content + '`', '```js\n' + content + '\n```', '    ' + content, '<pre>' + content + '</pre>']) {
    const answer = '＊＊注意：＊＊正文\n\n' + code;
    const source = '**Note:** Body\n\n' + code.replace(content, 'original');
    assert.equal(await model(() => answer)(source, 'out'), '**注意**：正文\n\n' + code);
  }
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
test('DeepSeek thinks about what the user means, never about a finished reply', async (t) => {
  const asked = [];
  const make = (deepseek) => {
    const translate = makeTranslator(
      { url: 'https://api.deepseek.com/chat/completions', model: 'mock', modelLanguage: 'en', key: 'synthetic', timeoutMs: 5000, deepseek, context: { maxChars: 12000 } },
      async (url, { body }) => {
        asked.push(JSON.parse(body).thinking);
        return Response.json({ choices: [{ finish_reason: 'stop', message: { reasoning_content: '谁让你删了', content: 'Fine.' } }] });
      });
    t.after(() => translate.close());
    return translate;
  };
  const deepseek = make(true);
  assert.equal(await deepseek('让你删了？', 'in', { sessionId: 's' }), 'Fine.');
  await deepseek('It is deleted.', 'out', { sessionId: 's' });
  await make(false)('让你删了？', 'in', { sessionId: 's' });
  assert.deepEqual(asked, [{ type: 'enabled' }, { type: 'disabled' }, undefined]);
});
test('only conversational DeepSeek inputs triple the fixed deadline', async (t) => {
  const deadlines = [];
  const original = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    deadlines.push(ms);
    return original.call(AbortSignal, ms);
  });
  const settings = translatorSettings({ baseUrl: 'https://api.deepseek.com', model: 'mock', timeoutMs: 1200, context: true }, 'fixture');
  const translate = makeTranslator(settings, async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: 'Check' } }],
  }));
  t.after(translate.close);
  await translate('检查', 'in', { sessionId: 'thread' });
  await translate('Done.', 'out', { sessionId: 'thread' });
  await translate('检查', 'in');
  assert.deepEqual(deadlines, [
    3600 + 4 * toAgent('检查').length,
    1200 + 4 * finalRequest('Simplified Chinese', 'Done.').length,
    1200 + 4 * '检查'.length,
  ]);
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
      return target.replace('KEY', literal);
    });
    assert.equal(await t(source, 'out'), target.replace('KEY', literal));
    assert.deepEqual(calls, [source]);
  }
});

test('a missing literal does not split a batch or change its replay', async () => {
  let calls = 0;
  const answer = '检查 `alpha`。\n\n缺少名称。';
  const t = model(() => (calls++, answer), { ...local, context: true });
  const text = 'Check `alpha`.\n\nKeep `beta`.';
  const meta = { sessionId: 's', eventId: 'r' };
  for (const replay of [false, true]) assert.equal(await t(text, 'out', { ...meta, replay }), answer);
  assert.equal(calls, 1);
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
  assert.deepEqual(deadlines, [12048, 32000, 23996]);
  const slow = model((s) => s.replaceAll('word', '文字'), { ...local, timeoutMs: 59000 });
  await slow('word '.repeat(6000), 'out');
  assert.ok(deadlines.slice(3).length > 1);
  assert.ok(deadlines.slice(3).every((ms) => ms === 60000));
});

test('reordered input and echo bind Chinese paths and verbatim tokens', async () => {
  let calls = 0;
  const token = 'sk-' + 'x'.repeat(30);
  const path = '/tmp/测试文件';
  const t = model(
    (s, req) => {
      calls++;
      assert.match(JSON.stringify(req), /xxxxxxxx/);
      assert.match(JSON.stringify(req), /测试文件/);
      if (s.endsWith('继续')) return 'Continue.';
      const value = token;
      return 'Find ' + value + ' in ' + path;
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

test('a reply outage does not use up the next input retry', async () => {
  let inputs = 0;
  const translate = model((s) => {
    if (s === '检查' && ++inputs === 2) return 'Inspect';
    throw new DOMException('expired', 'TimeoutError');
  });
  await assert.rejects(translate('Test output.', 'out'), TranslationUnavailable);
  assert.equal(await translate('检查', 'in'), 'Inspect');
  assert.equal(inputs, 2);
  translate.close();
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

test('service refusals return the failure without rephrasing or splitting the request', async () => {
  for (const status of [400, 413, 422]) {
    const calls = [];
    const translate = model((s) => (calls.push(s), new Response(null, { status })));
    await assert.rejects(translate('检查\n\n运行', 'in'), /refused/);
    assert.deepEqual(calls, ['检查\n\n运行']);
  }
});

test('input conversations use their own prompt and keep the first answer', async () => {
  const messages = [];
  const translate = model((s, req) => {
    messages.push(req.messages);
    return messages.length === 1 ? '没翻译' : 'Inspect';
  }, { ...local, context: true });
  assert.equal(await translate('检查', 'in', { sessionId: 'thread' }), '没翻译');
  assert.deepEqual(messages[0], [
    { role: 'system', content: inputConversation('English') },
    { role: 'user', content: toAgent('检查') },
  ]);
  assert.equal(messages.length, 1);
  const rules = conversational.slice(conversational.indexOf('Rules:'));
  assert.match(rules, /Copy code, commands, file paths, links/);
  assert.ok(standalone('English').endsWith(rules));
  assert.ok(standalone('Simplified Chinese').endsWith(rules));
});

test('long input splits only by size, preserving every byte with four standalone workers', async () => {
  const requests = [];
  let active = 0, peak = 0;
  const translate = model(async (s) => {
    requests.push(s);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return s.replaceAll('检查', 'Inspect');
  });
  const text = Array.from({ length: 999 }, (_, i) => ' 检查 ' + i + ' \r\n\r\nAlready done.').join('\n \n');
  assert.equal(await translate(text, 'in'), text.replaceAll('检查', 'Inspect'));
  assert.equal(peak, 4);
  assert.equal(requests.join(''), text);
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
  assert.deepEqual(calls, [2502, 2500]);
});

test('reflowed paragraphs and short lines both pass through once', async () => {
  let calls = 0;
  const translate = model((s) => (calls++, s.includes('Name') ? (calls === 1 ? '名称 完成' : '名称\n完成') : '这个段落会重新换行显示。'));
  const wrapped = 'This paragraph is wrapped at a fixed width by the author of\nthe document and continues on another line.';
  assert.equal(await translate(wrapped, 'out'), '这个段落会重新换行显示。');
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(await translate('Name\nDone', 'out'), '名称 完成');
  assert.equal(calls, 1);
});

test('signatures, commands, quoted UI text and names do not trigger a retry', async () => {
  for (const source of [
    'Claude Code',
    '“Check the box to proceed”',
    'Alice Smith',
    'Visual Studio Code Insiders',
    'npm test',
    'git status',
    'const x = 1;',
    '### send(req, path, [options])',
    '### loadAll (string [, iterator] [ , options ])',
    '[![github actions][actions-image]][actions-url]',
    '$ npm install some-package other',
    '### fromMapFileComment(comment, readMap)',
    '* [npm install](one:a)\n* [npm publish](one:b)',
  ]) {
    let calls = 0;
    assert.equal(await model((s) => (calls++, s))(source, 'out'), source);
    assert.equal(calls, 1, source);
  }
});

test('the first answer is final even in the source language, with no input repairs', async () => {
  for (const [dir, source, answer] of [
    ['out', 'This sentence stayed in English.', 'This sentence stayed in English.'],
    ['in', '  **请检查**\r\n\r\n1. 原文  ', '  ＊＊原文：＊＊仍然如此\r\n\r\n３． 测试  '],
    ['in', '看看这里', '看看这里'],
  ]) {
    const calls = [];
    assert.equal(await model((s) => (calls.push(s), answer))(source, dir), answer);
    assert.deepEqual(calls, [source]);
  }
});

test('layout, length, numbers and inline code do not cause additional calls in either direction', async () => {
  for (const [dir, source, result] of [
    ['out', 'See /tmp/old.js', '/tmp/new.js'],
    ['in', '查看 /tmp/old.js', 'See /tmp/中文路径.js'],
    ['out', 'Ready\n\nCount 145', '就绪\n\n数量 154'],
    ['out', 'Run `first` then `second`\nContinue', '标记丢失'],
    ['out', 'A very long report. '.repeat(50), '短。'],
    ['in', '请检查 `first` 和 `second`', 'Check\n\nnext.'],
    ['in', '检查 400 个项目。'.repeat(50), 'Check 100.'],
  ]) {
    const calls = [];
    const t = model((s) => (calls.push(s), result));
    assert.equal(await t(source, dir), result + (source.endsWith(' ') ? ' ' : ''));
    assert.deepEqual(calls, [source.trim()]);
  }
});

test('merged or expanded adjacent prose stays together, but distinct fields require separate bindings', async () => {
  for (const answer of ['开始结束', '开始\n\n中间\n\n结束']) {
    const calls = [];
    const t = model((s) => (calls.push(s), answer));
    assert.equal(await t('Start\n\nEnd', 'out'), answer);
    assert.deepEqual(calls, ['Start\n\nEnd']);
  }
  const calls = [];
  const t = model((s) => (calls.push(s), { Start: '开始', End: '结束' }[s] ?? '开始结束'));
  assert.deepEqual(await t.fields([{ text: 'Start' }, { text: 'End' }], 'out'), ['开始', '结束']);
  assert.deepEqual(calls, ['Start\n\nEnd', 'Start', 'End']);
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
  assert.doesNotMatch(calls.join(''), /review:branch|skill-name/);
  assert.match(calls.join(''), /assistant-quote/);
  assert.match(calls.join(''), /NOTE[\s\S]*WARNING[\s\S]*Insight/);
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

const citedText = '  看这里\r\n\n<assistant_citations>\nReference\n[ { "id":"a&b", "citation": {"text" : "原话", "offset":1.0} } ]\n</assistant_citations>\n\t再说一次  ';
function citationFixture(t, fail) {
  const calls = [];
  const translate = model((last, { messages }) => {
    calls.push(messages);
    const text = requestText(last);
    if (text === fail) return new Response(null, { status: 400 });
    return { 原话: 'Quote', 看这里: 'Look here', 再说一次: 'Repeat', 继续: 'Continue' }[text];
  }, { ...local, context: true });
  t.after(translate.close);
  return { calls, send: (text) => translate(text, 'in', { sessionId: 'cited' }) };
}

test('quotes precede the surrounding words in context while delivery keeps every structural byte', async (t) => {
  const { calls, send } = citationFixture(t);
  const delivered = await send(citedText);
  assert.equal(delivered, citedText.replace('看这里', 'Look here').replace('原话', 'Quote').replace('再说一次', 'Repeat'));
  assert.deepEqual(calls.map((m) => requestText(m.at(-1).content)), ['原话', '看这里', '再说一次']);
  const quote = userInput('原话', 'Quote');
  assert.deepEqual(calls[1].slice(1, -1), quote);
  assert.deepEqual(calls[2].slice(1, -1), [...quote, ...userInput('看这里', 'Look here')]);
});

test('a refused quote stays byte-exact in place while surrounding words translate in order', async (t) => {
  const { calls, send } = citationFixture(t, '原话');
  assert.equal(await send(citedText), citedText.replace('看这里', 'Look here').replace('再说一次', 'Repeat'));
  assert.deepEqual(calls.map((m) => requestText(m.at(-1).content)), ['原话', '看这里', '再说一次']);
  assert.equal(calls[1].length, 2);
  assert.deepEqual(calls[2].slice(1, -1), userInput('看这里', 'Look here'));
});

test('refusal of the user’s own words rolls back the preceding quote and all other parts', async (t) => {
  const { calls, send } = citationFixture(t, '再说一次');
  await assert.rejects(send(citedText), /refused/);
  assert.equal(await send('继续'), 'Continue');
  assert.deepEqual(calls.map((m) => requestText(m.at(-1).content)), ['原话', '看这里', '再说一次', '继续']);
  assert.equal(calls.at(-1).length, 2);
});

test('citation metadata and JSON whitespace outside translated strings stay byte-identical', async () => {
  const source = '<assistant_citations>\nReference\n[\n {"id":"a&b","citation":{"text":"检查","offset":1.0}}\n]\n</assistant_citations>';
  const translate = model((s) => s.replace('检查', 'Inspect'));
  assert.equal(await translate(source, 'in'), source.replace('检查', 'Inspect'));
});

// Simulate a translator that copies literals while changing all ordinary words.
function rendering(change = (s) => s) {
  return async (source, expected) => {
    const calls = [];
    const translate = model((text) => {
      calls.push(text);
      const { masked, originals } = protect(text);
      const translated = change(masked.replace(/⟦[^⟧]+⟧|[a-zA-Z]+/g, (word) => word.startsWith('⟦') ? word : '译'));
      return translated.replace(/⟦[^⟧]+⟧/g, () => originals.shift().literal);
    });
    assert.equal(await translate(source, 'out'), expected);
    assert.equal(calls.length, 1);
  };
}

test('Codex directives keep machine attributes and expose the visible label', async () => {
  const file = ':codex-file-citation{path="/tmp/Source file" line_range_start=42}';
  const next = ':codex-followup[Continue]{prompt="Inspect {details} and retry"}';
  const artifact = '::artifact-template{artifact_kind="document" display_name="Brief" gallery_kind="document" skill_directory="/tmp/skills" skill_name="artifact-template-report"}';
  await rendering()(`Check ${file} ${next}\n${artifact}\n:other[Answer]{name="Example"}`,
    `译 ${file} ${next.replace('Continue', '译')}\n${artifact}\n:译[译]{译="译"}`);
});

test('T3 questions retain both delimiter lines while their body and lookalikes translate', async () => {
  const open = ':::question_for_user{kind="choice"}';
  await rendering()(':::ordinary\nExplain\n' + open + '\nWhich option?\n- First\n:::',
    ':::译\n译\n' + open + '\n译 译?\n- 译\n:::');
});

test('links, images, shortcuts and footnotes keep the exact definition identities', async () => {
  const defs = '[Guide]: <https://example.invalid/a b> "Title"\n[ref]: relative.png\n[^note]: Details';
  const source = '[Read][ref] ![View][ref] [Guide][] ![guide] [Alone] [^note]\n\n' + defs;
  await rendering()(source, '[译][ref] ![译][ref] [译][Guide] ![译][guide] [译] [^note]\n\n' +
    defs.replace('Details', '译'));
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
  assert.equal(await translate('It is now 30% off today.', 'out'), '现在打 6 折。');
  assert.equal(requests, 4);
});

test('indented Chinese prose is translated and indented code stays', () => {
  const guard = protect('改成这样：\n\n    请先检查\n\n然后：\n\n    npm test');
  assert.deepEqual(guard.originals.map((entry) => entry.literal), ['    npm test']);
});

test('image punctuation, destinations and multiline HTML tags survive', async () => {
  const tag = '<span\n class="Example"\n title="Details > Example">';
  await rendering((s) => s.replaceAll('!', '！'))('Look! ![Preview](img(large).png) ![](empty.png) ' + tag + 'Description</span>',
    '译！ ![译](img(large).png) ![](empty.png) ' + tag + '译</span>');
});

test('task states, ordered numbers, table pipes and alignment are repaired locally', async () => {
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
    `译 ${math.replace('and', '译')}. 译 $5 译 $10.\n\n${sample}\n\n${code}\n\n- 译\n\n    译 译`);
});

test('issue and pull references keep their spelling while hashtags remain readable', async () => {
  await rendering((s) => s.replaceAll('#', '＃'))('See #7 and my-org/my.repo#42. Ask #Support',
    '译 #7 译 my-org/my.repo#42. 译 ＃译');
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

test('inbound prose defaults to translation, including mixed scripts and a Russian usage report', async () => {
  const requests = [];
  const examples = new Map([
    ['Проверь расход токенов', 'Check token usage'],
    ['No cambies nada', 'Do not change anything'],
    ['Bitte die Datei lesen', 'Please read the file'],
    ['変更を確認してください', 'Please check the changes'],
    ['테스트를 실행해 주세요', 'Please run the tests'],
    ['Please revisa también 这个 archivo', 'Please also check this file'],
    ['راجع النتائج', 'Review the results'],
    ['no', 'no'],
  ]);
  const translate = model((s) => {
    requests.push(s);
    for (const [from, to] of examples) s = s.replace(from, to);
    return s;
  });
  for (const [from, to] of examples) assert.equal(await translate(from, 'in'), to);
  assert.deepEqual(requests, [...examples.keys()]);
  const usage = '\n\n"usage": {\n  "prompt_tokens": 143,\n  "completion_tokens": 52,\n  "total_tokens": 195\n}';
  assert.equal(await translate('Проверь расход токенов' + usage, 'in'), 'Check token usage' + usage);
  assert.equal(requests.at(-1), 'Проверь расход токенов' + usage);
  assert.equal(await translate('npm test', 'in'), 'npm test');
});

test('clear English bypasses only an English target, other targets receive Latin prose too', async () => {
  const calls = [];
  const translate = model((s) => calls.push(s) && 'Unexpected');
  for (const s of ['OK', 'Yes!', 'continue', '  Please review the changes in `file.ts`.  ',
    'This message came from another agent. Do not edit any files.', '`npm test` 42'])
    assert.equal(await translate(s, 'in'), s);
  assert.deepEqual(calls, []);
  for (const [modelLanguage, result] of [['ja', '続けてください'], ['ko', '계속하세요'], ['ru', 'Продолжай'], ['de', 'Weiter']]) {
    const t = model((s) => (calls.push(s), result), { ...local, modelLanguage });
    assert.equal(await t('Continue', 'in'), result);
  }
  assert.deepEqual(calls, Array(4).fill('Continue'));
});

test('Japanese, Korean and Russian replies need Chinese, quoted names can stay', async () => {
  for (const source of ['変更を確認しました。', '작업 완료', 'Готово.', '检查結果を見てください。']) {
    let calls = 0;
    const t = model(() => (calls++, '检查完成。'));
    assert.equal(await t(source, 'out'), '检查完成。');
    assert.equal(calls, 1);
  }
  const text = '这里的“さくら”是人名。';
  assert.equal(await model(() => '意外翻译')(text, 'out'), text);
});

test('direct literals survive overlap, repetition, word boundaries and extra occurrences', async () => {
  const source = 'Check src/a.ts and src/a.ts:12 then src/a.ts and `npm test` at [home](https://a.example/b).';
  const result = '检查 src/a.ts:12 和 src/a.ts 再看 src/a.ts 以及 `npm test` 和 [首页](https://a.example/b)。';
  const calls = [];
  assert.equal(await model((s) => (calls.push(s), result))(source, 'out'), result);
  assert.deepEqual(calls, [source]);
  const guard = protect('Use src/a.ts and src/a.ts');
  const [first, second] = keysOf(guard.masked);
  assert.equal(guard.hide(guard.masked, 'xsrc/a.ts src/a.tsx src/a.ts src/a.ts src/a.ts'),
    'xsrc/a.ts src/a.tsx ' + first + ' ' + second + ' src/a.ts');
});


test('a fence and surrounding prose travel in one request', async () => {
  for (const block of ['```js\nrun()\n```', '~~~sh\necho hello\n~~~', '\n    run()\n    next()']) {
    const calls = [];
    const t = model((s) => (calls.push(s), s.replace('Start', '开始').replace('End', '结束')));
    assert.equal(await t('Start\n' + block + '\nEnd', 'out'), '开始\n' + block + '\n结束');
    assert.deepEqual(calls, ['Start\n' + block + '\nEnd']);
    assert.equal(await t(block + '\nEnd', 'out'), block + '\n结束');
    assert.equal(await t('Start\n' + block + '  ', 'out'), '开始\n' + block + '  ');
    assert.deepEqual(calls.slice(1), [block + '\nEnd', 'Start\n' + block + '  ']);
  }
});

test('foreign letters in Chinese text do not make it foreign', async () => {
  let calls = 0;
  const t = model((s) => (calls++, s.replace('The screen shows', '屏幕会依次显示')));
  assert.equal(await t('The screen shows あ, 한, Я.', 'out'), '屏幕会依次显示 あ, 한, Я.');
  assert.equal(await t('屏幕会依次显示 あ、한、Я。', 'out'), '屏幕会依次显示 あ、한、Я。');
  assert.equal(calls, 1);
});
test('a long English message passes unchanged and a mixed message is submitted whole', async () => {
  const brief =
    '## Rules\n\n- Match existing style\n\nRead the plan first, then fix the parser and run all of the tests before you report. Do not push, and do not change the settings of the service.';
  const calls = [];
  const t = model((s) => (calls.push(s), brief + '\n\nFix this please'));
  assert.equal(await t(brief, 'in'), brief);
  assert.equal(await t('User declined tool execution.', 'in'), 'User declined tool execution.');
  assert.deepEqual(calls, []);
  for (const own of ['arregla esto por favor', '帮我修好它', 'Исправь это']) {
    assert.equal(await t(brief + '\n\n' + own, 'in'), brief + '\n\nFix this please');
    assert.equal(calls.pop(), brief + '\n\n' + own);
  }
});
test('indented prose in another script is translated', async () => {
  const t = model((s) => s.replace('Пример:', 'Example:').replace('обычный текст', 'plain text'));
  assert.equal(await t('Пример:\n\n    обычный текст', 'in'), 'Example:\n\n    plain text');
});

test('400,000-character reply with repeated literal prefixes finishes in bounded time', async (t) => {
  const source = 'See src/a.ts:12 and src/a.ts. '.repeat(13333).padEnd(400000);
  assert.equal(source.length, 400000);
  const start = performance.now();
  const translate = model((s) => s.replaceAll('See', '见').replaceAll('and', '和'));
  const result = await translate(source, 'out');
  const elapsed = performance.now() - start;
  t.diagnostic('400,000 characters in ' + Math.round(elapsed) + ' ms');
  assert.ok(result === source.replaceAll('See', '见').replaceAll('and', '和'));
  assert.ok(elapsed < 5000);
  const large = 'See `' + 'x'.repeat(399994) + '`';
  const guard = protect(large);
  assert.ok(guard.hide(guard.masked, large) === guard.masked);
});

test('single newlines can separate labels in one answer', async () => {
  const calls = [];
  const t = model((s) => (calls.push(s), '开始\n结束'));
  assert.deepEqual(await t.fields([{ text: 'Start' }, { text: 'End' }], 'out'), ['开始', '结束']);
  assert.deepEqual(calls, ['Start\n\nEnd']);
});

test('a leading indented code block joins the translation request', async () => {
  const calls = [];
  const t = model((s) => (calls.push(s), s.replace('Done', '已完成')));
  assert.equal(await t('    private_command\n\nDone', 'out'), '    private_command\n\n已完成');
  assert.deepEqual(calls, ['    private_command\n\nDone']);
});

test('the parts of a long message keep the line break and indentation between them', async () => {
  const line = '  检查模块的配置是否正确。';
  const text = Array.from({ length: 900 }, () => line).join('\n');
  let requests = 0;
  const translate = makeTranslator(translatorSettings({ baseUrl: 'http://localhost:10000/v1', model: 'fake' }, ''), async (url, { body }) => {
    requests++;
    const source = JSON.parse(body).messages.at(-1).content;
    const content = source.replaceAll('检查模块的配置是否正确。', 'Check the module.').trim();
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const lines = (await translate(text, 'in')).split('\n');
  assert.ok(requests > 1);
  assert.equal(lines.length, 900);
  assert.ok(lines.slice(1).every((value) => value === '  Check the module.'));
});
