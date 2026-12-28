// Compare with a second checkout by passing its root as the first argument.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { completion } from './loopback.mjs';

const paragraph = 'We checked the queue and recorded the result before the next run. ';
const report = [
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
const code = ['```js', ...Array.from({ length: 100 }, (_, i) => 'const line' + i + ' = ' + i + ';'), '```'].join('\n');
// One mock token is a Latin word, a run of whitespace, or one other character.
// Non-streaming clients pay the same generation time before receiving JSON.
const rate = 200;
const finished = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const data of req) body += data;
  const { messages, stream } = JSON.parse(body);
  const answer = translate(messages.at(-1).content.replace(/^Translate into Simplified Chinese:\n/, ''));
  const tokens = answer.match(/\w+|\s+|./gu);
  const [, delay, id] = req.url.split('/');
  res.once('finish', () => { finished[id] = performance.now(); });
  await wait(Number(delay));
  if (!stream) {
    await wait((tokens.length - 1) * 1000 / rate);
    return completion(res, answer);
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const start = performance.now();
  for (const [i, content] of tokens.entries()) {
    const remaining = i * 1000 / rate - (performance.now() - start);
    if (remaining > 0) await wait(remaining);
    if (res.destroyed) return;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
  }
  res.end('data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const roots = process.argv[2] ? [process.argv[2], '.'] : ['.'];
const versions = [];
for (const root of roots) {
  const load = (name) => import(pathToFileURL(resolve(root, 'src', name + '.mjs')));
  versions.push({ root, ...(await load('launch')), ...(await load('framing')) });
}
async function run({ root, createAdapter, JsonLines }, provider, delay, speed, reply) {
  const tokens = reply.match(/\w+|[^\w\s]|\s+/g);
  let requests = 0;
  const id = finished.push(null) - 1;
  const a = createAdapter(provider, {
    model: 'loopback', modelLanguage: 'en', context: { maxChars: 24000 },
    timeoutMs: 15000, url: 'http://127.0.0.1:' + server.address().port + '/' + delay + '/' + id,
  }, (...args) => { requests++; return fetch(...args); });
  const wire = new JsonLines(a.rewriteOutput, undefined, undefined, { output: true, flush: a.flushOutput });
  let shown = '', first, last = 0, gap = 0, frames = 0;
  const start = performance.now();
  wire.on('data', (data) => {
    const frame = JSON.parse(data);
    const part = frame.event?.delta?.text ?? frame.params?.delta ?? frame.params?.update?.content?.text;
    const whole = frame.message?.content[0]?.text ?? frame.params?.item?.text;
    if (whole !== undefined) assert.equal(shown, whole);
    const value = whole ?? shown + (part ?? '');
    if (value === shown) return;
    shown = value;
    const t = performance.now() - start;
    frames++;
    if (reply === code ? value.includes('const') : /\p{Script=Han}/u.test(value)) first ??= t;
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
  const closed = performance.now();
  assert.ok(finished[id]);
  a.close();
  assert.equal(shown.replaceAll('。 ', '。'), translate(reply).replaceAll('。 ', '。'));
  assert.ok(first);
  return [root, provider, reply === code ? 'code' : reply === report ? 'report' : 'short', delay, speed, rate,
    ...[first, gap, closed - end, closed - finished[id]].map(Math.round), requests, frames];
}
try {
  const jobs = [];
  for (const v of versions)
    for (const provider of ['claude', 'codex', 'antigravity'])
      for (const delay of [0, 300, 900, 3000])
        for (const rate of [40, 120]) jobs.push(run(v, provider, delay, rate, report));
  for (const v of versions)
    for (const provider of ['claude', 'codex', 'antigravity'])
      for (const reply of [paragraph.trim(), code]) jobs.push(run(v, provider, 300, 120, reply));
  console.log('root provider case ttft_ms agent_tps translator_tps first_ms max_gap_incl_first_ms tail_ms after_answer_ms requests frames');
  for (const row of await Promise.all(jobs)) console.log(row.join(' '));
} finally {
  server.close();
}
