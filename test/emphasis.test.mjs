// Expected results were checked against both T3 renderers: the remark pipeline
// of the desktop app and the md4c build of the mobile app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairEmphasis } from '../src/emphasis.mjs';
import { makeTranslator } from '../src/translate.mjs';
import { PartialDisplayError } from '../src/protect.mjs';
import { translatorSettings } from '../src/config.mjs';

const check = (cases) => {
  for (const [source, value, expected] of cases) {
    assert.equal(repairEmphasis(value, source), expected, value);
    assert.equal(repairEmphasis(expected, source), expected, 'stable: ' + expected);
  }
};

test('closing Chinese punctuation moves behind the marker', () => {
  check([
    ['**In it:** the server', '**都在里面：**服务器指令', '**都在里面**：服务器指令'],
    ['**CI is red.** The commit', '**CI 为红色。**该提交', '**CI 为红色**。该提交'],
    ['**Really?** Yes', '**真的吗？！**是', '**真的吗**？！是'],
    ['***Key:*** text', '***重要：***正文', '***重要***：正文'],
    ['_Note:_ text', '_注意：_正文', '_注意_：正文'],
    ['~~Old:~~ new', '~~旧值：~~新值', '~~旧值~~：新值'],
    ['- **A:** x\n- **B:** y', '- **甲：**子\n- **乙：**丑', '- **甲**：子\n- **乙**：丑'],
    ['* **A:** x *"c"* d', '* **甲：**子*“丙”*丁', '* **甲**：子 *“丙”* 丁'],
    ['| **A:** x | *"b"* y |', '| **甲：**子 | *“乙”*丑 |', '| **甲**：子 | *“乙”* 丑 |'],
    ['> **A:** x', '> **甲：**子', '> **甲**：子'],
    ['**A\nb:** x', '**甲\n乙：**子', '**甲\n乙**：子'],
  ]);
});
test('other punctuation keeps its place and gets a space outside the marker', () => {
  check([
    ['change **"x"** now', '改动**“引号”**内容', '改动 **“引号”** 内容'],
    ['**A (B)** text', '**甲（乙）**内容', '**甲（乙）** 内容'],
    ['**50%** of it', '其中**50%**的', '其中**50%** 的'],
    ['**Done ✅** next', '**完成 ✅**下一步', '**完成 ✅** 下一步'],
    ['**A:** x', '**甲:**子', '**甲:** 子'],
    ['this _very_ big', '这_很_重要', '这 _很_ 重要'],
    ['**[a](https://a.b)** x', '**[甲](https://a.b)**子', '**[甲](https://a.b)** 子'],
  ]);
});
test('spans that lost or gained a space are separated again', () => {
  check([
    ['**A:** **B** c', '**甲：****乙**丙', '**甲：** **乙**丙'],
    ['x **A:** y', '子** 甲： **丑', '子 **甲**：丑'],
    ['**A:** x', '** 甲：**子', '**甲**：子'],
    ['**A:** x **b** y', '**甲：**子**乙**丑', '**甲**：子**乙**丑'],
  ]);
});
test('two approximate numbers do not strike out the text between them', () => {
  check([
    ['a (~1.5 GB), b (~447 MB)', '缓存（~1.5 GB）、更新（~447 MB）', '缓存（～1.5 GB）、更新（～447 MB）'],
    ['from ~5 GB to ~3 GB', '从~5 GB降到~3 GB', '从～5 GB降到～3 GB'],
    ['only ~5', '只有~5', '只有~5'],
    ['from ~5 to ~3', '从 ~5 到 ~3', '从 ~5 到 ~3'],
    ['~old~ 3 new', '~旧~3 个新', '~旧~3 个新'],
  ]);
});
test('valid emphasis and literal markers stay byte for byte', () => {
  for (const [source, value] of [
    ['**A** b', '**甲** 乙'],
    ['a **b** c', '甲**乙**丙'],
    ['**A:** `b`', '**甲：**`b`'],
    ['2**10 and 3**5', '2**10 和 3**5'],
    ['a * b * c', '甲 * 乙 * 丙'],
    ['5* rating', '5* 评级'],
    ['a \\*\\* b', '甲\\*\\*：乙'],
    ['`**a:**b` c', '`**甲：**乙` 丙'],
    ['* * *', '* * *'],
    [null, '函数__init__的'],
    [null, '密码****1234'],
    [null, '**没有结尾：正文'],
    [null, '**甲\n\n乙：**丙'],
  ])
    assert.equal(repairEmphasis(value, source), value);
});
test('long text with unmatched markers is handled in linear time', () => {
  const start = performance.now();
  repairEmphasis('**甲：乙 `~3 _丙 '.repeat(20000), 'a');
  repairEmphasis('甲：**乙'.repeat(40000));
  assert.ok(performance.now() - start < 3000);
});

function fixture(answer, context = false) {
  const requests = [];
  const settings = translatorSettings({ baseUrl: 'http://127.0.0.1:10000/v1', model: 'fake', context }, '');
  const translate = makeTranslator({ ...settings, provider: 'codex' }, async (_, options) => {
    const { messages } = JSON.parse(options.body);
    requests.push(messages);
    const content = answer(messages.at(-1).content.replace(/^Translate into .*\n/, ''));
    if (content instanceof Response) return content;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  return { translate, requests };
}
test('a marker next to a hidden literal is judged by the literal', async () => {
  const { translate } = fixture((s) => s.replace('File:', '文件：').replace(' is ready', '已就绪').replace('** ', '**'));
  assert.equal(await translate('**File:** src/a.mjs is ready', 'out'), '**文件**：src/a.mjs已就绪');
  assert.equal(await translate('**File:** `a.mjs` is ready', 'out'), '**文件：**`a.mjs`已就绪');
  assert.equal(await translate('**`a.mjs`** is ready', 'out'), '**`a.mjs`** 已就绪');
});
test('replies and their replay are repaired, the translator context is not rewritten', async () => {
  const { translate, requests } = fixture((s) => (s.startsWith('**Note') ? '**注意：**正文内容' : '第二条回复'), true);
  const id = { sessionId: 'thread-A' };
  assert.equal(await translate('**Note:** body text', 'out', id), '**注意**：正文内容');
  assert.equal(await translate('**Note:** body text', 'out', { ...id, replay: true }), '**注意**：正文内容');
  assert.equal(requests.length, 1);
  await translate('Second reply here', 'out', id);
  assert.equal(requests[1].at(-2).content, '**注意：**正文内容');
  translate.close();
});
test('Chinese replies are repaired, but nothing the user typed or the agent receives', async () => {
  const { translate, requests } = fixture(() => '**Focus:**check this');
  assert.equal(await translate('**重点：**已经完成', 'out'), '**重点**：已经完成');
  assert.equal(await translate('**重点：**已经完成', 'out', { user: true, replay: true }), '**重点：**已经完成');
  assert.equal(requests.length, 0);
  assert.equal(await translate('**重点：**检查这个', 'in'), '**Focus:**check this');
});
test('an incomplete translation is repaired too', async () => {
  const { translate } = fixture((s) =>
    s.includes('\n\n') || s.startsWith('This') ? s : s.startsWith('**Note') ? '**注意：**正文内容' : s
  );
  await assert.rejects(translate('**Note:** body text\n\nThis line always stays in English here.', 'out'), (error) => {
    assert.ok(error instanceof PartialDisplayError);
    assert.equal(error.display, '**注意**：正文内容\n\nThis line always stays in English here.');
    return true;
  });
});
