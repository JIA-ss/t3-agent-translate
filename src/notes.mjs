import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { digest, prefix } from './history.mjs';
import { noteRequest } from './rules.mjs';

function warn() {
  try {
    process.stderr.write('t3-agent-translate: notes storage unavailable.\n');
  } catch {
    // Diagnostics must never block a message.
  }
}

async function stat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function projectRoot(cwd) {
  const start = await realpath(cwd ?? process.cwd());
  const home = await realpath(homedir());
  const project = (dir) => dir === home || dir === dirname(dir) ? undefined : dir;
  if (!project(start)) return;
  for (let dir = start; ; dir = dirname(dir)) {
    const git = join(dir, '.git');
    const entry = await stat(git);
    if (entry?.isDirectory()) return project(dir);
    if (entry?.isFile()) {
      // Submodules also have a gitfile. Only linked worktrees share notes.
      const target = /^gitdir: (.+)/.exec(await readFile(git, 'utf8'))?.[1];
      if (target) {
        const worktrees = dirname(resolve(dir, target));
        if (basename(worktrees) === 'worktrees' && basename(dirname(worktrees)) === '.git')
          return project(await realpath(dirname(dirname(worktrees))));
      }
      return project(dir);
    }
    if (dir === dirname(dir)) return start;
  }
}

// The private directory protects the files. An editor may save them with
// other permissions.
function verify(info, directory = false) {
  if (!(directory ? info.isDirectory() : info.isFile()) ||
      (process.platform !== 'win32' &&
        (info.uid !== process.getuid() || (directory && (info.mode & 0o777) !== 0o700))))
    throw Error('Insecure notes storage');
}

async function files(dir, root) {
  dir = resolve(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  verify(await lstat(dir), true);
  const paths = { user: join(dir, 'user.md') };
  if (root) {
    const projects = join(dir, 'projects');
    await mkdir(projects, { recursive: true, mode: 0o700 });
    verify(await lstat(projects), true);
    paths.project = join(projects, basename(root) + '-' + digest(root).slice(0, 8) + '.md');
  }
  return paths;
}

async function lines(path) {
  const info = await stat(path);
  if (!info) return [];
  verify(info);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    verify(await file.stat());
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
    return text ? text.replace(/(?:\r\n?|\n)$/, '').split(/\r\n?|\n/) : [];
  } finally {
    await file.close();
  }
}

const note = (line) => line.trim() && !line.startsWith('#');
function excerpt(rows) {
  let text = '';
  for (const line of rows) {
    if (!note(line)) continue;
    const next = text ? text + '\n' + line : line;
    if (next.length > 1000) break;
    text = next;
  }
  return text;
}

export async function readNotes(dir, cwd) {
  try {
    const root = await projectRoot(cwd);
    if (root && /[\r\n]/.test(root)) throw Error('Invalid project path');
    const paths = await files(dir, root);
    const user = excerpt(await lines(paths.user));
    const project = paths.project ? excerpt(await lines(paths.project)) : '';
    return { root, text: { user, project } };
  } catch {
    warn();
  }
}

function changes(answer, root) {
  const edits = [];
  for (const line of answer.split(/\r?\n/)) {
    const match = /^([+-]) (user|project): ([^\s#].*)$/.exec(line.trim());
    if (!match) continue;
    const [, op, scope, text] = match;
    if ((op === '+' && text.length > 120) || (scope === 'project' && !root) || /\p{Cc}/u.test(text)) continue;
    edits.push({ op, scope, text });
    if (edits.length === 5) break;
  }
  return edits;
}

async function edit(path, edits, root) {
  const before = await lines(path);
  const after = before.slice();
  for (const { op, text } of edits) {
    const i = after.indexOf(text);
    if (op === '-' && i >= 0) after.splice(i, 1);
  }
  const key = (line) => line.trim().toLowerCase();
  for (const { op, text } of edits) {
    if (op !== '+' || after.some((line) => key(line) === key(text))) continue;
    if ([...after.filter(note), text].join('\n').length <= 1000) after.push(text);
  }
  if (after.join('\n') === before.join('\n')) return;
  if (root && !before.length) after.unshift('# ' + root);
  const temp = join(dirname(path), '.' + randomUUID());
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(after.join('\n') + '\n').finally(() => file.close());
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function updateNotes(dir, root, answer) {
  const edits = changes(answer, root);
  if (!edits.length) return;
  try {
    const paths = await files(dir, root);
    for (const [scope, path] of Object.entries(paths)) {
      const selected = edits.filter((e) => e.scope === scope);
      if (selected.length) await edit(path, selected, scope === 'project' && root);
    }
  } catch {
    warn();
  }
}

// DeepSeek decides what the notes say. The wrapper only asks, after every ten
// accepted inputs of a chat, in the background and with the cached prefix.
export function createNotes({ settings, paused, ask }) {
  const { notesDir, context, modelLanguage } = settings;
  const directories = new Map();

  async function capture(tx) {
    if (tx.state.notes) return;
    const current = await readNotes(notesDir, directories.get(tx.id));
    if (current?.text.user || current?.text.project) {
      tx.state.notes = current.text;
      if (current.text.project) tx.state.notes.folder = basename(current.root);
      tx.dirty = true;
    }
  }

  async function check({ id, state }) {
    const messages = prefix(state, { inbound: true, maxChars: context.maxChars, modelLanguage });
    const current = await readNotes(notesDir, directories.get(id));
    if (!current || paused()) return;
    messages.push({ role: 'user', content: noteRequest(current.text, current.root && basename(current.root)) });
    await updateNotes(notesDir, current.root, await ask(messages));
  }

  function accepted(tx, count = 1) {
    if (!count) return;
    tx.state.notesCount = (tx.state.notesCount ?? 0) + count;
    tx.dirty = true;
    if (tx.state.notesCount < 10 || paused()) return;
    // One attempt, whatever comes of it. The next one sees these inputs too.
    tx.state.notesCount = 0;
    tx.afterCommit = () => void check(tx).catch(() => {});
  }
  function cwd(id, path) {
    if (typeof id === 'string' && typeof path === 'string' && isAbsolute(path)) directories.set(id, path);
  }
  return { capture, accepted, cwd };
}
