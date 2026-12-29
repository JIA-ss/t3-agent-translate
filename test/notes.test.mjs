import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { translatorSettings } from '../src/config.mjs';
import { createHistory, digest, prefix } from '../src/history.mjs';
import { createAdapter } from '../src/launch.mjs';
import { projectRoot, readNotes, updateNotes } from '../src/notes.mjs';
import { conversational, finalRequest, inputConversation, noteRequest, toAgent } from '../src/rules.mjs';
import { makeTranslator } from '../src/translate.mjs';
import { usageReport } from '../src/usage.mjs';
import { outbound } from './requests.mjs';

const base = { baseUrl: 'http://localhost:1', model: 'fake', context: true };
const chat = { sessionId: 'first' };
const save = (path, text) => writeFile(path, text, { mode: 0o600 });
const withNotes = inputConversation('English').replace('whole conversation to', 'whole conversation and your notes to') +
  '\n\nYou keep the notes below yourself, from earlier conversations with this user. They explain names and words the user uses. The plugin that runs you asks you now and then to update them.';
const system = (call) => call.messages[0].content;
const learning = (call) => call.messages.at(-1).content.startsWith('This request comes from');
const settings = (opts) => ({ ...translatorSettings({ ...base, ...opts }, 'synthetic'), provider: 'codex' });

async function directory(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'notes-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(opts, handler, provider) {
  const config = settings(opts);
  const calls = [], raw = [];
  const fetch = async (_, { body, signal }) => {
    raw.push(body);
    const call = JSON.parse(body);
    calls.push(call);
    const response = await handler?.(call, signal);
    if (response instanceof Response) return response;
    const content = response ?? (learning(call) ? 'NONE' : call.max_tokens ? 'Earlier summary.' : 'Check');
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }], usage: { prompt_tokens: 42 } });
  };
  const api = provider ? createAdapter(provider, config, fetch) : makeTranslator(config, fetch);
  return { api, calls, raw, checks: () => calls.filter(learning) };
}

async function inputs(api, n) {
  for (let i = 0; i < n; i++) await api('检查', 'in', chat);
}

test('absolute, opt-in, context only, with identical input and reply bytes when empty', async (t) => {
  const notesDir = await directory(t);
  for (const path of ['relative', 1, null]) assert.throws(() => settings({ notesDir: path }), /absolute notesDir/);
  const run = async (options) => {
    const f = fixture(options);
    await inputs(f.api, 1);
    await f.api('Ready', 'out', chat);
    f.api.close();
    return f.raw;
  };
  const plain = await run({});
  assert.deepEqual(plain, [
    JSON.stringify({ model: 'fake', stream: false, messages: [
      { role: 'system', content: inputConversation('English') }, { role: 'user', content: toAgent('检查') },
    ] }),
    JSON.stringify({ model: 'fake', stream: false, messages: [
      { role: 'system', content: conversational }, ...outbound('检查', 'Check'),
      { role: 'user', content: finalRequest('Simplified Chinese', 'Ready') },
    ] }),
  ]);
  assert.deepEqual(await run({ notesDir }), plain);
  await save(join(notesDir, 'user.md'), '# private\nname = server\n');
  const enabled = await run({ notesDir });
  assert.equal(system(JSON.parse(enabled[0])), withNotes + '\n\nYour notes on this user:\nname = server');
  assert.equal(enabled[1], plain[1]);
  assert.deepEqual(await run({ notesDir, context: false }), await run({ context: false }));
  const state = { notes: { user: 'x'.repeat(1000), project: 'y'.repeat(20), folder: 'test' }, pairs: [
    { role: 'user', source: '检查', target: 'Check' },
  ] };
  assert.equal(prefix(state, { inbound: true, maxChars: 1024 }).length, 1);
  assert.equal(prefix(state, { maxChars: 1024 }).length, 3);
});

test('nearest repository, relative worktree gitfile, submodule, plain folder, home and root', async (t) => {
  const dir = await directory(t);
  const main = join(dir, 'main'), work = join(dir, 'work'), sub = join(main, 'sub');
  const target = join(main, '.git', 'worktrees', 'branch');
  for (const path of [target, join(work, 'src'), join(sub, 'lib')]) await mkdir(path, { recursive: true });
  await save(join(work, '.git'), 'gitdir: ' + relative(work, target) + '\n');
  await save(join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
  await symlink(work, join(dir, 'link'));
  assert.equal(await projectRoot(join(dir, 'link', 'src')), main);
  assert.equal(await projectRoot(join(sub, 'lib')), sub);
  assert.equal(await projectRoot(main), main);
  assert.equal(await projectRoot(dir), dir);
  assert.equal(await projectRoot(homedir()), undefined);
  assert.equal(await projectRoot('/'), undefined);
  const noProject = noteRequest({ user: '', project: 'hidden' });
  assert.doesNotMatch(noProject, /hidden|[+-] project:/);
  assert.match(noProject, /Glossary for every project, under user, 0 of 1000 characters:\n\(empty\)/);
});

test('whole UTF-16 lines, private files, exact removals before additions and five usable edits', async (t) => {
  const dir = await directory(t), root = join(dir, 'sample');
  const notesDir = join(dir, 'notes'), user = join(notesDir, 'user.md');
  await mkdir(root);
  await readNotes(notesDir, root);
  const long = '😀'.repeat(498);
  await save(user, '# hidden\n' + long + '\nold\nexcess\nx\n');
  assert.equal((await readNotes(notesDir, root)).text.user, long + '\nold');
  await updateNotes(notesDir, root, '+ user: a\n- user: OLD');
  assert.equal(await readFile(user, 'utf8'), '# hidden\n' + long + '\nold\nexcess\nx\n');
  await save(user, '# keep\n' + long + '\nold\n');
  await updateNotes(notesDir, root, [
    'explanation', ' + user: invalid', '+ user: # hidden', '- user: # keep', '+ user: ', '+ user: a\tb',
    '+ project: invalid\u0085', '+ user: ' + 'x'.repeat(201), '+ Project: wrong', '+ user:no',
    '+ user: new', '- user: old', '+ project: Box = app', '+ project:  box = APP ', '+ project: ok',
    '+ project: sixth',
  ].join('\n'));
  const project = join(notesDir, 'projects', 'sample-' + digest(root).slice(0, 8) + '.md');
  assert.equal(await readFile(user, 'utf8'), '# keep\n' + long + '\nnew\n');
  assert.equal(await readFile(project, 'utf8'), '# ' + root + '\nBox = app\nok\n');
  for (const path of [user, project, notesDir, join(notesDir, 'projects')]) {
    const info = await stat(path);
    assert.equal(info.mode & 0o777, info.isDirectory() ? 0o700 : 0o600);
  }
  await updateNotes(notesDir, root, '+ project: ' + 'a'.repeat(121) + '\n+ project: ' + 'b'.repeat(120));
  assert.equal((await readNotes(notesDir, root)).text.project, 'Box = app\nok\n' + 'b'.repeat(120));
  const inode = (await stat(project)).ino;
  for (const answer of ['NONE', '- project: box = app', '+ project: OK', '+ project: \u0001', '+ project: #bad'])
    await updateNotes(notesDir, root, answer);
  assert.equal((await stat(project)).ino, inode);
  await updateNotes(notesDir, undefined, '+ project: ignored');
  assert.equal((await readdir(join(notesDir, 'projects'))).length, 1);
});

test('an unsafe directory and symlinks fail closed for notes alone with fixed diagnostics', async (t) => {
  const dir = await directory(t), user = join(dir, 'user.md'), other = join(dir, 'other');
  await save(other, 'secret');
  await symlink(other, user);
  const warnings = [];
  t.mock.method(process.stderr, 'write', (text) => warnings.push(text));
  const f = fixture({ notesDir: dir });
  await inputs(f.api, 1);
  assert.equal(system(f.calls[0]), inputConversation('English'));
  await updateNotes(dir, undefined, '+ user: unsafe');
  assert.equal(await readFile(other, 'utf8'), 'secret');
  await rm(user);
  // An editor may replace the file with its own permissions.
  await save(user, 'edited');
  await chmod(user, 0o644);
  assert.equal((await readNotes(dir)).text.user, 'edited');
  await rm(join(dir, 'projects'), { recursive: true });
  await symlink(dir, join(dir, 'projects'));
  assert.equal(await readNotes(dir, dir), undefined);
  await chmod(dir, 0o755);
  assert.equal(await readNotes(dir), undefined);
  assert.deepEqual(warnings, Array(4).fill('t3-agent-translate: notes storage unavailable.\n'));
  f.api.close();
});

test('a pre-notes chat picks up its first nonempty notes, keeps them across restart and drops them when disabled', async (t) => {
  const notesDir = await directory(t), context = { stateDir: await directory(t) };
  const legacy = createHistory(settings({ context }));
  await legacy.use(chat.sessionId, (tx) => {
    tx.state.pairs.push({ source: '旧', target: 'Old', hash: 'old', role: 'user' });
    tx.dirty = true;
  });
  legacy.close();
  const opts = { context, notesDir };
  const a = fixture(opts);
  await inputs(a.api, 1);
  assert.equal(system(a.calls[0]), inputConversation('English'));
  assert.equal(a.calls[0].messages[2].content, 'Old');
  await save(join(notesDir, 'user.md'), 'initial');
  await inputs(a.api, 1);
  await save(join(notesDir, 'user.md'), 'edited');
  await inputs(a.api, 1);
  a.api.close();
  const b = fixture(opts);
  await inputs(b.api, 1);
  const expected = withNotes + '\n\nYour notes on this user:\ninitial';
  for (const call of [a.calls[1], a.calls[2], b.calls[0]]) assert.equal(system(call), expected);
  await b.api('检查', 'in', { sessionId: 'other' });
  assert.match(system(b.calls[1]), /edited$/);
  b.api.close();
  const c = fixture({ context });
  await inputs(c.api, 1);
  assert.equal(system(c.calls[0]), inputConversation('English'));
  c.api.close();
});

for (const mode of ['local', 'native', 'generated']) {
  test('refresh on ' + mode + ' compaction only when the prefix changes', async (t) => {
    const notesDir = await directory(t);
    const f = fixture({ notesDir, context: { compaction: mode === 'local' ? 'local' : 'follow', maxChars: 1024 } });
    await save(join(notesDir, 'user.md'), 'before');
    await inputs(f.api, 1);
    await save(join(notesDir, 'user.md'), 'after');
    await f.api.compact?.(chat.sessionId, { summary: 'Too early.' });
    await f.api('查'.repeat(1030), 'in', chat);
    assert.match(system(f.calls.at(-1)), /before$/);
    if (mode === 'native') await f.api.compact(chat.sessionId, { summary: 'A new summary.' });
    await inputs(f.api, 1);
    assert.match(system(f.calls.at(-1)), /after$/);
    assert.equal(f.calls.filter((c) => c.max_tokens).length, mode === 'generated' ? 1 : 0);
    f.api.close();
  });
}

function prompt(provider, id, session = 'first', texts = ['检查']) {
  const parts = texts.map((text) => ({ type: 'text', text }));
  return provider === 'codex'
    ? { id, method: 'turn/start', params: { threadId: session, input: parts } }
    : { id, method: 'session/prompt', params: { sessionId: session, prompt: parts } };
}
function ack(provider, id) {
  return { id, result: provider === 'codex' ? { turn: { id: 'ok' } } : { stopReason: 'end_turn' } };
}

for (const provider of ['codex', 'antigravity']) {
  test(provider + ' binds each cwd to its own chat, including out-of-order responses, resume and fork', async (t) => {
    const dir = await directory(t), notesDir = join(dir, 'notes');
    const first = join(dir, 'first'), second = join(dir, 'second');
    for (const path of [first, second]) {
      await mkdir(path);
      await updateNotes(notesDir, path, '+ user: global\n+ project: ' + basename(path));
    }
    const { api, calls } = fixture({ notesDir }, null, provider);
    const codex = provider === 'codex';
    const open = (id, method, params) => api.rewriteInput({ id, method: (codex ? 'thread/' : 'session/') + method, params });
    const reply = (id, name, cwd) => api.rewriteOutput({ id, result: codex ? { thread: { id: name, cwd } } : { sessionId: name, cwd } });
    await open('a', codex ? 'start' : 'new', { cwd: first });
    await open('b', codex ? 'start' : 'new', {});
    await reply('b', 'two', second);
    await reply('a', 'one');
    const ref = codex ? { threadId: 'three' } : { sessionId: 'three' };
    await open('c', codex ? 'resume' : 'load', { ...ref, cwd: second });
    await api.rewriteOutput({ id: 'c', result: {} });
    await open('d', 'fork', { ...ref, cwd: first });
    await reply('d', 'four');
    for (const [id, folder] of [['one', 'first'], ['two', 'second'], ['four', 'first'], ['three', 'second']]) {
      await api.rewriteInput(prompt(provider, id, id));
      await api.rewriteOutput(ack(provider, id));
      assert.equal(system(calls.at(-1)), withNotes +
        '\n\nYour notes on this user:\nglobal\n\nYour notes on this project, ' + folder + ':\n' + folder);
    }
    api.close();
  });

  test(provider + ' counts accepted prompts once, excludes rejection and replay, and reuses the entire input prefix', async (t) => {
    const notesDir = await directory(t), stateDir = await directory(t);
    const opts = { notesDir, context: { stateDir }, usageDir: stateDir,
      ...(provider === 'codex' ? { baseUrl: 'https://api.deepseek.com' } : {}) };
    await save(join(notesDir, 'user.md'), 'initial');
    let f = fixture(opts, null, provider);
    const turn = async (id) => {
      await f.api.rewriteInput(prompt(provider, id));
      await f.api.rewriteOutput(ack(provider, id));
    };
    for (let i = 0; i < 5; i++) await turn(i);
    f.api.close();
    f = fixture(opts, null, provider);
    await f.api.rewriteInput(prompt(provider, 'rejected'));
    await f.api.rewriteOutput({ id: 'rejected', error: { code: -1 } });
    await f.api.rewriteInput(prompt(provider, 'cancelled'));
    await f.api.rewriteOutput({ id: 'cancelled', result: { turn: { id: 'bad', status: 'interrupted' }, stopReason: 'cancelled' } });
    await f.api.rewriteInput(prompt(provider, 'parts', 'first', ['甲', '乙']));
    await f.api.rewriteOutput(ack(provider, 'parts'));
    await f.api.rewriteOutput(ack(provider, 'parts'));
    await save(join(notesDir, 'user.md'), 'fresh');
    for (let i = 6; i < 9; i++) await turn(i);
    await f.api.rewriteInput(prompt(provider, 'ten'));
    assert.equal(f.checks().length, 0);
    const last = f.calls.at(-1);
    await f.api.rewriteOutput(ack(provider, 'ten'));
    await t.waitFor(() => assert.equal(f.checks().length, 1));
    const check = f.checks()[0];
    const final = check.messages.at(-1);
    assert.deepEqual(check, { ...last, messages: [...last.messages, { role: 'assistant', content: 'Check' }, final] });
    assert.match(system(check), /initial$/);
    assert.equal(final.role, 'user');
    assert.equal(final.content, noteRequest({ user: 'fresh', project: '' }, basename(await projectRoot(process.cwd()))));
    assert.match(final.content, /Glossary for every project, under user, 5 of 1000 characters:\nfresh/);
    assert.equal(check.thinking?.type, provider === 'codex' ? 'enabled' : undefined);
    for (let i = 0; i < 9; i++) await turn(i);
    assert.equal(f.checks().length, 1);
    await turn('twenty');
    await t.waitFor(() => assert.equal(f.checks().length, 2));
    f.api.close();
    const report = usageReport(stateDir);
    const row = report.rows.find((r) => r.kind === 'notes');
    assert.equal(row.requests, 2);
    assert.equal(row.tokens.prompt, 84);
    assert.equal(row.failures, 0);
    assert.ok(report.rows.some((r) => r.kind === 'input'));
    assert.equal(await readFile(join(notesDir, 'user.md'), 'utf8'), 'fresh');
  });
}

test('Claude uses process cwd before init, preserves its snapshot and counts prompt groups on acceptance', async (t) => {
  const notesDir = await directory(t), root = await projectRoot(process.cwd());
  await updateNotes(notesDir, root, '+ project: initial');
  const f = fixture({ notesDir }, null, 'claude');
  const send = (uuid) => f.api.rewriteInput({ type: 'user', uuid, message: { role: 'user',
    content: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] } });
  await send('initial');
  await f.api.rewriteOutput({ type: 'system', subtype: 'init', session_id: 'one' });
  await updateNotes(notesDir, root, '- project: initial\n+ project: changed');
  for (let i = 1; i < 10; i++) await send('p' + i);
  assert.ok(f.calls.length >= 10);
  assert.ok(f.calls.every((c) => system(c).endsWith('project, ' + basename(root) + ':\ninitial')));
  assert.equal(f.checks().length, 0);
  await f.api.rewriteOutput({ type: 'result', subtype: 'success', session_id: 'one' });
  await t.waitFor(() => assert.equal(f.checks().length, 1));
  assert.match(f.checks()[0].messages.at(-1).content, /changed/);
  f.api.close();
});

test('a hung check never holds the chat, is not repeated by another wrapper and aborts on close', { timeout: 3000 }, async (t) => {
  const notesDir = await directory(t), stateDir = await directory(t);
  const opts = { notesDir, context: { stateDir } };
  const started = Promise.withResolvers();
  const a = fixture(opts, (call, signal) => {
    if (!learning(call)) return;
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const b = fixture(opts);
  await inputs(a.api, 10);
  const signal = await started.promise;
  assert.equal(await a.api('检查', 'in', chat), 'Check');
  assert.equal(await a.api('Ready', 'out', chat), 'Check');
  await inputs(b.api, 2);
  assert.equal(a.checks().length, 1);
  assert.equal(b.checks().length, 0);
  a.api.close();
  assert.ok(signal.aborted);
  await inputs(b.api, 7);
  await t.waitFor(() => assert.equal(b.checks().length, 1));
  b.api.close();
});

test('replays do not count, a failed check waits for ten more inputs, and outage suppression is independent', async (t) => {
  const notesDir = await directory(t), usageDir = await directory(t);
  let failed = false, outage = false;
  const f = fixture({ notesDir, usageDir }, (call) => {
    if (learning(call) && !failed) {
      failed = true;
      return new Response(null, { status: 503 });
    }
    if (outage && !learning(call)) return new Response(null, { status: 401 });
  });
  await inputs(f.api, 9);
  await f.api('检查', 'in', { ...chat, replay: true });
  await f.api('未见过', 'in', { ...chat, replay: true });
  assert.equal(f.checks().length, 0);
  await inputs(f.api, 1);
  await t.waitFor(() => assert.equal(usageReport(usageDir).rows.find((r) => r.kind === 'notes')?.failures, 1));
  assert.equal(f.checks().length, 1);
  outage = true;
  await assert.rejects(f.api('查', 'in', chat), /unavailable/);
  await f.api('Please check this', 'in', chat);
  outage = false;
  await f.api('Ready', 'out', chat);
  assert.equal(f.checks().length, 1);
  await inputs(f.api, 8);
  assert.equal(f.checks().length, 1);
  await inputs(f.api, 1);
  await t.waitFor(() => assert.equal(f.checks().length, 2));
  const row = usageReport(usageDir).rows.find((r) => r.kind === 'notes');
  assert.equal(row.requests, 2);
  assert.equal(row.failures, 1);
  f.api.close();
});

test('a check rereads before writing, preserves concurrent inputs and never shares its answer with the chat', async (t) => {
  const notesDir = await directory(t), context = { stateDir: await directory(t) };
  const user = join(notesDir, 'user.md');
  const gate = Promise.withResolvers();
  await save(user, 'first');
  const f = fixture({ notesDir, context }, (call) => learning(call) ? gate.promise : undefined);
  await inputs(f.api, 10);
  await t.waitFor(() => assert.equal(f.checks().length, 1));
  await save(user, 'first\n# manual\nsecond\n');
  await inputs(f.api, 2);
  gate.resolve('+ user: a\u0085\n+ user: third\n- user: first');
  const h = createHistory(settings({ context }));
  await t.waitFor(async () => {
    const state = await h.use(chat.sessionId, (tx) => tx.state);
    assert.equal(state.notesCount, 2);
    assert.equal(state.pairs.length, 12);
  });
  await t.waitFor(async () => assert.equal(await readFile(user, 'utf8'), '# manual\nsecond\nthird\n'));
  await inputs(f.api, 8);
  await t.waitFor(() => assert.equal(f.checks().length, 2));
  assert.doesNotMatch(JSON.stringify(f.calls.filter((c) => !learning(c))), /third|second|manual/);
  assert.match(f.checks()[1].messages.at(-1).content, /second\nthird/);
  h.close();
  f.api.close();
});

test('concurrent history appends keep the first committed snapshot and both input counts', async (t) => {
  const notesDir = await directory(t), context = { stateDir: await directory(t) };
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = fixture({ notesDir, context }, () => { start.resolve(); return finish.promise; });
  const b = fixture({ notesDir, context });
  await save(join(notesDir, 'user.md'), 'first read');
  const waiting = inputs(a.api, 1);
  await start.promise;
  await save(join(notesDir, 'user.md'), 'first committed');
  await inputs(b.api, 1);
  finish.resolve('Check');
  await waiting;
  await inputs(a.api, 8);
  await t.waitFor(() => assert.equal(a.checks().length, 1));
  assert.match(system(a.checks()[0]), /first committed$/);
  assert.equal(a.checks()[0].messages.length, 22);
  a.api.close();
  b.api.close();
});

test('a check on DeepSeek thinks like an input and never switches the chat retry transport', async (t) => {
  const notesDir = await directory(t);
  const calls = [];
  // Exercise the normal streaming path without a remote endpoint.
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    const call = JSON.parse(body);
    calls.push(call);
    if (learning(call)) throw new DOMException('Timeout', 'TimeoutError');
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'Check' } }] });
  });
  const api = makeTranslator({ ...settings({ notesDir }), deepseek: true });
  t.after(api.close);
  await inputs(api, 10);
  await t.waitFor(() => assert.equal(calls.length, 11));
  const last = calls[9], check = calls[10];
  assert.ok(learning(check));
  assert.deepEqual(check, { model: last.model, stream: false, thinking: last.thinking, messages: [...last.messages, { role: 'assistant', content: 'Check' }, check.messages.at(-1)] });
  assert.equal(await api('Ready', 'out', chat), 'Check');
  assert.equal(calls.length, 12);
});

test('a short input budget keeps whole notes alongside the summary without changing replies', () => {
  const state = { pairs: [], summary: 's'.repeat(500), notes: { user: 'a'.repeat(520) + '\ntoo long to fit', project: 'outside', folder: 'test' } };
  const messages = prefix(state, { inbound: true, maxChars: 1024 });
  assert.equal(messages[0].content, withNotes + '\n\nYour notes on this user:\n' + 'a'.repeat(520));
  assert.deepEqual(prefix(state, { maxChars: 1024 }), prefix({ ...state, notes: undefined }, { maxChars: 1024 }));
});
