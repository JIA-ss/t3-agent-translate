#!/usr/bin/env node
// Deliberately tiny protocol peer. Never touches a real account.
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
if (process.env.T3_TRANSLATE_API_KEY || process.env.T3_TRANSLATE_CONFIG) process.exit(77);
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const text = msg.params.prompt[0].text;
    if (!text.includes('Only inspect the tests.')) process.exit(71);
    for (const part of ['Te', 'sts ', 'passed.'])
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } },
        },
      });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  } else if (msg.type === 'user') {
    if (msg.message.content !== 'Only inspect the tests.') process.exit(71);
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Tests pass' } },
    });
    send({
      type: 'assistant',
      message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'Tests passed.' }] },
    });
    send({ type: 'result', subtype: 'success', result: 'Tests passed.' });
  } else if (msg.method === 'turn/start') {
    if (msg.params.input[0].text !== 'Only inspect the tests.') process.exit(71);
    send({ id: msg.id, result: { turn: { id: 'v', status: 'inProgress' } } });
    const p = { threadId: msg.params.threadId, turnId: 'v' };
    for (const part of ['Tes', 'ts passed.'])
      send({ method: 'item/agentMessage/delta', params: { ...p, itemId: 'i', delta: part } });
    send({
      method: 'item/completed',
      params: { ...p, item: { type: 'agentMessage', id: 'i', text: 'Tests passed.' } },
    });
    send({ method: 'turn/completed', params: { ...p, turn: { id: 'v', status: 'completed' } } });
  } else if (msg.method === 'thread/resume') {
    send({
      id: msg.id,
      result: {
        thread: {
          id: msg.params.threadId,
          turns: [{ items: [{ type: 'agentMessage', id: 'i', text: 'Tests passed.' }] }],
        },
      },
    });
  } else send(msg);
}
