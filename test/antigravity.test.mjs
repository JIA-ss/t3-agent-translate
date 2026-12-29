import assert from 'node:assert/strict';
import test from 'node:test';

import { createAntigravity } from '../src/antigravity.mjs';

function makeRecorder(map = {}, options = {}) {
  const calls = [];
  async function translate(text, direction, meta) {
    calls.push({ text, direction, meta });
    if (options.onCall) {
      return options.onCall(text, direction, calls.length, meta);
    }
    const key = `${direction}:${text}`;
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      const val = map[key];
      if (val instanceof Error) throw val;
      return val;
    }
    if (direction === 'in') return `EN(${text})`;
    return `ZH(${text})`;
  }
  return { translate, calls };
}

test('createAntigravity validates options', () => {
  assert.throws(() => createAntigravity(), TypeError);
  assert.throws(() => createAntigravity({ translate: 'nope' }), TypeError);
  assert.throws(() => createAntigravity({ translate: async (t) => t, failureText: '' }), TypeError);
  assert.throws(() => createAntigravity({ translate: async (t) => t, failureText: 123 }), TypeError);
});

test('input translates ordinary user text in session/prompt and preserves protocol metadata', async () => {
  const { translate, calls } = makeRecorder({ 'in:  你好世界\n': ' Hello world  ' });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const msg = {
    jsonrpc: '2.0',
    id: 7,
    method: 'session/prompt',
    params: {
      sessionId: 'sess_1',
      idempotencyKey: 'idem_1',
      _meta: { traceId: 't_1' },
      prompt: [
        {
          type: 'text',
          text: '  你好世界\n',
          annotations: { priority: 1 },
          _meta: { origin: 'user' },
        },
      ],
    },
  };

  const out = await adapter.input(msg);
  assert.equal(out, msg);
  assert.deepEqual(calls, [{ text: '  你好世界\n', direction: 'in', meta: { sessionId: 'sess_1' } }]);
  assert.equal(out.params.prompt[0].text, ' Hello world  ');
  assert.equal(out.params.idempotencyKey, 'idem_1');
  assert.deepEqual(out.params._meta, { traceId: 't_1' });
  assert.deepEqual(out.params.prompt[0].annotations, { priority: 1 });
  assert.deepEqual(out.params.prompt[0]._meta, { origin: 'user' });
});

test('input skips translate for whitespace-only text blocks', async () => {
  const { translate, calls } = makeRecorder();
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const msg = {
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: {
      sessionId: 'sess_ws',
      prompt: [{ type: 'text', text: '   \n\t  ' }],
    },
  };

  const out = await adapter.input(msg);
  assert.equal(out.params.prompt[0].text, '   \n\t  ');
  assert.equal(calls.length, 0);
});

test('input preserves T3 wrapper instructions without sending them to translate', async () => {
  const { translate, calls } = makeRecorder({ 'in:请修复测试': 'Please fix the tests' });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const header =
    '<t3_code_instructions>\nSynthetic instruction block.\n</t3_code_instructions>\n\n<user_request>\n';
  const footer =
    '\n</user_request>\n\n<runtime_info>Synthetic runtime metadata.</runtime_info>\n\n<pull_request_linking>\nSynthetic PR block.\n</pull_request_linking>\n\n<workspace_folders>\n- app (Git repository): /repo/app\n</workspace_folders>';

  const msg = {
    jsonrpc: '2.0',
    id: 2,
    method: 'session/prompt',
    params: {
      sessionId: 'sess_wrap',
      prompt: [{ type: 'text', text: `${header}请修复测试${footer}` }],
    },
  };

  const out = await adapter.input(msg);
  assert.deepEqual(calls, [{ text: '请修复测试', direction: 'in', meta: { sessionId: 'sess_wrap' } }]);
  assert.equal(out.params.prompt[0].text, `${header}Please fix the tests${footer}`);
});

test('input preserves orchestration wrapper and runtime_info placed inside user_request', async () => {
  const { translate, calls } = makeRecorder({ 'in:查看日志': 'Check the logs' });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const header =
    '<t3_code_orchestration_instructions>\nSynthetic orchestration block.\n</t3_code_orchestration_instructions>\n\n<user_request>\n';
  const innerRuntime = '<runtime_info>Synthetic runtime line.</runtime_info>';
  const close = '\n</user_request>';

  const msg = {
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: {
      sessionId: 'sess_orch',
      prompt: [{ type: 'text', text: `${header}查看日志${innerRuntime}${close}` }],
    },
  };

  const out = await adapter.input(msg);
  assert.deepEqual(calls, [{ text: '查看日志', direction: 'in', meta: { sessionId: 'sess_orch' } }]);
  assert.equal(out.params.prompt[0].text, `${header}Check the logs${innerRuntime}${close}`);
});

test('input preserves trailing runtime_info on subsequent untagged turns', async () => {
  const { translate, calls } = makeRecorder({ 'in:继续排查': 'Keep investigating' });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const suffix = '\n<runtime_info>Synthetic runtime line.</runtime_info>';
  const msg = {
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: {
      sessionId: 'sess_rt',
      prompt: [{ type: 'text', text: `继续排查${suffix}` }],
    },
  };

  const out = await adapter.input(msg);
  assert.deepEqual(calls, [{ text: '继续排查', direction: 'in', meta: { sessionId: 'sess_rt' } }]);
  assert.equal(out.params.prompt[0].text, `Keep investigating${suffix}`);
});

test('input skips translate when block contains only runtime metadata', async () => {
  const { translate, calls } = makeRecorder();
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const raw = '<runtime_info>Synthetic runtime line.</runtime_info>';
  const msg = {
    jsonrpc: '2.0',
    id: 5,
    method: 'session/prompt',
    params: {
      sessionId: 'sess_only_rt',
      prompt: [{ type: 'text', text: raw }],
    },
  };

  const out = await adapter.input(msg);
  assert.equal(out.params.prompt[0].text, raw);
  assert.equal(calls.length, 0);
});

test('input handles unknown wrapper text as ordinary user prose', async () => {
  const { translate, calls } = makeRecorder();
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const badTexts = [
    '<t3_code_instructions>\nUnclosed',
    '<t3_code_instructions>\nA\n</t3_code_instructions>\n你好',
    '<t3_code_instructions>\nA\n</t3_code_instructions>\n<user_request>\nUnclosed',
    '<t3_code_instructions>\nA\n</t3_code_instructions>\n<user_request>\n你好\n</user_request>\nUnexpected trailing text',
    '你好 <t3_code_instructions>\nmid\n</t3_code_instructions>',
    '<user_request>\n无头包裹\n</user_request>',
    '你好 <runtime_info>multiline\nvalue</runtime_info>',
    '你好 <runtime_info>ok</runtime_info>\nUnlabeled injected line',
    '<t3_code_instructions>\nA\n</t3_code_instructions>\n<user_request>\n<t3_code_instructions>nested</t3_code_instructions>\n</user_request>',
    '<t3_code_instructions>\nA\n</t3_code_instructions>\n<user_request>\n你好<runtime_info>x</runtime_info>\n</user_request><runtime_info>y</runtime_info>',
  ];

  for (const text of badTexts) {
    const before = calls.length;
    const out = await adapter.input(prompt(text));
    assert.ok(calls.length > before);
    assert.match(out.params.prompt[0].text, /EN\(/);
    if (text.includes('你好')) assert.ok(calls.slice(before).some((c) => c.text.includes('你好')));
  }
});

function prompt(text, id = 1, sessionId = 's') {
  return { id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } };
}

test('input passes through attachments and unknown data while translating adjacent text only', async () => {
  const { translate, calls } = makeRecorder({ 'in:你好': 'Hello' });
  const adapter = createAntigravity({ translate });
  const blocks = [
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
    { type: 'resource', resource: { uri: 'file:///a.txt', text: '私密材料' } },
    { type: 'resource_link', uri: 'file:///a.pdf', name: 'a.pdf' },
    { type: 'future_block', text: '私密材料' },
    { text: 'missing type' },
    { type: 'text', text: 42 },
  ];
  const msg = prompt('你好');
  msg.params.prompt.push(...structuredClone(blocks));
  assert.deepEqual((await adapter.input(msg)).params.prompt, [{ type: 'text', text: 'Hello' }, ...blocks]);
  const malformed = prompt('你好');
  malformed.params.prompt = 'not-an-array';
  assert.deepEqual(await adapter.input(structuredClone(malformed)), malformed);
  assert.deepEqual(
    calls.map((c) => c.text),
    ['你好']
  );
});

test('input throws when translate fails or returns empty/non-string', async () => {
  const failing = createAntigravity({
    translate: async () => {
      throw new Error('upstream down');
    },
    failureText: '[翻译失败]',
  });
  await assert.rejects(() =>
    failing.input({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: { sessionId: 's', prompt: [{ type: 'text', text: '你好' }] },
    })
  );

  const empty = createAntigravity({
    translate: async () => '   ',
    failureText: '[翻译失败]',
  });
  await assert.rejects(() =>
    empty.input({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: 's', prompt: [{ type: 'text', text: '你好' }] },
    })
  );
});

test('input leaves auth, permission, session, and MCP messages untouched', async () => {
  const { translate, calls } = makeRecorder();
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2 } },
    { jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'oauth-personal' } },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: {
        cwd: '/tmp/repo',
        mcpServers: [{ type: 'stdio', name: 'demo', command: 'node' }],
        _meta: { antigravity: { systemPrompt: { append: 'keep me' } } },
      },
    },
    { jsonrpc: '2.0', id: 4, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } },
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } },
  ];

  for (const m of messages) {
    const snapshot = structuredClone(m);
    const out = await adapter.input(m);
    assert.deepEqual(out, snapshot);
  }
  assert.equal(calls.length, 0);
});

test('output translates ACP v1/v2 agent_message_chunk preserving spaces and caching per session/message', async () => {
  const { translate, calls } = makeRecorder({
    'out:Hello': '你好',
    'out:world.': '世界。',
  });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const c1 = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'Hello ' },
      },
    },
  };
  const cWs = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: ' ' },
      },
    },
  };
  const c2 = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'world.' },
      },
    },
  };

  assert.equal((await adapter.output(c1)).params.update.content.text, '你好 ');
  assert.equal((await adapter.output(cWs)).params.update.content.text, ' ');
  assert.equal((await adapter.output(c2)).params.update.content.text, '世界。');
  assert.equal(calls.length, 2);

  // Exact replay hits cache.
  const r1 = structuredClone(c1);
  r1.params.update.content.text = 'Hello ';
  assert.equal((await adapter.output(r1)).params.update.content.text, '你好 ');
  assert.equal(calls.length, 2);

  // Merged ACP v2 replay hits accumulated stream cache.
  const merged = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_1',
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'msg_1',
        content: [{ type: 'text', text: 'Hello  world.' }],
      },
    },
  };
  assert.equal((await adapter.output(merged)).params.update.content[0].text, '你好  世界。');
  assert.equal(calls.length, 2);

  // Same text in another session does not share cache entries.
  const otherSession = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_2',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'Hello' },
      },
    },
  };
  assert.equal((await adapter.output(otherSession)).params.update.content.text, '你好');
  assert.equal(calls.length, 3);
});

test('output translates ACP v2 agent_message upserts and preserves non-text blocks and clear signals', async () => {
  const { translate, calls } = makeRecorder({
    'out:Summary': '摘要',
    'out:Done': '完成',
  });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const upsert = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v2',
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'msg_v2',
        content: [
          { type: 'text', text: 'Summary', _meta: { k: 'v' } },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'text', text: ' Done ' },
        ],
      },
    },
  };
  const out = await adapter.output(upsert);
  assert.equal(out.params.update.content[0].text, '摘要');
  assert.deepEqual(out.params.update.content[0]._meta, { k: 'v' });
  assert.equal(out.params.update.content[1].type, 'image');
  assert.equal(out.params.update.content[2].text, ' 完成 ');
  assert.equal(calls.length, 2);

  const nullClear = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v2',
      update: { sessionUpdate: 'agent_message', messageId: 'msg_v2', content: null },
    },
  };
  assert.equal((await adapter.output(nullClear)).params.update.content, null);

  const omitted = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v2',
      update: { sessionUpdate: 'agent_message', messageId: 'msg_v2', _meta: { pin: true } },
    },
  };
  assert.deepEqual((await adapter.output(omitted)).params.update._meta, { pin: true });
});

test('output falls back to original on failure without suppressing trailing chunks, and retries on replay', async () => {
  let failSecret = true;
  const { translate } = makeRecorder(
    {},
    {
      onCall: async (text, direction) => {
        if (direction === 'in') return 'EN(prompt)';
        if (text === 'secret english' && failSecret) {
          throw new Error('boom');
        }
        return `ZH(${text})`;
      },
    }
  );
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const chunk1 = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_f',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_f',
        content: { type: 'text', text: 'secret english' },
      },
    },
  };
  const chunk2 = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_f',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_f',
        content: { type: 'text', text: 'more english' },
      },
    },
  };

  const out1 = await adapter.output(chunk1);
  assert.equal(out1.params.update.content.text, 'secret english');
  const out2 = await adapter.output(chunk2);
  assert.equal(out2.params.update.content.text, 'ZH(more english)');

  // Another messageId in the same session still works.
  const otherMsg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_f',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_ok',
        content: { type: 'text', text: 'hello' },
      },
    },
  };
  assert.equal((await adapter.output(otherMsg)).params.update.content.text, 'ZH(hello)');

  // session/load replay retries the failed chunk once translator recovers.
  failSecret = false;
  await adapter.input({
    jsonrpc: '2.0',
    id: 99,
    method: 'session/load',
    params: { sessionId: 'sess_f' },
  });
  const replay = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_f',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_f',
        content: { type: 'text', text: 'secret english' },
      },
    },
  };
  assert.equal((await adapter.output(replay)).params.update.content.text, 'ZH(secret english)');
});

test('output preserves unnamed ACP v1 stream order on failure and keeps translating', async () => {
  const adapter = createAntigravity({
    failureText: '[翻译失败]',
    translate: async (text, direction) => {
      if (direction === 'in') return 'hi';
      if (text === 'bad') throw new Error('bad');
      return `ZH(${text})`;
    },
  });

  await adapter.input({
    jsonrpc: '2.0',
    id: 100,
    method: 'session/prompt',
    params: { sessionId: 'sess_v1', prompt: [{ type: 'text', text: '你好' }] },
  });
  const firstFail = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bad' } },
    },
  });
  assert.equal(firstFail.params.update.content.text, 'bad');

  // Subsequent chunk in the same unnamed turn is NOT suppressed.
  const tail = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail' } },
    },
  });
  assert.equal(tail.params.update.content.text, 'ZH(tail)');

  // Prompt RPC response ends the unnamed turn so the next reply translates.
  await adapter.output({ jsonrpc: '2.0', id: 100, result: { stopReason: 'end_turn' } });
  const nextTurn = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'good' } },
    },
  });
  assert.equal(nextTurn.params.update.content.text, 'ZH(good)');

  // state_update idle also resets unnamed stream cleanly.
  const idleFail = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bad' } },
    },
  });
  assert.equal(idleFail.params.update.content.text, 'bad');
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'state_update', state: 'idle' },
    },
  });
  const afterIdle = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } },
    },
  });
  assert.equal(afterIdle.params.update.content.text, 'ZH(recovered)');
});

test('output falls back to original text on invalid translator output and failing agent_message blocks', async () => {
  const adapter = createAntigravity({
    failureText: '[翻译失败]',
    translate: async (text) => {
      if (text === 'empty') return '   ';
      if (text === 'bad') throw new Error('err');
      if (text === 'nonstring') return 42;
      return `ZH(${text})`;
    },
  });

  const emptyChunk = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_inv',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm_empty',
        content: { type: 'text', text: '  empty\n' },
      },
    },
  };
  assert.equal((await adapter.output(emptyChunk)).params.update.content.text, '  empty\n');

  const upsert = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_inv',
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'm_upsert',
        content: [
          { type: 'text', text: 'ok' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'text', text: 'bad' },
          { type: 'text', text: ' nonstring ' },
        ],
      },
    },
  };
  const out = await adapter.output(upsert);
  assert.equal(out.params.update.content[0].text, 'ZH(ok)');
  assert.equal(out.params.update.content[1].type, 'image');
  assert.equal(out.params.update.content[2].text, 'bad');
  assert.equal(out.params.update.content[3].text, ' nonstring ');

  // Non-text chunk passes through untouched on a healthy message.
  const imgChunk = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_inv',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm_img',
        content: { type: 'image', data: 'BBBB', mimeType: 'image/png' },
      },
    },
  };
  assert.equal((await adapter.output(imgChunk)).params.update.content.data, 'BBBB');
});

test('output never translates thoughts, tool calls, user echoes, or permission requests', async () => {
  const { translate, calls } = makeRecorder();
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const passthrough = [
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'th_1',
          content: { type: 'text', text: 'internal reasoning' },
        },
      },
    },
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate: 'agent_thought',
          messageId: 'th_2',
          content: [{ type: 'text', text: 'more reasoning' }],
        },
      },
    },
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_1',
          title: 'Run shell',
          rawInput: { CommandLine: 'ls' },
        },
      },
    },
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'file.txt' } }],
        },
      },
    },
    {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u_1',
          content: { type: 'text', text: 'echoed user text' },
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 55,
      method: 'session/request_permission',
      params: {
        sessionId: 's',
        toolCall: { toolCallId: 'tc_2', title: 'Approve?' },
        options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
      },
    },
  ];

  for (const m of passthrough) {
    const snapshot = structuredClone(m);
    const out = await adapter.output(m);
    assert.deepEqual(out, snapshot);
  }
  assert.equal(calls.length, 0);
});

test('output deduplicates concurrent identical chunk translations', async () => {
  let count = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const adapter = createAntigravity({
    failureText: '[翻译失败]',
    translate: async (text) => {
      count += 1;
      await gate;
      return `ZH(${text})`;
    },
  });

  const makeChunk = () => ({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_dup',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_dup',
        content: { type: 'text', text: 'Hello' },
      },
    },
  });

  const p1 = adapter.output(makeChunk());
  const p2 = adapter.output(makeChunk());
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.params.update.content.text, 'ZH(Hello)');
  assert.equal(r2.params.update.content.text, 'ZH(Hello)');
  assert.equal(count, 1);
});

test('passes sessionId: undefined when missing and never collides with a literal __default__ session', async () => {
  const { translate, calls } = makeRecorder({
    'in:你好': 'Hello',
    'out:Done.': '完成。',
  });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  await adapter.input({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: { prompt: [{ type: 'text', text: '你好' }] },
  });
  await adapter.input({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/prompt',
    params: { sessionId: '   ', prompt: [{ type: 'text', text: '你好' }] },
  });
  await adapter.input({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: '__default__', prompt: [{ type: 'text', text: '你好' }] },
  });

  // Unnamed output without sessionId never shares cache with another ID-less update or literal __default__.
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'Done.' },
      },
    },
  });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'Done.' },
      },
    },
  });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: '__default__',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text: 'Done.' },
      },
    },
  });

  assert.deepEqual(calls, [
    { text: '你好', direction: 'in', meta: { sessionId: undefined } },
    { text: '你好', direction: 'in', meta: { sessionId: undefined } },
    { text: '你好', direction: 'in', meta: { sessionId: '__default__' } },
    { text: 'Done.', direction: 'out', meta: { sessionId: undefined } },
    { text: 'Done.', direction: 'out', meta: { sessionId: undefined } },
    { text: 'Done.', direction: 'out', meta: { sessionId: '__default__' } },
  ]);
});

test('marks session/load and session/resume outputs as replay until matching RPC finishes', async () => {
  const { translate, calls } = makeRecorder({
    'out:Replayed': '回放',
    'out:Live': '实时',
    'out:Other': '其他',
    'out:NoId': '无ID',
  });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  await adapter.input({
    jsonrpc: '2.0',
    id: 41,
    method: 'session/load',
    params: { sessionId: 'sess_r' },
  });
  await adapter.input({
    jsonrpc: '2.0',
    id: 42,
    method: 'session/resume',
    params: { sessionId: 'sess_r' },
  });

  // Notification without id does not leave another session stuck in replay mode.
  await adapter.input({
    jsonrpc: '2.0',
    method: 'session/load',
    params: { sessionId: 'sess_noid_rpc' },
  });

  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_r',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'mr1',
        content: { type: 'text', text: 'Replayed' },
      },
    },
  });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_other',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'mo1',
        content: { type: 'text', text: 'Other' },
      },
    },
  });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'mn1',
        content: { type: 'text', text: 'NoId' },
      },
    },
  });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_noid_rpc',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'mr_noid',
        content: { type: 'text', text: 'Live' },
      },
    },
  });

  // Closing only one overlapping replay RPC keeps replay active until the second ends.
  await adapter.output({ jsonrpc: '2.0', id: 41, result: {} });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_r',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'mr2',
        content: { type: 'text', text: 'Replayed' },
      },
    },
  });

  // Error response ends the second replay RPC.
  await adapter.output({ jsonrpc: '2.0', id: 42, error: { code: -32000, message: 'aborted' } });
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_r',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'mr3',
        content: { type: 'text', text: 'Live' },
      },
    },
  });

  assert.deepEqual(calls, [
    { text: 'Replayed', direction: 'out', meta: { sessionId: 'sess_r', replay: true } },
    { text: 'Other', direction: 'out', meta: { sessionId: 'sess_other' } },
    { text: 'NoId', direction: 'out', meta: { sessionId: undefined } },
    { text: 'Live', direction: 'out', meta: { sessionId: 'sess_noid_rpc' } },
    { text: 'Replayed', direction: 'out', meta: { sessionId: 'sess_r', replay: true } },
    { text: 'Live', direction: 'out', meta: { sessionId: 'sess_r' } },
  ]);
});

test('ID-less prompt failure fallback does not bleed into named sessions', async () => {
  const adapter = createAntigravity({
    failureText: '[翻译失败]',
    translate: async (text, direction, meta) => {
      if (direction === 'in') return 'hi';
      if (meta.sessionId === undefined && text === 'bad') throw new Error('boom');
      return `ZH(${text})`;
    },
  });

  await adapter.input({
    jsonrpc: '2.0',
    id: 200,
    method: 'session/prompt',
    params: { prompt: [{ type: 'text', text: '你好' }] },
  });
  const fail = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bad' } },
    },
  });
  assert.equal(fail.params.update.content.text, 'bad');

  // Named session (even literal __default__) is unaffected.
  const ok = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: '__default__',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bad' } },
    },
  });
  assert.equal(ok.params.update.content.text, 'ZH(bad)');

  // Prompt RPC response ends the ID-less turn boundary.
  await adapter.output({ jsonrpc: '2.0', id: 200, result: {} });
  const recovered = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'good' } },
    },
  });
  assert.equal(recovered.params.update.content.text, 'ZH(good)');
});

test('re-translates identical sentence in a new turn for both unnamed and named messages', async () => {
  let outCount = 0;
  const { translate, calls } = makeRecorder(
    {},
    {
      onCall: async (text, direction) => {
        if (direction === 'in') return `EN(${text})`;
        outCount += 1;
        return `ZH${outCount}(${text})`;
      },
    }
  );
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  // Turn 1 (unnamed)
  await adapter.input({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: { sessionId: 'sess_ctx', prompt: [{ type: 'text', text: '第一轮' }] },
  });
  const t1u = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_ctx',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
    },
  });
  // Turn 1 (named)
  const t1n = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_ctx',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'same_id',
        content: { type: 'text', text: 'Done.' },
      },
    },
  });
  await adapter.output({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } });

  // Turn 2 (different prompt context, same sentence)
  await adapter.input({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/prompt',
    params: { sessionId: 'sess_ctx', prompt: [{ type: 'text', text: '第二轮' }] },
  });
  const t2u = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_ctx',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
    },
  });
  const t2n = await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_ctx',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'same_id',
        content: { type: 'text', text: 'Done.' },
      },
    },
  });

  assert.equal(t1u.params.update.content.text, 'ZH1(Done.)');
  assert.equal(t1n.params.update.content.text, 'ZH2(Done.)');
  assert.equal(t2u.params.update.content.text, 'ZH3(Done.)');
  assert.equal(t2n.params.update.content.text, 'ZH4(Done.)');
  assert.equal(calls.filter((c) => c.direction === 'out').length, 4);
});

test('does not coalesce an in-flight replay call with a live call after replay ends', async () => {
  const gates = [];
  const calls = [];
  const adapter = createAntigravity({
    failureText: '[翻译失败]',
    translate: async (text, direction, meta) => {
      calls.push({ text, direction, meta });
      await new Promise((resolve) => {
        gates.push(resolve);
      });
      return meta.replay ? `REPLAY(${text})` : `LIVE(${text})`;
    },
  });

  await adapter.input({
    jsonrpc: '2.0',
    id: 77,
    method: 'session/load',
    params: { sessionId: 'sess_race' },
  });

  const pReplay = adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_race',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm_race',
        content: { type: 'text', text: 'Same' },
      },
    },
  });
  await adapter.output({ jsonrpc: '2.0', id: 77, result: {} });
  const pLive = adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_race',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm_race',
        content: { type: 'text', text: 'Same' },
      },
    },
  });

  for (const resolve of gates) resolve();
  const [rReplay, rLive] = await Promise.all([pReplay, pLive]);
  assert.equal(rReplay.params.update.content.text, 'REPLAY(Same)');
  assert.equal(rLive.params.update.content.text, 'LIVE(Same)');
  assert.deepEqual(calls, [
    { text: 'Same', direction: 'out', meta: { sessionId: 'sess_race', replay: true } },
    { text: 'Same', direction: 'out', meta: { sessionId: 'sess_race' } },
  ]);
});

function compactionFixture() {
  const { translate, calls } = makeRecorder();
  const completed = [];
  translate.compact = async (sessionId, event) => completed.push({ sessionId, ...event });
  const adapter = createAntigravity({ translate });
  async function update(compactionId, patch, sessionId = 's') {
    const msg = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'compaction_update', compactionId, ...patch } },
    };
    const before = structuredClone(msg);
    assert.deepEqual(await adapter.output(msg), before);
  }
  const chunk = (id, text) =>
    update(id, { sessionUpdate: 'compaction_summary_chunk', content: { type: 'text', text } });
  const done = (id, fields = {}, session) => update(id, { status: 'completed', ...fields }, session);
  return { adapter, update, chunk, done, calls, completed, translate };
}
test('ACP compact summary is observed once per live session without translating the event', async () => {
  const a = compactionFixture();
  await a.done('one', { summary: [{ type: 'text', text: 'The glossary.' }] });
  await a.done('one', { summary: [{ type: 'text', text: 'Late replacement.' }] });
  await a.chunk('one', 'Late chunk');
  await a.done('one', {}, 'second');
  assert.equal(a.calls.length, 0);
  assert.deepEqual(a.completed, [
    { sessionId: 's', eventId: 'one', summary: 'The glossary.' },
    { sessionId: 'second', eventId: 'one', summary: undefined },
  ]);
});

test('ACP streamed summaries support replacement and explicit clearing', async () => {
  const a = compactionFixture();
  await a.update('chunk', { status: 'in_progress' });
  await a.chunk('chunk', 'A ');
  await a.chunk('chunk', 'term.');
  await a.done('chunk');
  await a.chunk('replace', 'Draft');
  await a.update('replace', { summary: [{ type: 'text', text: 'Replaced.' }] });
  assert.equal(a.completed.length, 1);
  await a.done('replace');
  assert.deepEqual(
    a.completed.map((v) => v.summary),
    ['A term.', 'Replaced.']
  );
  for (const [index, summary] of [
    null,
    [],
    [{ type: 'image', data: 'hidden' }],
    [{ type: 'text', text: 42 }],
    'unexpected',
  ].entries()) {
    const id = 'empty-' + index;
    await a.chunk(id, 'Discarded text');
    await a.done(id, { summary });
    assert.equal(a.completed.at(-1).eventId, id);
    assert.equal(a.completed.at(-1).summary, undefined);
  }
});
test('invalid session and compaction IDs and non-success terminal events are ignored', async () => {
  const a = compactionFixture();
  for (const v of [null, '  ', 7]) {
    await a.done(v);
    await a.done('same', {}, v);
  }
  for (const status of ['failed', 'cancelled', 'in_progress', '_new_status', null, 42]) {
    const id = 'bad-' + String(status);
    await a.update(id, { status });
    if (['failed', 'cancelled'].includes(status)) await a.done(id);
  }
  assert.equal(a.completed.length, 0);
  await a.done('same');
  assert.equal(a.completed.length, 1);
});
test('load and resume history do not re-trigger compaction or suppress another session', async () => {
  for (const method of ['session/load', 'session/resume']) {
    const a = compactionFixture();
    await a.adapter.input({ method, id: 9, params: { sessionId: 's' } });
    await a.done('old');
    await a.done('other', {}, 'second');
    await a.adapter.output({ id: 9, result: {} });
    await a.done('old');
    await a.done('live');
    assert.deepEqual(
      a.completed.map((v) => v.eventId),
      ['other', 'live']
    );
  }
});
test('a command or prose alone cannot signal successful compaction', async () => {
  const a = compactionFixture();
  await a.adapter.input({
    method: 'session/prompt',
    id: 1,
    params: { sessionId: 's', prompt: [{ type: 'text', text: '/compact' }] },
  });
  for (const sessionUpdate of ['tool_call_update', 'agent_thought_chunk', 'agent_message_chunk']) {
    await a.adapter.output({
      method: 'session/update',
      params: {
        sessionId: 's',
        update: {
          sessionUpdate,
          status: 'completed',
          content: { type: 'text', text: 'Compaction complete.' },
        },
      },
    });
  }
  await a.adapter.output({ id: 1, result: { stopReason: 'end_turn' } });
  assert.deepEqual(a.completed, []);
});
test('oversize summaries and local observation errors never break ACP forwarding', async () => {
  const a = compactionFixture();
  await a.chunk('big', 'bad'.repeat(50000));
  await a.done('big');
  assert.equal(a.completed[0].summary, undefined);
  a.translate.compact = async () => {
    throw Error('store unavailable');
  };
  await a.done('throws');
  delete a.translate.compact;
  await a.done('disabled');
});

test('ACP preserves both exact runtime feedback instructions and translates surrounding prose', async () => {
  const { translate, calls } = makeRecorder();
  const a = createAntigravity({ translate });
  const runtime =
    "<runtime_info>In case you're asked: you are running in T3 Code through the ACP harness.</runtime_info>";
  for (const line of [
    'Use `t3_feedback` only when the user asks you to send T3 feedback.',
    "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
  ]) {
    const tail =
      runtime +
      '\n\n<pull_request_linking>pr</pull_request_linking>\n' +
      line +
      '\n\n<workspace_folders>中文目录</workspace_folders>';
    const msg = prompt('你好\n' + tail + '\n继续');
    assert.deepEqual(await a.input(msg), prompt('EN(你好)\n' + tail + '\nEN(继续)'));
  }
  assert.deepEqual(
    calls.map((c) => c.text),
    ['你好', '继续', '你好', '继续']
  );
  const near = runtime + '\nUse `t3_feedback` 请检查';
  assert.deepEqual(await a.input(prompt(near)), prompt(runtime + '\nEN(Use `t3_feedback` 请检查)'));
});

const acpUpdate = (update, sessionId = 's') => ({ method: 'session/update', params: { sessionId, update } });
const messageChunk = (text, sessionId) =>
  acpUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }, sessionId);

test('ACP structured helper leaves the exact prompt and each raw response chunk intact for its session only', async () => {
  const { groupChunks } = await import('../src/chunks.mjs');
  const { translate, calls } = makeRecorder();
  const a = groupChunks(createAntigravity({ translate }));
  const preamble =
    'Use only the input below. Do not use tools, read or write files, run commands, or ask questions.\nReturn only the requested JSON object.\n\n';
  const msg = prompt(preamble + '中文材料');
  assert.deepEqual(await a.input(structuredClone(msg)), msg);
  for (const text of ['{"title":', '"Example"}'])
    assert.deepEqual(await a.output(messageChunk(text)), messageChunk(text));
  assert.deepEqual(calls, []);
  assert.deepEqual(
    await a.output(messageChunk('Hello\n\n', 'other')),
    messageChunk('ZH(Hello)\n\n', 'other')
  );
  await a.output({ id: 1, result: { stopReason: 'end_turn' } });
  const similar = preamble.replace('JSON', 'XML') + '请检查';
  assert.deepEqual(await a.input(prompt(similar, 2)), prompt('EN(' + similar + ')', 2));
  assert.deepEqual(await a.output(messageChunk('Hello\n\n')), messageChunk('ZH(Hello)\n\n'));
});

test('ACP translates only interaction choice names, titles and form display fields', async () => {
  const { translate, calls } = makeRecorder();
  const a = createAntigravity({ translate });
  const permission = {
    id: 2,
    method: 'session/request_permission',
    params: {
      toolCall: { toolCallId: 'interaction_abc', title: 'Choose', rawInput: 'private' },
      options: [
        { name: 'First', optionId: 'same', kind: 'allow_once' },
        { name: 'Other', optionId: 'other' },
      ],
    },
  };
  const shown = await a.output(structuredClone(permission));
  assert.deepEqual(shown.params.toolCall, { ...permission.params.toolCall, title: 'ZH(Choose)' });
  assert.deepEqual(shown.params.options, [
    { ...permission.params.options[0], name: 'ZH(First)' },
    permission.params.options[1],
  ]);
  permission.params.toolCall.toolCallId = 'execute_abc';
  assert.deepEqual(await a.output(structuredClone(permission)), permission);
  const action = { id: 2, result: { outcome: { outcome: 'selected', optionId: 'same' } } };
  assert.deepEqual(await a.input(structuredClone(action)), action);
  const properties = {
    q1: { type: 'string', title: 'Choose', oneOf: [{ const: '固定', title: 'First', description: 'Fast' }] },
    q1_other: { type: 'string', title: 'Other' },
    q2: { type: 'array', items: { anyOf: [{ const: 'keep', title: 'Keep' }] } },
  };
  const form = {
    id: 'f',
    method: 'elicitation/create',
    params: { mode: 'form', message: 'Pick', requestedSchema: { properties, required: ['q1'] } },
  };
  const displayed = await a.output(structuredClone(form));
  assert.equal(displayed.id, 'f');
  assert.equal(displayed.params.message, 'ZH(Pick)');
  assert.deepEqual(displayed.params.requestedSchema, {
    required: ['q1'],
    properties: {
      q1: {
        type: 'string',
        title: 'ZH(Choose)',
        oneOf: [{ const: '固定', title: 'ZH(First)', description: 'ZH(Fast)' }],
      },
      q1_other: properties.q1_other,
      q2: { type: 'array', items: { anyOf: [{ const: 'keep', title: 'ZH(Keep)' }] } },
    },
  });
  const reply = {
    id: 'f',
    result: { action: 'accept', content: { q1: '固定', q1_other: '另一个', q2: ['keep'] } },
  };
  assert.deepEqual((await a.input(reply)).result.content, {
    q1: '固定',
    q1_other: 'EN(另一个)',
    q2: ['keep'],
  });
  assert.ok(!calls.some((c) => ['Other', '固定', 'keep', 'private'].includes(c.text)));
  form.params.mode = 'url';
  assert.deepEqual(await a.output(structuredClone(form)), form);
});

test('ACP plan and plan_update keep statuses, order, file plans and failed display fields intact', async () => {
  const { translate } = makeRecorder({ 'out:Broken': new Error('offline') });
  const a = createAntigravity({ translate });
  const entries = [
    { content: 'First', status: 'completed', priority: 'high' },
    { content: 'Next', status: 'pending' },
  ];
  for (const kind of ['plan', 'plan_update']) {
    const plan = { type: 'items', planId: 'p', entries };
    const update = kind === 'plan' ? { sessionUpdate: kind, entries } : { sessionUpdate: kind, plan };
    const result = (await a.output(acpUpdate(structuredClone(update)))).params.update;
    const expected = structuredClone(update);
    (expected.plan ?? expected).entries.forEach((e) => (e.content = 'ZH(' + e.content + ')'));
    assert.deepEqual(result, expected);
  }
  for (const update of [
    { sessionUpdate: 'plan_update', plan: { type: 'file', uri: 'file:///plan' } },
    { sessionUpdate: 'plan', entries: [{ content: 'Broken' }] },
  ])
    assert.deepEqual(await a.output(acpUpdate(structuredClone(update))), acpUpdate(update));
});

test('ACP monitor control records bypass translation while similar prose is rendered', async () => {
  const { translate, calls } = makeRecorder();
  const a = createAntigravity({ translate });
  for (const raw of [
    ' <monitor-event id="x">output</monitor-event>\n',
    'Monitor "aa00ff11" ended',
    'Monitor abcdef12-34 ended with status 0',
  ])
    assert.deepEqual(await a.output(messageChunk(raw)), messageChunk(raw));
  assert.deepEqual(calls, []);
  for (const prose of [
    'Monitor the process until it has ended',
    'About <monitor-event id="x">',
    'Monitor xyz ended',
  ])
    assert.deepEqual(await a.output(messageChunk(prose)), messageChunk('ZH(' + prose + ')'));
});

const toolFrame = (update, sessionId = 'main') =>
  acpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', ...update }, sessionId);
for (const [name, call, wrap] of [
  ['direct', { title: 'Running mcp_t3-code_send_to_user?', rawInput: { message: 'Hello' } }, (data) => data],
  ['proxy', { title: 'Run mcp_t3-code_tool_call', rawInput: { name: 'send_to_user', arguments: { message: 'Hello' } } },
    (data) => ({ result: { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] } })],
  ['lazy', { title: 'MCP Tool send_to_user', rawInput: { ServerName: 't3-code', ToolName: 'send_to_user', Arguments: { message: 'Hello' } } },
    (data) => [{ type: 'text', text: { text: JSON.stringify(data) } }]],
  ['terminal', { kind: 'execute', rawInput: { CommandLine: "acp-mcp-call send_to_user - <<'EOF'\n{}\nEOF" } },
    (data) => ({ exit_code: 0, output: 'Exit 0\nCommand output:\n' + JSON.stringify({ structuredContent: data }) + '\r\n' })],
]) {
  test('ACP send_to_user via ' + name + ' survives an id-only update in its own session', async () => {
    const { translate, calls } = makeRecorder();
    const { output } = createAntigravity({ translate });
    const start = toolFrame({ sessionUpdate: 'tool_call', ...call });
    assert.equal(JSON.stringify(await output(structuredClone(start))), JSON.stringify(start));
    const raw = (sentMessage) => wrap({ sentMessage, message: 'Do not repeat.' });
    for (const frame of [toolFrame({ rawOutput: raw('Other') }, 'other'), toolFrame({ rawOutput: 'Summary' }),
      toolFrame({ status: 'failed', rawOutput: raw('Failed') }), toolFrame({ rawOutput: { error: {}, result: raw('Error') } })])
      assert.deepEqual(await output(structuredClone(frame)), frame);
    if (name === 'terminal') {
      const failed = toolFrame({ rawOutput: { ...raw('Error'), exit_code: 1 } });
      assert.deepEqual(await output(structuredClone(failed)), failed);
    }
    if (name === 'proxy') await output(toolFrame({ title: call.title }));
    const end = (s) => toolFrame({ status: 'completed', rawOutput: raw(s) });
    for (let i = 0; i < 2; i++) assert.deepEqual(await output(end('Hello')), end('ZH(Hello)'));
    assert.deepEqual(calls.map((c) => c.text), ['Hello']);
  });
}

test('ACP update_steps translates checklist titles only, excluding forwarded child calls', async () => {
  const { translate, calls } = makeRecorder();
  const { output } = createAntigravity({ translate });
  const steps = (title) => ({ rawInput: { steps: [{ title, status: 'done' }] } });
  const call = { sessionUpdate: 'tool_call', title: 'Run update_steps', kind: 'other' };
  const child = toolFrame({ ...call, toolCallId: 'b468c81b-2044-4f34-93aa-16487d896d06:tool', ...steps('Child') });
  assert.deepEqual(await output(structuredClone(child)), child);
  assert.deepEqual(await output(toolFrame({ ...call, ...steps('Check') })), toolFrame({ ...call, ...steps('ZH(Check)') }));
  assert.deepEqual(await output(toolFrame(steps('Fix'))), toolFrame(steps('ZH(Fix)')));
  assert.deepEqual(calls.map((c) => c.text), ['Check', 'Fix']);
});

test('ACP markdown plans use chat translation and keep plan metadata', async () => {
  const { translate, calls } = makeRecorder();
  translate.fields = () => assert.fail();
  const { output } = createAntigravity({ translate });
  const plan = (content) => toolFrame({ sessionUpdate: 'plan_update', planId: 'p', plan: { type: 'markdown', content } });
  assert.deepEqual(await output(plan('# Check')), plan('ZH(# Check)'));
  assert.equal(calls.length, 1);
});

test('ACP terminal links recognize the actual command and ignore comments, heredoc bodies and unrelated tools', async () => {
  const { translate, calls } = makeRecorder();
  const { output } = createAntigravity({ translate });
  const result = (sentMessage) => ({ rawOutput: { sentMessage } });
  for (const call of [
    { title: 'Run mcp_t3-code_other' },
    { title: 'MCP Tool send_to_user', rawInput: { ServerName: 'other', ToolName: 'send_to_user' } },
    { kind: 'execute', rawInput: { command: '# acp-mcp-call send_to_user x\ncat <<EOF\nacp-mcp-call send_to_user y\nEOF' } },
  ]) {
    const other = toolFrame({ sessionUpdate: 'tool_call', ...call, ...result('Private') });
    assert.deepEqual(await output(structuredClone(other)), other);
  }
  const start = toolFrame({ sessionUpdate: 'tool_call', kind: 'execute', content: [{ type: 'terminal', terminalId: 'term' }] });
  await output(start);
  const cmd = acpUpdate({ sessionUpdate: 'terminal_update', terminalId: 'term', command: 'acp-mcp-call send_to_user {}' }, 'main');
  assert.deepEqual(await output(structuredClone(cmd)), cmd);
  assert.deepEqual(await output(toolFrame(result('Notice'))), toolFrame(result('ZH(Notice)')));
  assert.deepEqual(calls.map((c) => c.text), ['Notice']);
});

test('ACP unwraps result before applying T3 depth and leaves malformed and failed copies intact', async () => {
  const { translate, calls } = makeRecorder();
  const { output } = createAntigravity({ translate });
  const frame = (content) => toolFrame({ title: 'Run mcp_t3-code_send_to_user', rawOutput: { result: { content } } });
  const blocks = (sentMessage) => [{ type: 'text', text: JSON.stringify(JSON.stringify(JSON.stringify({ sentMessage }))) }];
  for (const other of [frame([{ text: '{oops' }]), frame([{ text: JSON.stringify(blocks('Too deep')[0].text) }]),
    frame([...blocks('Error'), { text: '{"_tag":"OrchestratorMcpFailure"}' }])])
    assert.deepEqual(await output(structuredClone(other)), other);
  assert.deepEqual(await output(frame(blocks('Notice'))), frame(blocks('ZH(Notice)')));
  assert.deepEqual(calls.map((c) => c.text), ['Notice']);
});
