// Exercise the installed CLI in a blank temporary home. All endpoints are local.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { loopback, completion } from './loopback.mjs';

const command = process.env.CLAUDE_BIN || execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const chat = [
  ['描述一只风筝', 'Describe a kite.', 'The kite is blue.', '风筝是蓝色的。'],
  [
    '不要修改任何文件，换个颜色。',
    'Do not modify any files. Choose another color.',
    'The kite is green.',
    '风筝是绿色的。',
  ],
  [
    '还有什么变化？',
    'What else changed?',
    'I removed the blue-stripe pattern from `kite.svg`.',
    '我从 `kite.svg` 中移除了 blue-stripe 图案。',
  ],
];
const dict = new Map(
  chat.flatMap(([zh, en, reply, display]) => [
    [zh, en],
    [reply, display],
  ])
);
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
  handle: (url, body, res, headers) => {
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
        const [pattern, file] = last.match(/⟦[^⟧]+⟧/g) ?? [];
        return completion(res, `我从 ${file} 中移除了 ${pattern} 图案。`);
      }
      if (!dict.has(last)) {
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
    for (const delta of [text.slice(0, 4), text.slice(4)])
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } });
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
  for (const [i, [q, en, reply, zh]] of chat.entries()) {
    api.send({
      type: 'user',
      session_id: '',
      message: { role: 'user', content: [{ type: 'text', text: q }] },
      parent_tool_use_id: null,
    });
    const result = await api.receive((e) => e.type === 'result');
    assert.ok(!result.is_error, 'Claude CLI returned an error');
    assert.equal(result.result, zh);
    const draft = await api.receive((e) => e.type === 'prompt_suggestion');
    assert.equal(draft.suggestion, '它的尾巴是什么样的？');
    assert.equal(draft.session_id, result.session_id);
    assert.equal(model.length, i + 1);
    assert.ok(model[i].fixture && model[i].input.includes(en) && !model[i].input.includes(q));
    assert.ok(!JSON.stringify(api.events).includes(reply));
    assert.ok(api.events.some((e) => e.type === 'assistant' && e.message.content.some((c) => c.text === zh)));
  }
  assert.ok(
    requests.some((m) => m.some((x) => x.content === chat[0][0]) && m.some((x) => x.content === chat[0][2]))
  );
  assert.equal(reviews.length, 1);
  assert.equal(drafts.length, chat.length);
  assert.equal(model.length, chat.length);
  assert.equal(requests.length, chat.length * 2);
  assert.doesNotMatch(JSON.stringify([requests, drafts]), /kite\.svg|blue-stripe/);
  assert.doesNotMatch(JSON.stringify([requests, drafts, model]), /它的尾巴/);
  assert.ok(model.every((x) => x.stream));
  console.log(
    'Claude Code loopback verified three turns, reordered literals, final/stream text, history, suggestions and a guarded input.'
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
  await api.close();
}
