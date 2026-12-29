// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClaude } from '../src/claude.mjs';

function makeRecorder(impl) {
  const calls = [];
  const translate = async (text, direction, meta) => {
    const { signal, ...recorded } = meta;
    calls.push({ text, direction, meta: recorded });
    return impl(text, direction, calls.length, meta);
  };
  return { translate, calls };
}

describe('createClaude option validation', () => {
  it('throws when translate is missing or not a function', () => {
    assert.throws(() => createClaude(), TypeError);
    assert.throws(() => createClaude({ translate: 'nope' }), TypeError);
  });

  it('throws when failureText is not a string', () => {
    assert.throws(() => createClaude({ translate: async (t) => t, failureText: 123 }), TypeError);
  });

  it('returns input and output methods synchronously', () => {
    const adapter = createClaude({ translate: async (t) => t });
    assert.equal(typeof adapter.input, 'function');
    assert.equal(typeof adapter.output, 'function');
  });
});

describe('input translation and rejection', () => {
  it('translates ordinary string user messages from Chinese to English', async () => {
    const { translate, calls } = makeRecorder((text, dir, count, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, false);
      assert.equal(dir, 'in');
      return `EN:${text}`;
    });
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const msg = {
      type: 'user',
      message: { role: 'user', content: '你好，帮我检查代码' },
    };
    const out = await adapter.input(msg);

    assert.equal(out, msg);
    assert.equal(out.message.content, 'EN:你好，帮我检查代码');
    assert.deepEqual(calls, [
      { text: '你好，帮我检查代码', direction: 'in', meta: { sessionId: undefined } },
    ]);
  });

  it('translates text blocks while leaving tool_result blocks untouched', async () => {
    const { translate, calls } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const msg = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }],
          },
          { type: 'text', text: '继续修复' },
        ],
      },
    };
    const out = await adapter.input(msg);

    assert.deepEqual(out.message.content[0], {
      type: 'tool_result',
      tool_use_id: 'toolu_1',
      content: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }],
    });
    assert.equal(out.message.content[1].text, 'EN:继续修复');
    assert.deepEqual(calls, [{ text: '继续修复', direction: 'in', meta: { sessionId: undefined } }]);
  });

  it('passes through empty or whitespace-only user messages without calling translate', async () => {
    const { translate, calls } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const emptyMsg = { type: 'user', message: { role: 'user', content: '   ' } };
    const out = await adapter.input(emptyMsg);

    assert.equal(out.message.content, '   ');
    assert.equal(calls.length, 0);
  });

  it('throws and does not mutate message when input translation fails', async () => {
    const { translate, calls } = makeRecorder((text, _dir, count) => {
      if (count === 2) throw new Error('network down');
      return `EN:${text}`;
    });
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const msg = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '第一段' },
          { type: 'text', text: '第二段' },
        ],
      },
    };

    await assert.rejects(() => adapter.input(msg), /network down/);
    assert.equal(msg.message.content[0].text, '第一段');
    assert.equal(msg.message.content[1].text, '第二段');
    assert.equal(calls.length, 2);
  });

  it('throws when translator returns a non-string on input', async () => {
    const adapter = createClaude({
      translate: async () => null,
      failureText: '[ERR]',
    });

    const msg = { type: 'user', message: { role: 'user', content: '你好' } };
    await assert.rejects(() => adapter.input(msg), TypeError);
    assert.equal(msg.message.content, '你好');
  });

  it('passes through arbitrary attachments and translates only text, including cited blocks', async () => {
    const { translate, calls } = makeRecorder((text) => 'EN:' + text);
    const adapter = createClaude({ translate });
    const blocks = [
      { type: 'image', source: { type: 'base64', data: 'BBB' } },
      { type: 'image', url: 'data:image/png;base64,xyz' },
      { type: 'image' },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'CCC' } },
      { type: 'unknown', text: '原样保留' },
      { type: 'text', text: 123 },
      null,
      42,
    ];
    for (const content of [42, null, { unexpected: true }, blocks, '请总结',
      [...blocks, { type: 'text', text: '看这张图', citations: [{ type: 'char_location' }] }]]) {
      const msg = {
        type: 'user',
        attachments: [{ name: 'notes.pdf' }],
        message: { role: 'user', content, attachments: ['附件'] },
      };
      const expected = structuredClone(msg);
      if (typeof content === 'string') expected.message.content = 'EN:请总结';
      if (Array.isArray(content) && content.at(-1)?.citations) expected.message.content.at(-1).text = 'EN:看这张图';
      assert.deepEqual(await adapter.input(msg), expected);
    }
    assert.deepEqual(calls.map((c) => c.text), ['请总结', '看这张图']);
  });

  it('allows empty attachments array on ordinary user messages', async () => {
    const { translate } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const msg = {
      type: 'user',
      attachments: [],
      message: { role: 'user', content: '你好' },
    };
    const out = await adapter.input(msg);
    assert.equal(out.message.content, 'EN:你好');
  });

  it('passes through system/developer instructions, control messages, metadata, and synthetic user messages untouched', async () => {
    const { translate, calls } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const messages = [
      {
        type: 'control_request',
        request_id: 'req_1',
        request: { subtype: 'can_use_tool', tool_name: 'Bash' },
      },
      {
        type: 'control_response',
        response: { subtype: 'success', request_id: 'req_1', response: { behavior: 'allow' } },
      },
      { type: 'system', subtype: 'init', session_id: 'sess_1' },
      { type: 'user', isSynthetic: true, message: { role: 'user', content: 'synthetic runtime note' } },
      { type: 'user', isReplay: true, message: { role: 'user', content: 'replayed prompt' } },
      { type: 'user', isMeta: true, message: { role: 'user', content: 'meta command context' } },
      {
        type: 'user',
        parent_tool_use_id: 'toolu_parent',
        message: { role: 'user', content: 'subagent input' },
      },
      {
        type: 'user',
        origin: { kind: 'task-notification' },
        message: { role: 'user', content: 'background task finished' },
      },
      {
        type: 'user',
        tool_use_result: { stdout: 'ok' },
        message: { role: 'user', content: 'tool output echo' },
      },
      { type: 'user', message: { role: 'system', content: 'system instruction' } },
      { type: 'user', message: { role: 'developer', content: 'developer instruction' } },
      { type: 'user', subtype: 'queue', message: { role: 'user', content: 'machine text' } },
      { type: 'user', tool_use_result: {}, message: { role: 'user', content: '工具结果' } },
      { type: 'user', message: { role: 'assistant', content: '原样保留' } },
    ];

    for (const msg of messages) {
      const snapshot = structuredClone(msg);
      const out = await adapter.input(msg);
      assert.deepEqual(out, snapshot);
    }
    assert.equal(calls.length, 0);
  });

  it('treats wrapper tags as ordinary user text even when unclosed', async () => {
    const { translate, calls } = makeRecorder((text) => 'EN:' + text);
    const adapter = createClaude({ translate });
    const examples = [
      '你好 <system-reminder>internal note</system-reminder>',
      '<system-reminder>oops',
      '<system-reminder>synthetic reminder</system-reminder>',
      '<command-name>/status</command-name>\n<command-args></command-args>',
    ];
    for (const content of examples) {
      const out = await adapter.input({ type: 'user', message: { role: 'user', content } });
      assert.equal(out.message.content, 'EN:' + content);
    }
    assert.deepEqual(calls.map((call) => call.text), examples);
  });

  it('translates Chinese prompts even in machine frames', async () => {
    const adapter = createClaude({ translate: async (value) => value.replace('开始', 'Start') });
    for (const markers of [
      { isSynthetic: true }, { isReplay: true }, { isMeta: true }, { parent_tool_use_id: 'tool' },
      { subtype: 'queue' }, { origin: { kind: 'task-notification' } },
    ]) {
      const frame = { ...markers, type: 'user', message: { role: 'user', content: '开始' } };
      assert.deepEqual(await adapter.input(frame), { ...markers, type: 'user', message: { role: 'user', content: 'Start' } });
    }
  });
});

describe('output translation, partial hiding, thinking, tools, and deduplication', () => {
  it('hides English partial text stream events while preserving thinking and tool_use deltas', async () => {
    const { translate, calls } = makeRecorder((text, dir) => {
      assert.equal(dir, 'out');
      return `ZH:${text}`;
    });
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const sequence = [
      { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', content: [] } } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Step 1' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig_1' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } },
      },
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world.' } },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"path":"a.js"}' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 2 } },
      { type: 'stream_event', event: { type: 'message_stop' } },
    ];

    const outputs = [];
    for (const msg of sequence) {
      outputs.push(await adapter.output(msg));
    }

    assert.equal(outputs[0].event.type, 'message_start');
    assert.equal(outputs[1].event.content_block.type, 'thinking');
    assert.equal(outputs[2].event.delta.thinking, 'Step 1');
    assert.equal(outputs[3].event.delta.signature, 'sig_1');
    assert.equal(outputs[4].event.type, 'content_block_stop');
    assert.deepEqual(outputs[5].event.content_block, { type: 'text', text: '' });
    assert.equal(outputs[6], null);
    assert.equal(outputs[7], null);
    assert.equal(outputs[8].event.type, 'content_block_stop');
    assert.equal(outputs[9].event.content_block.type, 'tool_use');
    assert.equal(outputs[10].event.delta.partial_json, '{"path":"a.js"}');
    assert.equal(outputs[11].event.type, 'content_block_stop');
    assert.equal(outputs[12].event.type, 'message_stop');
    assert.equal(calls.length, 0);
  });

  it('tracks hidden text block indexes independently per parent_tool_use_id scope', async () => {
    const { translate } = makeRecorder((text) => `ZH:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    // Main scope index 0 is text (hidden); subagent scope index 0 is tool_use (kept).
    const r1 = await adapter.output({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    });
    const r2 = await adapter.output({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_sub',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't2', name: 'Grep', input: {} },
      },
    });
    const r3 = await adapter.output({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_sub',
      event: { type: 'content_block_stop', index: 0 },
    });
    const r4 = await adapter.output({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 0 },
    });

    assert.equal(r1, null);
    assert.notEqual(r2, null);
    assert.notEqual(r3, null);
    assert.equal(r4, null);
  });

  it('translates mixed assistant text while preserving thinking, redacted_thinking, and tool_use', async () => {
    const { translate, calls } = makeRecorder((text, dir) => {
      assert.equal(dir, 'out');
      return `ZH:${text}`;
    });
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const assistantMsg = {
      type: 'assistant',
      uuid: 'u_1',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Internal reasoning chain' },
          { type: 'redacted_thinking', data: 'opaque' },
          { type: 'text', text: 'Checking the file now.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'README.md' } },
        ],
      },
    };

    const out = await adapter.output(assistantMsg);

    assert.equal(out.message.content[0].thinking, 'Internal reasoning chain');
    assert.equal(out.message.content[1].data, 'opaque');
    assert.equal(out.message.content[2].text, 'ZH:Checking the file now.');
    assert.deepEqual(out.message.content[3], {
      type: 'tool_use',
      id: 'toolu_1',
      name: 'Read',
      input: { file_path: 'README.md' },
    });
    assert.deepEqual(calls, [
      { text: 'Checking the file now.', direction: 'out', meta: { sessionId: undefined } },
    ]);
  });

  it('reuses cached translation for replayed assistant messages and matching result body', async () => {
    const { translate, calls } = makeRecorder((text, dir, n) => `ZH${n}:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const assistant1 = {
      type: 'assistant',
      uuid: 'u_10',
      message: {
        id: 'msg_10',
        role: 'assistant',
        content: [{ type: 'text', text: 'All tests pass.' }],
      },
    };
    const assistantReplay = {
      type: 'assistant',
      uuid: 'u_10',
      message: {
        id: 'msg_10',
        role: 'assistant',
        content: [{ type: 'text', text: 'All tests pass.' }],
      },
    };
    const resultMsg = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'All tests pass.',
      total_cost_usd: 0.02,
      usage: { input_tokens: 10, output_tokens: 5 },
    };

    const out1 = await adapter.output(assistant1);
    const out2 = await adapter.output(assistantReplay);
    const out3 = await adapter.output(resultMsg);

    assert.equal(out1.message.content[0].text, 'ZH1:All tests pass.');
    assert.equal(out2.message.content[0].text, 'ZH1:All tests pass.');
    assert.equal(out3.result, 'ZH1:All tests pass.');
    assert.equal(out3.total_cost_usd, 0.02);
    assert.deepEqual(out3.usage, { input_tokens: 10, output_tokens: 5 });
    assert.equal(calls.length, 1);

    // Next turn translates fresh after result cleared the turn cache.
    const nextTurn = {
      type: 'assistant',
      uuid: 'u_11',
      message: {
        id: 'msg_11',
        role: 'assistant',
        content: [{ type: 'text', text: 'All tests pass.' }],
      },
    };
    const out4 = await adapter.output(nextTurn);
    assert.equal(out4.message.content[0].text, 'ZH2:All tests pass.');
    assert.equal(calls.length, 2);
  });

  it('reuses joined multi-block translation when result matches concatenated assistant text', async () => {
    const { translate, calls } = makeRecorder((text) => `ZH:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    await adapter.output({
      type: 'assistant',
      message: {
        id: 'msg_20',
        role: 'assistant',
        content: [
          { type: 'text', text: 'First.' },
          { type: 'text', text: 'Second.' },
        ],
      },
    });
    const outResult = await adapter.output({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'First.\n\nSecond.',
    });

    assert.equal(outResult.result, 'ZH:First.\n\nZH:Second.');
    assert.equal(calls.length, 2);
  });

  it('preserves the original reply and its final echo without retrying the same failure', async () => {
    const { translate, calls } = makeRecorder((text, _dir, count) => {
      if (count === 1) throw new Error('upstream timeout');
      return `ZH:${text}`;
    });
    const adapter = createClaude({ translate, failureText: '[翻译失败]' });

    const out1 = await adapter.output({
      type: 'assistant',
      message: {
        id: 'msg_fail',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Do not translate' },
          { type: 'text', text: 'Summary line' },
          { type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'echo hi' } },
        ],
      },
    });

    assert.equal(out1.message.content[0].thinking, 'Do not translate');
    assert.equal(out1.message.content[1].text, 'Summary line');
    assert.equal(out1.message.content[2].name, 'Bash');

    // The result echoes the same reply and must not change the display.
    const out2 = await adapter.output({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Summary line',
    });
    assert.equal(out2.result, 'Summary line');
    assert.equal(calls.length, 1);
  });

  it('preserves the original result for a non-string translation', async () => {
    const adapter = createClaude({
      translate: async () => 404,
      failureText: '[FAIL]',
    });

    const out = await adapter.output({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
    });
    assert.equal(out.result, 'Done.');
  });

  it('does not translate error results, auth status, system events, tool results, or control approvals', async () => {
    const { translate, calls } = makeRecorder((text) => `ZH:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const passthrough = [
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] },
      { type: 'result', subtype: 'success', is_error: true, result: 'Authentication required' },
      { type: 'system', subtype: 'init', session_id: 's1', model: 'claude' },
      { type: 'auth_status', isAuthenticating: false, output: ['ok'] },
      { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Edit' } },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'stdout text' }],
        },
      },
      { type: 'tool_progress', tool_use_id: 't1', tool_name: 'Bash' },
    ];

    for (const msg of passthrough) {
      const snapshot = structuredClone(msg);
      const out = await adapter.output(msg);
      assert.deepEqual(out, snapshot);
    }
    assert.equal(calls.length, 0);
  });

  it('handles a full mixed turn of partial, thinking, tool_use, tool_result, approval, assistant, and result', async () => {
    const { translate, calls } = makeRecorder((text, dir) => `${dir.toUpperCase()}:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const userIn = await adapter.input({
      type: 'user',
      message: { role: 'user', content: '检查状态' },
    });
    assert.equal(userIn.message.content, 'IN:检查状态');

    const dropped = await adapter.output({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Running check...' },
      },
    });
    assert.equal(dropped, null);

    const approval = await adapter.output({
      type: 'control_request',
      request_id: 'req_2',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'git status' } },
    });
    assert.equal(approval.request.tool_name, 'Bash');

    const approvalReply = await adapter.input({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'req_2', response: { behavior: 'allow' } },
    });
    assert.equal(approvalReply.response.response.behavior, 'allow');

    const assistant = await adapter.output({
      type: 'assistant',
      message: {
        id: 'msg_turn',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Plan check' },
          { type: 'text', text: 'Working tree is clean.' },
          { type: 'tool_use', id: 'toolu_git', name: 'Bash', input: { command: 'git status' } },
        ],
      },
    });
    assert.equal(assistant.message.content[0].thinking, 'Plan check');
    assert.equal(assistant.message.content[1].text, 'OUT:Working tree is clean.');
    assert.equal(assistant.message.content[2].input.command, 'git status');

    const result = await adapter.output({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Working tree is clean.',
    });
    assert.equal(result.result, 'OUT:Working tree is clean.');

    assert.deepEqual(calls, [
      { text: '检查状态', direction: 'in', meta: { sessionId: undefined } },
      { text: 'Working tree is clean.', direction: 'out', meta: { sessionId: undefined } },
    ]);
  });

  it('returns primitive and null messages unchanged', async () => {
    const adapter = createClaude({ translate: async (t) => t, failureText: '[ERR]' });
    assert.equal(await adapter.input(null), null);
    assert.equal(await adapter.output(null), null);
    assert.equal(await adapter.output('raw'), 'raw');
  });
});

describe('session history isolation and context-aware deduplication', () => {
  it('passes explicit session_id without putting it into translated text', async () => {
    const { translate, calls } = makeRecorder((text, dir) => `${dir.toUpperCase()}:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const userOut = await adapter.input({
      type: 'user',
      session_id: 'sess_explicit',
      message: { role: 'user', content: '检查构建' },
    });
    const assistantOut = await adapter.output({
      type: 'assistant',
      session_id: 'sess_explicit',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Build ok.' }] },
    });
    const resultOut = await adapter.output({
      type: 'result',
      session_id: 'sess_explicit',
      subtype: 'success',
      is_error: false,
      result: 'Build ok.',
    });

    assert.equal(userOut.message.content, 'IN:检查构建');
    assert.equal(assistantOut.message.content[0].text, 'OUT:Build ok.');
    assert.equal(resultOut.result, 'OUT:Build ok.');
    assert.deepEqual(calls, [
      { text: '检查构建', direction: 'in', meta: { sessionId: 'sess_explicit' } },
      { text: 'Build ok.', direction: 'out', meta: { sessionId: 'sess_explicit' } },
    ]);
  });

  it('uses system/init session_id for ID-less messages until a conflicting top-level session_id appears', async () => {
    const { translate, calls } = makeRecorder((text, dir) => `${dir.toUpperCase()}:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    await adapter.output({ type: 'system', subtype: 'init', session_id: 'sess_init' });
    await adapter.input({ type: 'user', message: { role: 'user', content: '第一条' } });
    await adapter.output({
      type: 'assistant',
      session_id: 'sess_init',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'First reply.' }] },
    });
    await adapter.input({ type: 'user', message: { role: 'user', content: '第二条' } });

    // A conflicting top-level session_id invalidates init fallback for subsequent ID-less messages.
    await adapter.input({
      type: 'user',
      session_id: 'sess_other',
      message: { role: 'user', content: '另一个线程' },
    });
    await adapter.input({ type: 'user', message: { role: 'user', content: '无ID后续' } });

    // A new system/init establishes the new process session_id.
    await adapter.output({ type: 'system', subtype: 'init', session_id: 'sess_new' });
    await adapter.input({ type: 'user', message: { role: 'user', content: '新会话' } });

    assert.deepEqual(calls, [
      { text: '第一条', direction: 'in', meta: { sessionId: 'sess_init' } },
      { text: 'First reply.', direction: 'out', meta: { sessionId: 'sess_init' } },
      { text: '第二条', direction: 'in', meta: { sessionId: 'sess_init' } },
      { text: '另一个线程', direction: 'in', meta: { sessionId: 'sess_other' } },
      { text: '无ID后续', direction: 'in', meta: { sessionId: undefined } },
      { text: '新会话', direction: 'in', meta: { sessionId: 'sess_new' } },
    ]);
  });

  it('does not inherit session_id from prior non-init messages when system/init was absent', async () => {
    const { translate, calls } = makeRecorder((text, dir) => `${dir.toUpperCase()}:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    await adapter.input({
      type: 'user',
      session_id: 'sess_a',
      message: { role: 'user', content: '线程A' },
    });
    await adapter.input({
      type: 'user',
      message: { role: 'user', content: '缺ID消息' },
    });

    assert.deepEqual(calls, [
      { text: '线程A', direction: 'in', meta: { sessionId: 'sess_a' } },
      { text: '缺ID消息', direction: 'in', meta: { sessionId: undefined } },
    ]);
  });

  it('scopes subagent messages by session and parent tool without invalidating main session', async () => {
    const { translate, calls } = makeRecorder((text, dir) => `${dir.toUpperCase()}:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    await adapter.output({ type: 'system', subtype: 'init', session_id: 'sess_main' });
    await adapter.output({
      type: 'assistant',
      session_id: 'sess_sub',
      parent_tool_use_id: 'toolu_sub_1',
      message: { id: 'msub', role: 'assistant', content: [{ type: 'text', text: 'Subagent note.' }] },
    });
    await adapter.input({
      type: 'user',
      message: { role: 'user', content: '主线程继续' },
    });

    assert.deepEqual(calls, [
      { text: 'Subagent note.', direction: 'out', meta: { sessionId: 'sess_sub/toolu_sub_1' } },
      { text: '主线程继续', direction: 'in', meta: { sessionId: 'sess_main' } },
    ]);
  });

  it('isolates assistant/result replay cache per session and re-translates on new turn', async () => {
    let count = 0;
    const { translate, calls } = makeRecorder((text, dir) => {
      if (dir === 'in') return `IN:${text}`;
      count += 1;
      return `ZH${count}:${text}`;
    });
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const a1 = await adapter.output({
      type: 'assistant',
      session_id: 'sess_1',
      message: { id: 'same_id', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    });
    const b1 = await adapter.output({
      type: 'assistant',
      session_id: 'sess_2',
      message: { id: 'same_id', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    });
    const rNoId = await adapter.output({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
    });
    const r1 = await adapter.output({
      type: 'result',
      session_id: 'sess_1',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
    });

    // New turn in sess_2 via user input (even without prior result) clears sess_2 cache only.
    await adapter.input({
      type: 'user',
      session_id: 'sess_2',
      message: { role: 'user', content: '新回合' },
    });
    const b2 = await adapter.output({
      type: 'assistant',
      session_id: 'sess_2',
      message: { id: 'same_id', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    });

    assert.equal(a1.message.content[0].text, 'ZH1:Done.');
    assert.equal(b1.message.content[0].text, 'ZH2:Done.');
    assert.equal(rNoId.result, 'ZH3:Done.');
    assert.equal(r1.result, 'ZH1:Done.');
    assert.equal(b2.message.content[0].text, 'ZH4:Done.');
    assert.deepEqual(calls, [
      { text: 'Done.', direction: 'out', meta: { sessionId: 'sess_1' } },
      { text: 'Done.', direction: 'out', meta: { sessionId: 'sess_2' } },
      { text: 'Done.', direction: 'out', meta: { sessionId: undefined } },
      { text: '新回合', direction: 'in', meta: { sessionId: 'sess_2' } },
      { text: 'Done.', direction: 'out', meta: { sessionId: 'sess_2' } },
    ]);
  });
});

describe('Claude interactive tool displays', () => {
  const permission = (tool_name, input) => ({
    type: 'control_request', request_id: 'permission', request: { subtype: 'can_use_tool', tool_name, input },
  });
  const response = (updatedInput, request_id = 'permission') => ({
    type: 'control_response', response: { request_id, subtype: 'success', response: { behavior: 'allow', updatedInput } },
  });

  it('maps single, multiple, ambiguous and free-text answers back to the original questions', async () => {
    const input = {
      questions: [
        {
          header: 'Color', question: 'Which color?', multiSelect: false,
          options: [{ label: 'Red', description: 'Warm', preview: 'Sample' }, { label: 'Blue' }],
        },
        { question: 'Which tools?', multiSelect: true, options: [{ label: 'Inspect' }, { label: 'Check' }] },
        { question: 'Other wishes?', options: [] },
      ],
    };
    const { translate, calls } = makeRecorder((text) => ({
      Color: '颜色', 'Which color?': '哪种颜色？', Red: '红色', Blue: '蓝色', Warm: '暖色', Sample: '样例',
      'Which tools?': '哪些工具？', Inspect: '检查', Check: '检查', 'Other wishes?': '其他要求？',
      先预览: 'Preview first', 只读: 'Read only',
    })[text]);
    const adapter = createClaude({ translate });
    const shown = (await adapter.output(permission('AskUserQuestion', input))).request.input;
    assert.deepEqual(shown.questions[0], {
      header: '颜色', question: '哪种颜色？', multiSelect: false,
      options: [{ label: '红色', description: '暖色', preview: '样例' }, { label: '蓝色' }],
    });
    const labels = shown.questions[1].options.map((option) => option.label);
    assert.equal(labels[0], '检查');
    assert.notEqual(labels[1], labels[0]);
    assert.equal(shown.questions[1].question, '哪些工具？');
    assert.equal(shown.questions[2].question, '其他要求？');
    const answer = response({
      ...shown,
      answers: { '哪种颜色？': '蓝色', '哪些工具？': labels.toReversed().join(', ') + ', 先预览', '其他要求？': '只读' },
      annotations: { '哪种颜色？': { note: 'keep' } },
    });
    assert.equal(adapter.urgentInput(answer), false);
    const restored = (await adapter.input(answer)).response.response.updatedInput;
    assert.deepEqual(restored, {
      ...input,
      answers: { 'Which color?': 'Blue', 'Which tools?': 'Check, Inspect, Preview first', 'Other wishes?': 'Read only' },
      annotations: { 'Which color?': { note: 'keep' } },
    });
    assert.deepEqual(calls.filter((c) => c.direction === 'in').map((c) => c.text), ['先预览', '只读']);
    assert.equal(adapter.urgentInput(response({})), true);
  });

  it('only holds control replies requiring translation or answer restoration', async () => {
    const adapter = createClaude({ translate: async () => 'Wait' });
    const msg = response({}, 'other');
    assert.equal(adapter.urgentInput(msg), true);
    msg.response.response.message = '稍等';
    assert.equal(adapter.urgentInput(msg), false);
    assert.equal((await adapter.input(msg)).response.response.message, 'Wait');
    await adapter.output(permission('AskUserQuestion', { questions: [{ question: 'Go?' }] }));
    assert.equal(adapter.urgentInput(response({})), false);
    await adapter.output({ type: 'control_cancel_request', request_id: 'permission' });
    assert.equal(adapter.urgentInput(response({})), true);
  });

  it('displays ExitPlanMode consistently in the tool and permission, then restores the accepted plan', async () => {
    const { translate, calls } = makeRecorder((text, dir, n) => '检查计划 ' + n);
    const adapter = createClaude({ translate });
    const input = { plan: 'Inspect plan', allowedPrompts: [{ tool: 'Bash', prompt: 'unchanged' }] };
    const block = { type: 'tool_use', id: 'plan', name: 'ExitPlanMode', input };
    const event = await adapter.output({ type: 'assistant', message: { id: 'm', content: [block] } });
    const shown = (await adapter.output(permission('ExitPlanMode', input))).request.input;
    assert.deepEqual(shown, { ...input, plan: '检查计划 1' });
    assert.deepEqual(event.message.content[0].input, shown);
    assert.deepEqual((await adapter.input(response(shown))).response.response.updatedInput, input);
    assert.equal(calls.length, 1);
  });
});

describe('Claude output routing', () => {
  for (const name of ['Agent', 'Task']) {
    it(name + ' reuses one subagent translation across both result shapes and the task summary', async () => {
      const { translate, calls } = makeRecorder((text, dir, n) => '检查完成 ' + n);
      const adapter = createClaude({ translate });
      const tool = { type: 'tool_use', name, id: 'child', input: { prompt: 'private' } };
      await adapter.output({ type: 'assistant', message: { id: 'parent', content: [tool] } });
      await adapter.output({ type: 'system', subtype: 'task_started', task_id: 'task', tool_use_id: 'child', description: 'Review' });
      const report = 'Review finished.';
      const last = await adapter.output({
        type: 'assistant', parent_tool_use_id: 'child',
        message: { id: 'last', content: [{ type: 'text', text: report }] },
      });
      const shown = last.message.content[0].text;
      assert.equal(shown, '检查完成 1');
      const head = '<tools-used-before-summary>Read</tools-used-before-summary>\n' +
        '[Subagent hand-back] Review complete. The report follows:\n';
      const tail = "\nagentId: sample (use SendMessage with to: 'sample' to continue)\n<usage>tokens: 20</usage>";
      const other = { type: 'tool_result', tool_use_id: 'other', content: 'Unrelated tool' };
      const result = await adapter.output({
        type: 'user',
        message: { content: [
          { type: 'tool_result', tool_use_id: 'child', content: head + '  ' + report + tail },
          structuredClone(other),
        ] },
        tool_use_result: { content: [{ type: 'text', text: report }], result: report + tail },
      });
      assert.equal(result.message.content[0].content, head + '  ' + shown + tail);
      assert.deepEqual(result.message.content[1], other);
      assert.deepEqual(result.tool_use_result, { content: [{ type: 'text', text: shown }], result: shown + tail });
      const notify = (task_id, summary) => adapter.output({ type: 'system', subtype: 'task_notification', task_id, summary });
      assert.equal((await notify('task', report)).summary, shown);
      assert.equal((await notify('task', 'Review')).summary, 'Review');
      assert.equal((await notify('shell', 'Shell finished.')).summary, 'Shell finished.');
      assert.deepEqual(calls, [{ text: report, direction: 'out', meta: { sessionId: undefined } }]);
    });
  }

  it('translates visible notices and preserves synthetic status texts, hidden info and errors', async () => {
    const { translate, calls } = makeRecorder((s) => '译文 ' + s);
    const adapter = createClaude({ translate });
    for (const subtype of ['informational', 'model_refusal_fallback']) {
      const msg = { type: 'system', subtype, level: 'warning', content: subtype };
      assert.equal((await adapter.output(msg)).content, '译文 ' + subtype);
    }
    const info = { type: 'system', subtype: 'informational', level: 'info', content: 'Hidden' };
    assert.deepEqual(await adapter.output(structuredClone(info)), info);
    for (const text of ['API Error: 401', 'Goal set: Test', 'Goal active: Test', 'Goal cleared', 'No goal set', 'Stop says: Done']) {
      const msg = { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] } };
      assert.deepEqual(await adapter.output(structuredClone(msg)), msg);
      assert.equal((await adapter.output({ type: 'result', subtype: 'success', result: text })).result, text);
    }
    for (const flags of [{ is_error: true }, { subtype: 'error_during_execution' }, { terminal_reason: 'api_error' }]) {
      assert.equal((await adapter.output({ type: 'result', ...flags, result: 'Failure' })).result, 'Failure');
    }
    assert.deepEqual(calls.map((c) => c.text), ['informational', 'model_refusal_fallback']);
  });

  it('translates only consecutive public progress thinking on supported Claude versions', async () => {
    for (const [model, visible] of [['claude-opus-5-1', true], ['claude-sonnet-6', true], ['claude-opus-5', false], ['claude-sonnet-4-6', false]]) {
      const { translate, calls } = makeRecorder(() => '检查中');
      const adapter = createClaude({ translate });
      const thinking = (value) => ({ type: 'thinking', thinking: value, signature: 'sig' });
      const tool = { type: 'tool_use', id: 'call', name: 'Read' };
      const send = (id, content) =>
        adapter.output({ type: 'assistant', session_id: 'main', message: { id, model, content } });
      await send('previous', [thinking('Private')]);
      const msg = await send('current', [thinking('Hidden'), thinking('Checking'), tool, thinking('Separate')]);
      assert.deepEqual(msg.message.content, [thinking('Hidden'), thinking(visible ? '检查中' : 'Checking'), tool, thinking('Separate')]);
      assert.deepEqual(calls, visible ? [{ text: 'Checking', direction: 'out', meta: { sessionId: 'main' } }] : []);
    }
  });

  it('drops all deltas for a hidden block only in its own session until stop', async () => {
    const adapter = createClaude({ translate: async (s) => s });
    const event = (session_id, type, data = {}) => ({ type: 'stream_event', session_id, event: { type, index: 2, ...data } });
    const delta = (session) => event(session, 'content_block_delta', { delta: { type: 'citations_delta', citation: {} } });
    assert.equal(await adapter.output(event('one', 'content_block_start', { content_block: { type: 'text' } })), null);
    assert.deepEqual(await adapter.output(delta('two')), delta('two'));
    assert.equal(await adapter.output(delta('one')), null);
    assert.equal(await adapter.output(event('one', 'content_block_stop')), null);
    assert.deepEqual(await adapter.output(delta('one')), delta('one'));
  });
});

describe('Claude frames without identifiers', () => {
  it('leaves a single thinking block untouched when the assistant message has no ID', async () => {
    const { translate, calls } = makeRecorder(() => 'unexpected');
    const adapter = createClaude({ translate });
    const msg = {
      type: 'assistant',
      message: { model: 'claude-opus-5-1', content: [{ type: 'thinking', thinking: 'Private' }] },
    };
    assert.deepEqual(await adapter.output(structuredClone(msg)), msg);
    assert.equal(calls.length, 0);
  });

  it('withdraws a queued prompt even when it arrived without a UUID', async () => {
    const { translate, calls } = makeRecorder(() => 'Inspect');
    const adapter = createClaude({ translate });
    const msg = { type: 'user', message: { role: 'user', content: '检查' } };
    assert.equal(adapter.urgentInput(msg), false);
    assert.equal(adapter.urgentInput({ type: 'control_request', request: { subtype: 'interrupt' } }), true);
    const local = await adapter.input(msg);
    assert.equal(local.message.terminal_reason, 'aborted_streaming');
    assert.equal(calls.length, 0);
  });
});

describe('Claude display tools', () => {
  const use = (id, name, input, parent_tool_use_id) => ({
    type: 'assistant', session_id: 'main', parent_tool_use_id,
    message: { content: [{ type: 'tool_use', id, name, input }] },
  });
  const result = (tool_use_id, content, tool_use_result) => ({
    type: 'user', session_id: 'main', tool_use_result,
    message: { content: [{ type: 'tool_result', tool_use_id, content }] },
  });
  const send = 'mcp__t3-code__send_to_user';
  const data = (sentMessage) => ({ sentMessage, message: "Shown to the user. Don't repeat it." });

  for (const blocks of [false, true]) {
    it('translates all send_to_user copies once with ' + (blocks ? 'blocks in a child' : 'string content'), async () => {
      const { translate, calls } = makeRecorder(() => '已检查');
      const { output } = createClaude({ translate });
      const call = use('send', send, { message: '**Checked**' }, blocks ? 'child' : undefined);
      assert.deepEqual(await output(structuredClone(call)), call);
      const frame = (value) => {
        const content = JSON.stringify(data(value));
        return result('send', blocks ? [{ type: 'text', text: content }] : content,
          { content, structuredContent: data(value), _meta: { sentMessage: 'ignored' } });
      };
      const error = frame('Error');
      error.message.content[0].is_error = true;
      assert.deepEqual(await output(structuredClone(error)), error);
      await output(use('other', 'Bash', {}));
      const other = result('other', JSON.stringify(data('Other')), data('Other'));
      assert.deepEqual(await output(structuredClone(other)), other);
      assert.deepEqual(await output(frame('**Checked**')), frame('已检查'));
      assert.deepEqual(calls, [{ text: '**Checked**', direction: 'out', meta: { sessionId: blocks ? 'main/child' : 'main' } }]);
    });
  }

  it('keeps the brief answer identical in SendUserMessage and its result, only at top level', async () => {
    const { translate, calls } = makeRecorder((_, dir, n) => '答' + n);
    const { output } = createClaude({ translate });
    const child = use('sub', 'SendUserMessage', { message: 'Private' }, 'child');
    assert.deepEqual(await output(structuredClone(child)), child);
    const call = (message) => use('brief', 'SendUserMessage', { message, other: 'Answer' });
    assert.deepEqual(await output(call('Answer')), call('答1'));
    assert.deepEqual(await output(result('brief', 'Sent', { message: 'Answer' })),
      result('brief', 'Sent', { message: '答1' }));
    assert.equal(calls.length, 1);
  });

  it('shares task subjects across creation, child updates, TaskList and TodoWrite', async () => {
    const { translate, calls } = makeRecorder((_, dir, n) => '任务' + n);
    const { output } = createClaude({ translate, sessionHint: 'main' });
    const task = (subject) => ({ id: 'demo', subject, status: 'pending' });
    const input = (subject) => use('create', 'TaskCreate', { subject, description: 'Keep this' });
    assert.deepEqual(await output(input('Check')), input('任务1'));
    const created = (subject) => result('create', [{ type: 'text', text: 'Task #demo created successfully: ' + subject }],
      { task: task(subject), success: true });
    assert.deepEqual(await output(created('Check')), created('任务1'));
    const update = (subject) => use('edit', 'TaskUpdate', { taskId: 'demo', subject, status: 'pending' }, 'child');
    assert.deepEqual(await output(update('Fix')), update('任务2'));
    const edited = result('edit', 'Updated task #demo subject', { success: true, taskId: 'demo' });
    assert.deepEqual(await output(structuredClone(edited)), edited);
    await output(use('list', 'TaskList', {}));
    const list = (subject) => result('list', 'Updated task #demo', { tasks: [task(subject)] });
    assert.deepEqual(await output(list('Fix')), list('任务2'));
    const todos = (content) => use('todo', 'TodoWrite', { todos: [{ content, activeForm: 'Fixing', status: 'pending' }] });
    assert.deepEqual(await output(todos('Fix')), todos('任务2'));
    assert.deepEqual(calls.map((c) => [c.text, c.meta.sessionId]), [['Check', 'main'], ['Fix', 'main']]);
  });

  it('translates only the subject of an exact text-only child TaskCreate result', async () => {
    const { translate, calls } = makeRecorder(() => '验证');
    const { output } = createClaude({ translate });
    await output(use('create', 'TaskCreate', {}, 'child'));
    const line = 'Task #abc-1 created successfully: ';
    const other = result('create', 'Note: ' + line + 'Check');
    assert.deepEqual(await output(structuredClone(other)), other);
    assert.deepEqual(await output(result('create', line + 'Check')), result('create', line + '验证'));
    assert.deepEqual(calls.map((c) => c.text), ['Check']);
  });

  it('still translates the report of a subagent that did not complete', async () => {
    const { translate } = makeRecorder(() => '部分报告');
    const { output } = createClaude({ translate });
    await output(use('agent', 'Agent', { prompt: 'Look' }));
    const frame = (text) => result('agent', [{ type: 'text', text }], { status: 'failed', content: [{ type: 'text', text }] });
    assert.deepEqual(await output(frame('Partial report')), frame('部分报告'));
  });

  it('translates only the fast-mode rejection notification', async () => {
    const { translate, calls } = makeRecorder(() => '已拒绝');
    const { output } = createClaude({ translate });
    const msg = { type: 'system', subtype: 'notification', key: 'fast-mode-overage-rejected', text: 'Rejected' };
    assert.deepEqual(await output({ ...msg }), { ...msg, text: '已拒绝' });
    assert.equal((await output({ ...msg, key: 'other' })).text, 'Rejected');
    assert.equal(calls.length, 1);
  });
});

it('Claude batches duplicate subjects from a TaskList snapshot once in the main session', async () => {
  const { translate } = makeRecorder(() => assert.fail());
  const batches = [];
  translate.fields = async (slots, dir, { sessionId }) => {
    batches.push([slots, dir, sessionId]);
    return slots.map((_, i) => '任务' + i);
  };
  const { output } = createClaude({ translate, sessionHint: 'main' });
  await output({ type: 'assistant', session_id: 'sub', parent_tool_use_id: 'child',
    message: { content: [{ type: 'tool_use', name: 'TaskList', id: 'list', input: {} }] } });
  const msg = (subjects) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'list' }] },
    tool_use_result: { tasks: subjects.map((subject, i) => ({ id: String(i), subject })) } });
  assert.deepEqual(await output(msg(['Build', 'Test', 'Build'])), msg(['任务0', '任务1', '任务0']));
  assert.deepEqual(batches, [[[{ text: 'Build' }, { text: 'Test' }], 'out', 'main']]);
});
