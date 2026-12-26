// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createClaude } from '../src/claude.mjs';

function makeRecorder(impl) {
  const calls = [];
  const translate = async (text, direction, meta) => {
    calls.push({ text, direction, meta });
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
    const { translate, calls } = makeRecorder((text, dir) => {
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

  it('rejects user messages containing image, document, or unknown attachment blocks', async () => {
    const { translate, calls } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const imageMsg = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '看这张图' },
          { type: 'image', source: { type: 'base64', data: 'BBB' } },
        ],
      },
    };
    const docMsg = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'document', source: { type: 'base64', data: 'CCC' } }],
      },
    };
    const envelopeAttachMsg = {
      type: 'user',
      attachments: [{ name: 'notes.pdf' }],
      message: { role: 'user', content: '请总结' },
    };

    await assert.rejects(() => adapter.input(imageMsg), /unsupported block type: image/);
    await assert.rejects(() => adapter.input(docMsg), /unsupported block type: document/);
    await assert.rejects(() => adapter.input(envelopeAttachMsg), /attachments/);
    assert.equal(calls.length, 0);
  });

  it('rejects unsupported user content shapes, citations, and non-string text blocks', async () => {
    const { translate, calls } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    await assert.rejects(
      () => adapter.input({ type: 'user', message: { role: 'user', content: 42 } }),
      /unsupported content shape/
    );
    await assert.rejects(
      () =>
        adapter.input({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: 123 }] },
        }),
      /non-string text block/
    );
    await assert.rejects(
      () =>
        adapter.input({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: '你好', citations: [{ type: 'char_location' }] }],
          },
        }),
      /citations/
    );
    assert.equal(calls.length, 0);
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
      {
        type: 'user',
        message: { role: 'user', content: '<system-reminder>synthetic reminder</system-reminder>' },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<command-name>/status</command-name>\n<command-args></command-args>',
        },
      },
    ];

    for (const msg of messages) {
      const snapshot = structuredClone(msg);
      const out = await adapter.input(msg);
      assert.deepEqual(out, snapshot);
    }
    assert.equal(calls.length, 0);
  });

  it('rejects mixed ordinary text and system wrapper tags on input', async () => {
    const { translate, calls } = makeRecorder((text) => `EN:${text}`);
    const adapter = createClaude({ translate, failureText: '[ERR]' });

    const mixed = {
      type: 'user',
      message: {
        role: 'user',
        content: '你好 <system-reminder>internal note</system-reminder>',
      },
    };
    const unclosed = {
      type: 'user',
      message: { role: 'user', content: '<system-reminder>oops' },
    };

    await assert.rejects(() => adapter.input(mixed), /system or command markup/);
    await assert.rejects(() => adapter.input(unclosed), /system or command markup/);
    assert.equal(calls.length, 0);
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
    assert.equal(outputs[5], null);
    assert.equal(outputs[6], null);
    assert.equal(outputs[7], null);
    assert.equal(outputs[8], null);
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

  it('replaces failed assistant or result translations with failureText and retries on next occurrence', async () => {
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
    assert.equal(out1.message.content[1].text, '[翻译失败]');
    assert.equal(out1.message.content[2].name, 'Bash');

    // Failed translation is not cached, so result retries and succeeds.
    const out2 = await adapter.output({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Summary line',
    });
    assert.equal(out2.result, 'ZH:Summary line');
    assert.equal(calls.length, 2);
  });

  it('replaces result with failureText when result translation throws or returns non-string', async () => {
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
    assert.equal(out.result, '[FAIL]');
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

  it('passes sessionId: undefined for subagent messages without invalidating main session', async () => {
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
      { text: 'Subagent note.', direction: 'out', meta: { sessionId: undefined } },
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
