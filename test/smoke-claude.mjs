// Exercise the installed CLI in a blank temporary home. All endpoints are local.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { loopback, completion } from './loopback.mjs';

const command = process.env.CLAUDE_BIN || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const status =
  'Delegated task "Demo · Report" [completed] in child thread thread:delegated-task:command%3Amcp%3Afixture%3Adelegate-task%3Aabc1234 (…1234):\n【译文暂不可用，请稍后重试】';
// A synthetic single-pixel PNG. Only the local model fixture may see it.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const original = 'Original reply during a translation outage.';
const paragraphs = [
  ['The service recovered.', '服务已恢复。'],
  ['The kite is red.', '风筝是红色的。'],
  ['It flies again.', '它又飞起来了。'],
];
const resume = [Promise.withResolvers(), Promise.withResolvers()];
const chat = [
  ['描述一只风筝', 'Describe a kite.', 'The kite is blue.', '风筝是蓝色的。'],
  [
    '不要修改任何文件，换个颜色。',
    'Do not modify any files. Choose another color.',
    '**Note:** the kite is green.',
    '**注意**：风筝是绿色的。',
    // The service leaves no space after the bold text, as Chinese does.
    '**注意：**风筝是绿色的。',
  ],
  [status, '[Child reply translation unavailable.]', 'The report is saved.', '报告已保存。'],
  [
    '还有什么变化？',
    'What else changed?',
    'I removed the blue-stripe pattern from `kite.svg`.',
    '我从 `kite.svg` 中移除了蓝色条纹图案。',
  ],
  ['查看图片', 'Describe this picture.', original, original],
  ['再说一次', 'Repeat it.', paragraphs.map(([en]) => en).join('\n\n'), paragraphs.map(([, zh]) => zh).join('\n\n')],
];
const dict = new Map(
  chat.flatMap(([zh, en, reply, display, answer = display]) => [
    [zh, en],
    [reply, answer],
  ])
);
for (const [en, zh] of paragraphs) dict.set(en, zh);
const requests = [],
  model = [],
  reviews = [],
  drafts = [];
const api = await loopback({
  command,
  provider: 'claude',
  timeout: 20000,
  context: { compaction: 'follow' },
  suggestions: 'direct',
  args: [
    '--prompt-suggestions',
    'true',
    '--bare',
    '--print',
    '--verbose',
    '--no-session-persistence',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--tools',
    '',
    '--include-partial-messages',
    '--model',
    'sonnet',
  ],
  env: ({ baseUrl, home }) => ({
    ANTHROPIC_BASE_URL: new URL(baseUrl).origin,
    ANTHROPIC_API_KEY: 'fixture-only',
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
  }),
  handle: async (url, body, res, headers) => {
    if (url === '/v1/chat/completions') {
      if (body.max_tokens === 96) {
        drafts.push(JSON.parse(body.messages.at(-1).content));
        return completion(res, '它的尾巴是什么样的？');
      }
      if (body.max_tokens === 16) {
        reviews.push(body);
        return completion(res, 'MATCH');
      }
      const last = body.messages.at(-1).content.split('\n').at(-1);
      requests.push(body.messages);
      if (last.startsWith('I removed the ')) {
        const [file] = last.match(/`kite\.svg`/g) ?? [];
        return completion(res, `我从 ${file} 中移除了蓝色条纹图案。`);
      }
      if (!dict.has(last) || last === original) {
        res.writeHead(503);
        res.end();
        return;
      }
      return completion(res, dict.get(last));
    }
    if (url.split('?')[0] !== '/v1/messages') {
      res.writeHead(404);
      res.end();
      return;
    }
    const seq = model.length;
    model.push({
      input: JSON.stringify(body.messages),
      stream: body.stream,
      fixture: headers['x-api-key'] === 'fixture-only',
    });
    const text = chat[seq]?.[2] ?? 'Unexpected call.';
    const message = {
      id: 'msg_example' + seq,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 32, output_tokens: 1 },
    };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, obj) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...obj }) + '\n\n');
    send('message_start', { message });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    const parts = text.split('\n\n');
    for (const [i, part] of parts.entries()) {
      const more = i + 1 < parts.length;
      for (const delta of [part.slice(0, 4), part.slice(4) + (more ? '\n\n' : '')])
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } });
      // Don't even send the next paragraph until the parent has read this one.
      if (more) await resume[i].promise;
    }
    send('content_block_stop', { index: 0 });
    send('message_delta', {
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 8 },
    });
    send('message_stop', {});
    res.end();
  },
});
try {
  const uuid = 'fb36221c-f5b9-49a6-8573-2c9ee7fab8c8';
  api.send({ type: 'user', uuid, message: { role: 'user', content: '模拟翻译中断' } });
  const failure = await api.receive((e) => e.type === 'result');
  assert.equal(failure.is_error, true);
  assert.deepEqual(failure.user_message_uuids, [uuid]);
  assert.match(failure.errors[0], /未发送/);
  assert.equal(model.length, 0);
  for (const [i, [q, en, reply, zh]] of chat.entries()) {
    const content = [{ type: 'text', text: q }];
    if (reply === original)
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } });
    api.send({
      type: 'user',
      session_id: '',
      message: { role: 'user', content },
      parent_tool_use_id: null,
    });
    if (reply.includes('\n\n')) {
      for (const [j, gate] of resume.entries()) {
        let shown = '';
        while (!shown.endsWith('\n\n')) {
          const frame = await api.receive((e) => e.type === 'assistant' || e.event?.delta?.type === 'text_delta');
          assert.equal(frame.event?.delta.type, 'text_delta');
          shown += frame.event.delta.text;
        }
        assert.equal(shown, paragraphs[j][1] + '\n\n');
        gate.resolve();
      }
    }
    const result = await api.receive((e) => e.type === 'result');
    assert.ok(!result.is_error, 'Claude CLI returned an error');
    assert.equal(result.result, zh);
    // A fallback is deliberately absent from translation history, so there
    // is no validated assistant turn to use for a follow-up suggestion.
    if (reply !== original) {
      const draft = await api.receive((e) => e.type === 'prompt_suggestion');
      assert.equal(draft.suggestion, '它的尾巴是什么样的？');
      assert.equal(draft.session_id, result.session_id);
    }
    assert.equal(model.length, i + 1);
    assert.ok(model[i].fixture && model[i].input.includes(en) && !model[i].input.includes(q));
    if (reply === original) {
      assert.ok(model[i].input.includes('"type":"image"'));
      assert.ok(model[i].input.includes(png));
    } else assert.ok(!JSON.stringify(api.events).includes(reply));
    assert.ok(api.events.some((e) => e.type === 'assistant' && e.message.content.some((c) => c.text === zh)));
  }
  const [q, en, reply, zh] = chat[0];
  assert.deepEqual(requests.at(-1).slice(1, 5), [
    { role: 'user', content: 'Translate into English:\n' + q },
    { role: 'assistant', content: en },
    { role: 'user', content: 'Translate into Simplified Chinese:\n' + reply },
    { role: 'assistant', content: zh },
  ]);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /模拟翻译中断|Original reply during/);
  assert.equal(reviews.length, 0);
  assert.equal(drafts.length, chat.length - 1);
  assert.equal(model.length, chat.length);
  // Each of the two simulated outages costs one extra attempt.
  assert.equal(requests.length, chat.length * 2 + 2 + resume.length);
  for (const [i, [en, zh]] of paragraphs.entries()) {
    const sent = requests.at(i - paragraphs.length);
    assert.equal(sent.at(-1).content, 'Translate into Simplified Chinese:\n' + en);
    if (i < resume.length)
      assert.deepEqual(requests.at(i + 1 - paragraphs.length).slice(0, -1), [...sent, { role: 'assistant', content: zh }]);
  }
  assert.ok(!JSON.stringify([requests, drafts, reviews]).includes(png));
  assert.ok(!JSON.stringify(model).includes('模拟翻译中断'));
  assert.equal(requests.filter((m) => m.at(-1).content.endsWith(original)).length, 2);
  assert.doesNotMatch(
    JSON.stringify([requests, drafts, reviews]),
    /delegated-task|暂不可用|translation unavailable/
  );
  assert.match(JSON.stringify(requests), /kite\.svg/);
  assert.doesNotMatch(JSON.stringify(drafts), /kite\.svg/);
  assert.doesNotMatch(JSON.stringify([requests, drafts, model]), /它的尾巴/);
  assert.ok(model.every((x) => x.stream));
  console.log(
    'Claude Code loopback verified six turns, image isolation, original fallback, recovery, a delegated failure status, reordered literals, readable emphasis, two Chinese deltas before completion, history, suggestions and a single-pass instruction.'
  );
} catch (error) {
  console.error('Only local diagnostics:', {
    modelCalls: model.length,
    translations: requests.length,
    events: [...new Set(api.events.map((e) => e.type))],
    stderrBytes: api.stderr().length,
  });
  throw error;
} finally {
  for (const gate of resume) gate.resolve();
  await api.close();
}
