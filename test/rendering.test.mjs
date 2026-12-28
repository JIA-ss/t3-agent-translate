// What T3 shows for a translation with Chinese typography in its Markdown.
// Expected results were checked against the parsers of its desktop and mobile
// apps. Each case must be right without a second request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { separateLiterals } from '../src/spacing.mjs';
import { protect } from '../src/protect.mjs';
import { makeTranslator } from '../src/translate.mjs';
import { translatorSettings } from '../src/config.mjs';

function fixture(answer) {
  let calls = 0;
  const settings = translatorSettings({ baseUrl: 'http://127.0.0.1:10000/v1', model: 'fake' }, '');
  const translate = makeTranslator({ ...settings, provider: 'claude' }, async (_, options) => {
    calls++;
    const keys = protect(JSON.parse(options.body).messages.at(-1).content).originals.map((e) => e.literal);
    const content = answer.replace(/@K/g, () => keys.shift());
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { translate, calls: () => calls };
}
const shows = async (cases) => {
  for (const [source, answer, expected] of cases) {
    const { translate, calls } = fixture(answer);
    assert.equal(await translate(source, 'out'), expected);
    assert.equal(calls(), 1, source);
  }
};

test('headings, lists, quotes and task boxes keep their Markdown opening', () =>
  shows([
    ['## Title here\ntext here', '##这里是标题\n这里是正文', '## 这里是标题\n这里是正文'],
    ['### Title here', '＃＃＃ 这里是标题', '### 这里是标题'],
    ['1. first item\n2. second item', '1。第一项\n2。第二项', '1. 第一项\n2. 第二项'],
    ['1. first item\n2. second item', '１．第一项\n2、第二项', '1. 第一项\n2. 第二项'],
    ['- first item\n- second item', '-第一项\n• 第二项', '- 第一项\n- 第二项'],
    ['- **First** item\n- second item', '- **第一**项\n- 第二项', '- **第一**项\n- 第二项'],
    ['> quoted text here', '＞引用的文字', '> 引用的文字'],
    ['> - quoted text here\n> - more text', '> 引用的文字\n> 更多文字', '> - 引用的文字\n> - 更多文字'],
    ['- [ ] first task\n- [x] second task', '- 【 】第一个任务\n- ［x］ 第二个任务', '- [ ] 第一个任务\n- [x] 第二个任务'],
    ['- first item\n  - nested item\n  > quoted text', '- 第一项\n- 嵌套项\n> 引用的文字', '- 第一项\n  - 嵌套项\n  > 引用的文字'],
  ]));
test('numbers that belong to the text are not taken for list markers', async () => {
  const guard = protect('1. 3.5 GB is free\n2. 2 or 3 remain');
  for (const lost of ['3.5 GB 可用\n2、3 个剩余', '1.5 GB 可用\n还剩 2 或 3 个'])
    assert.equal(guard.tidy(guard.masked, lost).split('\n')[0], lost.split('\n')[0]);
  const list = protect('- -5 degrees outside');
  assert.equal(list.tidy(list.masked, '-5 度'), '-5 度');
});
test('hard line breaks, table dividers and full-width markers are restored', () =>
  shows([
    ['Name: first  \nPlace: second', '名称：第一\n地点：第二', '名称：第一  \n地点：第二'],
    ['Name first\\\nPlace second', '名称第一\n地点第二', '名称第一\\\n地点第二'],
    ['| Check | Result |\n|:---|---:|\n| Build | It works |', '| 检查 | 结果 |\n|---|---|---|\n| 构建 | 正常 |', '| 检查 | 结果 |\n|:---|---:|\n| 构建 | 正常 |'],
    ['**Bold text** is here', '＊＊粗体文字＊＊在这里', '**粗体文字**在这里'],
    ['See [the page](https://a.b/c) for more', '请见【该页面】（@K）了解更多', '请见[该页面](https://a.b/c)了解更多'],
  ]));
test('addresses, paths and formulas are separated from Chinese text', () =>
  shows([
    ['See https://a.b/c for more details', '请见@K了解更多详情', '请见https://a.b/c 了解更多详情'],
    ['Open **https://a.b/c** right now', '请打开**@K**即可', '请打开**https://a.b/c** 即可'],
    ['See https://a.b/c, then go on', '请见@K，然后继续', '请见https://a.b/c，然后继续'],
    ['See www.a.com for more details', '请见@K了解更多', '请见 www.a.com 了解更多'],
    ['Send mail to a@b.com right now', '立即发邮件到@K即可', '立即发邮件到 a@b.com 即可'],
    ['Open /Users/x/a.ts:12 right now', '立即打开@K即可', '立即打开 /Users/x/a.ts:12 即可'],
    ['The variable $x$ is free', '变量@K是自由的', '变量 $x$ 是自由的'],
    ['Run `npm test` right now', '立即执行@K即可', '立即执行`npm test`即可'],
    ['This is _very_ important here', '这_非常_重要', '这 _非常_ 重要'],
  ]));
test('amounts stay as they are unless T3 would read them as a formula', () =>
  shows([
    ['It went from $5 to $3 per seat', '每席位从$5降到$3', '每席位从$5降到$3'],
    ['It costs **$5** and then **$3** later', '价格 **$5**，之后 **$3**', '价格 **$5**，之后 **$3**'],
    ['It costs $5 per seat', '每席位$5', '每席位$5'],
    ['It costs $5 at a rate of 6.7 per $ now', '费用为$5，按 6.7/$计算', '费用为\\$5，按 6.7/$计算'],
    ['It costs $5 here\nat a rate of 6.7 per $ now', '这里$5\n按 6.7/$计算', '这里$5\n按 6.7/$计算'],
    ['Set $HOME and $PATH right now', '请设置@K和@K变量', '请设置$HOME和 $PATH变量'],
  ]));
test('text that T3 shows correctly is not changed', async () => {
  for (const text of [
    '黑名单/Turnstile/限流，以及限流/SLA/回退',
    '接口/api/v1/users返回 200，见（甲）/IP/环境',
    '价格为 $5、$3 和 **$20**，约 ¥6.7',
    '一般 **40~45°C**，木地板 **40~43°C**',
    '| 约 ~25 行 | **高** | 约 ~1 KB |',
    '**注意：** 正文，点击 **“重试”** 按钮，**重点**内容',
    '速度 $速度=距离/时间$ 已知',
  ])
    assert.equal(await fixture('').translate(text, 'out'), text);
  assert.equal(await fixture('').translate('约（~5 GB）和（~3 GB）', 'out'), '约（～5 GB）和（～3 GB）');
});
test('formulas with Chinese inside are kept, also next to amounts', async () => {
  for (const text of [
    '热量 $Q_{\\text{收}} < Q_{\\text{支}}$ 时，$T_{\\text{地}}$ 下降',
    '$$\\text{售价} = \\frac{10000}{1 - 6\\%}$$',
    '其中 $5 \\times T_{\\text{地}}$ 与 $x$',
  ])
    assert.equal(await fixture('').translate(text, 'out'), text);
  assert.equal(
    await fixture('').translate('从$5降到$3，其中 $T_{\\text{地}}$ 不变', 'out'),
    '从$5降到$3，其中 $T_{\\text{地}}$ 不变'
  );
});
test('labels that T3 shows without Markdown get no backslash', async () => {
  const { translate } = fixture('从$5降到$3');
  const [label] = await translate.fields([{ text: 'Go from $5 to $3 now' }], 'out');
  assert.equal(label, '从$5降到$3');
  const rate = fixture('$5，按 6.7/$计算').translate;
  const [shown] = await rate.fields([{ text: 'It is $5 at 6.7 per $ now' }], 'out');
  assert.equal(shown, '$5，按 6.7/$计算');
});
test('long texts are repaired in linear time', () => {
  for (const pattern of ['从$5降到', '见⟦a_1⟧了', '⟦a_1⟧**', '＊＊甲', '1。甲\n', '【甲】（', '[甲（']) {
    const text = pattern.repeat(Math.ceil(400000 / pattern.length));
    const start = performance.now();
    separateLiterals(text, () => 'https://a.b');
    const guard = protect('text');
    guard.tidy('text', text);
    guard.tidy(text, text);
    assert.ok(performance.now() - start < 3000, pattern);
  }
});
