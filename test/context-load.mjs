// Long-run regression. No network, account, home directory or model required.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { makeTranslator } from '../src/translate.mjs';
import { translatorSettings } from '../src/config.mjs';

const stateDir = await mkdtemp(join(tmpdir(), 't3-context-stress-'));
const maxChars = 12000;
const settings = translatorSettings(
  { baseUrl: 'http://localhost:1/v1', model: 'stub', context: { maxChars, stateDir } },
  ''
);
const prior = new Map();
let processed = 0,
  compactions = 0,
  reopens = 0,
  peak = 0;
function open() {
  return makeTranslator({ ...settings, provider: 'codex' }, async (_, opts) => {
    const { messages } = JSON.parse(opts.body);
    const latest = messages.at(-1).content;
    const body = latest.slice(latest.indexOf('\n') + 1);
    const other = body.includes('Cedar') ? 'Pear' : 'Cedar';
    const here = other === 'Pear' ? 'Cedar' : 'Pear';
    const history = messages.slice(1, -1);
    const raw = JSON.stringify(messages);
    assert.ok(!raw.includes(other) && !raw.includes('sensitiveFn') && !raw.includes('TRANSLATED'));
    const length = history.reduce((total, x) => total + x.content.length + 8, 0);
    peak = Math.max(peak, length);
    assert.ok(length < maxChars);
    const prev = prior.get(here);
    if (prev && history.length < prev.length) {
      compactions++;
      assert.ok(history.some((m) => m.content.includes('术语指的是')));
      assert.deepEqual(history.at(-1), prev.at(-1));
    } else if (prev) assert.deepEqual(history, prev);
    const inbound = latest.startsWith('Translate into English');
    prior.set(here, [...history, { role: inbound ? 'user' : 'assistant', content: body }]);
    processed++;
    const markers = body.match(/⟦[^⟧]*⟧/g) ?? [];
    const content = [inbound ? 'TRANSLATED safe prompt' : 'TRANSLATED 译文', ...markers].join(' ');
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}
let translate = open();
async function turn(sessionId, i) {
  const meta = { sessionId };
  const q = i === 0 ? '术语指的是数据库' : '检查任务，保留回滚记录，禁止修改配置。';
  await translate(sessionId + ' ' + q + ' `sensitiveFn` ' + i, 'in', meta);
  const result = await translate(
    sessionId +
      ' The local tests passed. Nothing was deployed and all the archived files survived the restart. ' +
      i,
    'out',
    { ...meta, eventId: 'msg-' + i }
  );
  assert.ok(result.includes('译文'));
}
try {
  for (let i = 0; i < 1000; i++) {
    if (i > 0 && i % 100 === 0) {
      translate.close();
      translate = open();
      reopens++;
    }
    await Promise.all([turn('Cedar', i), i % 25 === 0 ? turn('Pear', i) : null]);
  }
  assert.equal(processed, 2080);
  assert.ok(compactions > 10);
  console.log(
    JSON.stringify({ mainTurns: 1000, otherTurns: 40, processed, compactions, reopens, peak, maxChars })
  );
} finally {
  translate.close();
  await rm(stateDir, { recursive: true, force: true });
}
