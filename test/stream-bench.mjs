// Compare with a second checkout by passing its root as the first argument.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { completion } from './loopback.mjs';

const paragraph = 'We checked the queue and recorded the result before the next run. ';
const reply = [
  '# Status report',
  paragraph.repeat(3).trim(),
  '- Check the input\n  - Check the output\n  - Check the result\n- Save the report',
  '| Name | Status |\n| --- | --- |\n| Output | Ready |\n| Input | Ready |',
  '```js\nconst ready = true;\n\nconsole.log(ready);\n```',
  paragraph.repeat(12).trim(),
].join('\n\n');
const translate = (text) => text.replace(/We checked the queue and recorded the result before the next run\./g, '我们检查了队列，并在下次运行前记录了结果。')
  .replace(/Status report/g, '状态报告').replace(/Check the /g, '检查').replace(/Save the report/g, '保存报告')
  .replace(/input/gi, '输入').replace(/output/gi, '输出').replace(/result/g, '结果')
  .replace(/Status/g, '状态').replace(/Ready/g, '就绪').replace(/Name/g, '名称');
const server = createServer(async (req, res) => {
  let body = '';
  for await (const data of req) body += data;
  const last = JSON.parse(body).messages.at(-1).content;
  await wait(Number(req.url.slice(1)));
  completion(res, translate(last.replace(/^Translate into Simplified Chinese:\n/, '')));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const roots = process.argv[2] ? [process.argv[2], '.'] : ['.'];
const versions = [];
for (const root of roots) {
  const load = (name) => import(pathToFileURL(resolve(root, 'src', name + '.mjs')));
  versions.push({ root, ...(await load('launch')), ...(await load('framing')) });
}
const tokens = reply.match(/\w+|[^\w\s]|\s+/g);
async function run({ root, createAdapter, JsonLines }, provider, delay, speed) {
  let requests = 0;
  const a = createAdapter(provider, {
    model: 'loopback', modelLanguage: 'en', context: { maxChars: 24000 },
    timeoutMs: 6000, url: 'http://127.0.0.1:' + server.address().port + '/' + delay,
  }, (...args) => { requests++; return fetch(...args); });
  const wire = new JsonLines(a.rewriteOutput, undefined, undefined, { output: true, flush: a.flushOutput });
  let shown = '', first, last = 0, gap = 0;
  const start = performance.now();
  wire.on('data', (data) => {
    const frame = JSON.parse(data);
    const part = frame.event?.delta?.text ?? frame.params?.delta ?? frame.params?.update?.content?.text;
    const whole = frame.message?.content[0]?.text ?? frame.params?.item?.text;
    const value = whole ?? shown + (part ?? '');
    if (value === shown) return;
    shown = value;
    const t = performance.now() - start;
    if (/\p{Script=Han}/u.test(value)) first ??= t;
    gap = Math.max(gap, t - last);
    last = t;
  });
  const put = (frame) => wire.write(JSON.stringify(frame) + '\n');
  const event = (type, obj) => put({ type: 'stream_event', session_id: 's', event: { type, ...obj } });
  const params = { threadId: 's', turnId: 'turn', itemId: 'item' };
  if (provider === 'claude') {
    event('message_start', { message: { id: 'm', content: [] } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  }
  let count = 0;
  for (const delta of tokens) {
    if (delta.trim()) {
      const remaining = ++count * 1000 / speed - (performance.now() - start);
      if (remaining > 0) await wait(remaining);
    }
    if (provider === 'claude') event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } });
    if (provider === 'codex') put({ method: 'item/agentMessage/delta', params: { ...params, delta } });
    if (provider === 'antigravity') put({ method: 'session/update', params: { sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: delta } } } });
  }
  const end = performance.now();
  if (provider === 'claude') put({ type: 'assistant', session_id: 's', message: { id: 'm', content: [{ type: 'text', text: reply }] } });
  if (provider === 'codex') put({ method: 'item/completed', params: { ...params, item: { id: 'item', type: 'agentMessage', text: reply } } });
  if (provider === 'antigravity') put({ id: 1, result: { stopReason: 'end_turn' } });
  wire.end();
  await once(wire, 'end');
  const tail = performance.now() - end;
  a.close();
  assert.equal(shown.replaceAll('。 ', '。'), translate(reply).replaceAll('。 ', '。'));
  return [root, provider, delay, speed, ...[first, gap, tail].map(Math.round), requests];
}
try {
  const jobs = [];
  for (const v of versions)
    for (const provider of ['claude', 'codex', 'antigravity'])
      for (const delay of [0, 300, 900, 3000])
        for (const rate of [40, 120]) jobs.push(run(v, provider, delay, rate));
  console.log('root provider delay_ms tokens_per_sec first_ms max_gap_incl_first_ms tail_ms requests');
  for (const row of await Promise.all(jobs)) console.log(row.join(' '));
} finally {
  server.close();
}
