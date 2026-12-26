import assert from 'node:assert/strict';
import test from 'node:test';

import { createAntigravity } from '../src/antigravity.mjs';

function makeRecorder(map = {}, options = {}) {
  const calls = [];
  async function translate(text, direction) {
    calls.push({ text, direction });
    if (options.onCall) {
      return options.onCall(text, direction, calls.length);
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
  const { translate, calls } = makeRecorder({ 'in:你好世界': 'Hello world' });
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
  assert.deepEqual(calls, [{ text: '你好世界', direction: 'in' }]);
  assert.equal(out.params.prompt[0].text, '  Hello world\n');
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
  assert.deepEqual(calls, [{ text: '请修复测试', direction: 'in' }]);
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
  assert.deepEqual(calls, [{ text: '查看日志', direction: 'in' }]);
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
  assert.deepEqual(calls, [{ text: '继续排查', direction: 'in' }]);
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

test('input fails closed on malformed or ambiguous T3 wrapper tags', async () => {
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
    await assert.rejects(() =>
      adapter.input({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: {
          sessionId: 'sess_bad',
          prompt: [{ type: 'text', text }],
        },
      })
    );
  }
  assert.equal(calls.length, 0);
});

test('input throws on attachments, unknown blocks, and invalid prompt payloads without partial mutation', async () => {
  const { translate } = makeRecorder({ 'in:你好': 'Hello' });
  const adapter = createAntigravity({ translate, failureText: '[翻译失败]' });

  const unsupportedBlocks = [
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
    { type: 'resource', resource: { uri: 'file:///a.txt', text: 'abc' } },
    { type: 'resource_link', uri: 'file:///a.pdf', name: 'a.pdf' },
    { type: 'future_block', payload: {} },
    { text: 'missing type' },
    { type: 'text', text: 42 },
  ];

  for (const block of unsupportedBlocks) {
    const firstText = { type: 'text', text: '你好' };
    await assert.rejects(() =>
      adapter.input({
        jsonrpc: '2.0',
        id: 9,
        method: 'session/prompt',
        params: {
          sessionId: 'sess_att',
          prompt: [firstText, block],
        },
      })
    );
    assert.equal(firstText.text, '你好');
  }

  await assert.rejects(() =>
    adapter.input({
      jsonrpc: '2.0',
      id: 10,
      method: 'session/prompt',
      params: { sessionId: 'sess_bad_params', prompt: 'not-an-array' },
    })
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

test('output never leaks English on failure, suppresses trailing chunks, and resets on replay or new turn', async () => {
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
  assert.equal(out1.params.update.content.text, '[翻译失败]');
  assert.equal(await adapter.output(chunk2), null);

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

  // session/load clears failure flag so replay can retry once translator recovers.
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

test('output resets unnamed ACP v1 stream failure at turn boundaries', async () => {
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
  assert.equal(firstFail.params.update.content.text, '[翻译失败]');

  // Subsequent chunk in the same unnamed turn is suppressed.
  assert.equal(
    await adapter.output({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess_v1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail' } },
      },
    }),
    null
  );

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

  // state_update idle also resets an unnamed failure boundary.
  await adapter.output({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess_v1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bad' } },
    },
  });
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

test('output replaces invalid translator output and failing agent_message blocks with failureText', async () => {
  const adapter = createAntigravity({
    failureText: '[翻译失败]',
    translate: async (text) => {
      if (text === 'empty') return '   ';
      if (text === 'bad') throw new Error('err');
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
        content: { type: 'text', text: 'empty' },
      },
    },
  };
  assert.equal((await adapter.output(emptyChunk)).params.update.content.text, '[翻译失败]');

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
        ],
      },
    },
  };
  const out = await adapter.output(upsert);
  assert.equal(out.params.update.content[0].text, 'ZH(ok)');
  assert.equal(out.params.update.content[1].type, 'image');
  assert.equal(out.params.update.content[2].text, '[翻译失败]');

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
