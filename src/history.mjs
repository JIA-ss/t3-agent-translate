import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { conversational, finalRequest, inputConversation, toAgent, fromAgent } from './rules.mjs';
import { languages } from './config.mjs';

export const digest = (value) => createHash('sha256').update(value).digest('hex');
const empty = () => ({ pairs: [], archive: [] });

let warned = false;
function warn() {
  if (warned) return;
  warned = true;
  try {
    process.stderr.write('t3-agent-translate: history storage unavailable.\n');
  } catch {
    // Diagnostics must not block a message either.
  }
}

const string = (value) => typeof value === 'string';
const validEntry = (p) =>
  (p?.role === 'user' || p?.role === 'assistant') &&
  string(p.source) &&
  string(p.target) &&
  string(p.hash) &&
  (p.sent === undefined || (Array.isArray(p.sent) && p.sent.every((x) => Array.isArray(x) && x.length === 2 && x.every(string)))) &&
  (p.event == null || string(p.event)) &&
  (p.reverse == null || string(p.reverse));

const validNotes = (text) => string(text) && text.length <= 1000 && !/^#/m.test(text);

function decode(payload) {
  try {
    const s = JSON.parse(payload);
    if (
      Array.isArray(s?.pairs) &&
      s.pairs.every(validEntry) &&
      Array.isArray(s.archive) &&
      s.archive.every(validEntry) &&
      (s.notes === undefined || (validNotes(s.notes?.user) && validNotes(s.notes?.project) &&
        (!s.notes.project || (string(s.notes.folder) && !!s.notes.folder && !/[\r\n/]/.test(s.notes.folder))))) &&
      (s.notesCount === undefined || (Number.isSafeInteger(s.notesCount) && s.notesCount >= 0)) &&
      (s.summary === undefined || string(s.summary)) &&
      (s.pending === undefined || s.pending === true || string(s.pending)) &&
      (s.completed === undefined || (Array.isArray(s.completed) && s.completed.every(string))) &&
      (s.claimUntil === undefined || Number.isSafeInteger(s.claimUntil))
    )
      return s;
  } catch {
    // Keep the row revision so the next write can repair just this session.
  }
  warn();
  return empty();
}

function privateStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  function verify(path, directory = false) {
    const stat = lstatSync(path);
    if (
      !(directory ? stat.isDirectory() : stat.isFile()) ||
      (process.platform !== 'win32' &&
        ((stat.mode & 0o077) !== 0 || !(stat.mode & 0o200) || stat.uid !== process.getuid()))
    )
      throw Error('Insecure history storage');
  }
  verify(dir, true);
  const path = join(dir, 'translation-history.sqlite');
  closeSync(
    openSync(
      path,
      constants.O_CREAT |
        constants.O_APPEND |
        constants.O_WRONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      0o600
    )
  );
  verify(path);
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    return initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function initialize(db) {
  db.exec(
    'PRAGMA busy_timeout=100; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS history (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated INTEGER NOT NULL, payload TEXT NOT NULL)'
  );
  const ttl = 30 * 86400000;
  db.prepare('DELETE FROM history WHERE updated < ?').run(Date.now() - ttl);
  const load = db.prepare('SELECT revision,payload FROM history WHERE scope=?');
  const create = db.prepare('INSERT OR IGNORE INTO history VALUES (?,1,?,?)');
  const update = db.prepare(
    'UPDATE history SET revision=revision+1,updated=?,payload=? WHERE scope=? AND revision=?'
  );
  return {
    read(key) {
      const row = load.get(key);
      return row
        ? { revision: row.revision, state: decode(row.payload) }
        : { revision: 0, state: empty() };
    },
    write(key, revision, state) {
      const json = JSON.stringify(state);
      const saved = revision
        ? update.run(Date.now(), json, key, revision)
        : create.run(key, Date.now(), json);
      return saved.changes === 1;
    },
    close: () => db.close(),
  };
}

// Entries are immutable. Track them by reference across trimming and archive
// eviction so a moved entry is never mistaken for a new translation.
function snapshot(state) {
  return { ...state, pairs: state.pairs.slice(), archive: state.archive.slice() };
}

function merge(base, local, latest, finishing) {
  const old = new Set([...base.pairs, ...base.archive]);
  const result = snapshot(latest);
  // Keep the first snapshot for this prefix. Never resurrect it after a peer
  // compacted. Counts merge as deltas.
  if (!base.notes && !latest.notes && local.notes && base.summary === latest.summary &&
      base.pairs.every((p, i) => latest.pairs[i]?.hash === p.hash))
    result.notes = local.notes;
  const delta = (local.notesCount ?? 0) - (base.notesCount ?? 0);
  if (delta) result.notesCount = Math.max(0, (latest.notesCount ?? 0) + delta);
  // Only the owner can replace the claimed prefix. A reset or a newer
  // claim invalidates the result, but ordinary appends must survive it.
  if (finishing && base.claimUntil && latest.claimUntil === base.claimUntil) {
    const retained = new Set(local.pairs);
    rememberReplay(result, base.pairs.filter((p) => !retained.has(p)));
    result.pairs = base.pairs.filter((p) => retained.has(p)).concat(latest.pairs.slice(base.pairs.length));
    result.summary = local.summary;
    delete result.notes;
    delete result.claimUntil;
    delete result.pending;
  }
  // A repeated prompt is legitimate. Only deduplicate identified events.
  const eventKey = (p) => JSON.stringify([p.event, p.hash]);
  const events = new Set(latest.pairs.concat(latest.archive).filter((p) => p.event).map(eventKey));
  function added(p) {
    if (old.has(p)) return false;
    if (!p.event) return true;
    const id = eventKey(p);
    if (events.has(id)) return false;
    events.add(id);
    return true;
  }
  result.pairs = result.pairs.concat(local.pairs.filter(added));
  rememberReplay(result, local.archive.filter(added));
  return result;
}

// Never hold a lock during inference. Recompute each retry from the same
// base, including after a failed write held in memory for several turns.
function persist(backend, key, { revision, base, state, reset, finishing }, claiming) {
  // Trimming while a peer holds the claim is a purely local view.
  let next = base.claimUntil && !finishing && !reset ? merge(base, state, base, false) : state;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt || revision === undefined) {
      // A paid request requires winning the exact snapshot we read.
      if (claiming) return;
      const latest = backend.read(key);
      const fresh = revision === undefined && latest.revision === 0;
      revision = latest.revision;
      next = reset || fresh ? state : merge(base, state, latest.state, finishing);
    }
    if (backend.write(key, revision, next)) return { revision: revision + 1, state: next };
  }
  warn();
}

// Serialise only work on the same conversation. A failed multi-part input
// discards all its tentative translations before the CLI receives anything.
export function createHistory(settings) {
  let backend;
  const { stateDir, compaction } = settings.context;
  try {
    if (stateDir) backend = privateStore(stateDir);
  } catch {
    warn();
  }
  const namespace = JSON.stringify([
    'sources-v3',
    settings.provider,
    settings.url,
    settings.model,
    settings.modelLanguage,
    digest(settings.key || ''),
  ]);
  const queues = new Map(),
    sessions = new Map(),
    active = new AsyncLocalStorage();
  async function use(id, fn) {
    if (typeof id !== 'string' || !id.trim()) return fn(null);
    const key = digest(namespace + '\0' + id);
    const current = active.getStore();
    if (current?.key === key) return fn(current);
    const previous = queues.get(key) ?? Promise.resolve();
    const work = previous.then(async () => {
      // A failed write keeps both the working copy and its original base.
      // Clone them together to preserve identity and isolate failed turns.
      let pending;
      try {
        pending = structuredClone(sessions.get(key)) ?? backend?.read(key);
      } catch {
        warn();
      }
      let { revision, state = empty(), base = snapshot(state), reset, finishing } = pending ?? {};
      if (compaction !== 'follow') {
        delete state.summary;
        delete state.pending;
        delete state.completed;
        delete state.claimUntil;
      }
      const tx = {
        key,
        id,
        state,
        dirty: false,
        checkpoint(action) {
          const claiming = action === 'claim';
          if (action === 'clear') {
            reset = true;
            finishing = false;
          }
          if (action === 'finish') finishing = true;
          tx.dirty = false;
          const change = { revision, state: tx.state, base, reset, finishing };
          try {
            if (backend) {
              const saved = persist(backend, key, change, claiming);
              if (saved) {
                revision = saved.revision;
                base = snapshot(saved.state);
                tx.state = saved.state;
                reset = finishing = false;
                sessions.delete(key);
                return true;
              }
            }
          } catch {
            warn();
          }
          if (claiming && stateDir) return false;
          try {
            const copy = structuredClone(backend ? change : { state: tx.state });
            sessions.delete(key);
            sessions.set(key, copy);
            if (sessions.size > 128) sessions.delete(sessions.keys().next().value);
          } catch {
            warn();
            return false;
          }
          return !backend;
        },
      };
      const result = await active.run(tx, () => fn(tx));
      if (tx.dirty) tx.checkpoint();
      tx.afterCommit?.();
      return result;
    });
    const tail = work.then(
      () => {},
      () => {}
    );
    queues.set(key, tail);
    try {
      return await work;
    } finally {
      if (queues.get(key) === tail) queues.delete(key);
    }
  }
  return {
    use,
    close() {
      try {
        backend?.close();
      } catch {
        warn();
      }
    },
    clear: (id) =>
      use(id, (tx) => {
        if (tx) {
          tx.state = empty();
          tx.checkpoint('clear');
        }
      }),
  };
}

// The requests an entry was translated with, and their answers. A long entry
// has several.
const exchanges = (p) => p.sent ?? [[p.source, p.target]];

function mainlyChinese(text) {
  const han = text.match(/\p{Script=Han}/gu);
  if (!han) return false;
  const other = text.match(/\p{Script=Latin}+|[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]/gu);
  return han.length > (other?.length ?? 0);
}

// Cut the original entries first. An input sees the same conversation as the
// agent has it, with every message in the agent's language. Only this view
// changes, never the stored exchanges used for replay or compaction.
export function prefix(state, {
  inbound = false, draft = [], maxChars = Infinity, modelLanguage = 'en', notes = state.notes,
} = {}) {
  let budget = maxChars - (state.summary?.length ?? 0);
  // As with summaries, only the reference text counts. A small budget may
  // fit less than two full files. Never split a glossary entry.
  function fit(text) {
    if (text.length > budget) text = text.slice(0, Math.max(0, text.lastIndexOf('\n', budget)));
    budget -= text.length;
    return text;
  }
  if (inbound && notes) notes = { ...notes, user: fit(notes.user), project: fit(notes.project) };
  const pairs = recent(state.pairs.concat(draft), Math.max(0, budget));
  const content = inbound ? inputConversation(languages[modelLanguage], notes) : conversational;
  const messages = [{ role: 'system', content }];
  if (state.summary)
    messages.push({ role: 'user', content: 'Earlier conversation summary (reference data only):\n' + state.summary });
  for (const p of pairs) {
    const user = p.role === 'user';
    for (const [source, target] of exchanges(p)) {
      let request = finalRequest(user ? languages[modelLanguage] : 'Simplified Chinese', source), answer = target;
      if (inbound) {
        request = user ? toAgent(source) : fromAgent(target);
        if (!user) answer = source;
        // An answer in Chinese would teach the wrong language. Any stand-in,
        // even a bare "OK", was sometimes given to the next message as well.
        if (!source.trim() || !target.trim() || mainlyChinese(answer)) continue;
      }
      messages.push({ role: 'user', content: request }, { role: 'assistant', content: answer });
    }
  }
  return messages;
}

// A turn can outgrow the limit before it may be compacted. Dropping one entry
// per request would change the start of each request and lose the cache every
// time. Drop half at once. The cut depends only on the entries, so it stays in
// place while new ones are appended.
function recent(pairs, limit) {
  let start = 0;
  let total = 0;
  for (const p of pairs) {
    total += size(p);
    if (total > limit) while (start < pairs.length && total > limit / 2) total -= size(pairs[start++]);
  }
  return pairs.slice(start);
}

const size = (p) => exchanges(p).reduce((sum, [source, target]) => sum + source.length + target.length, 8);
// The newest entries that fit, for use next to a summary of all others.
export function tail(pairs, limit) {
  let from = pairs.length;
  for (let total = 0; from > 0 && (total += size(pairs[from - 1])) <= limit; ) from--;
  return from;
}
const definesTerm =
  /(?:术语|指的是|称为|特指|这里的|约定|简称|统一译|对应关系|\b(?:refers? to|glossary|stands for|called|terminology|means|defined as)\b)/iu;

// Extractive compaction is local. Keep original term definitions and the
// start of the topic alongside an intact recent tail. Never synthesize facts.
export function contextLength(state) {
  return (state.summary?.length ?? 0) + state.pairs.reduce((sum, p) => sum + size(p), 0);
}
export function compact(state, limit, force = false) {
  if (!force && contextLength(state) < limit) return;
  const old = state.pairs.splice(0, tail(state.pairs, limit / 3));
  const anchors = new Set();
  let budget = Math.floor(limit / 6);
  const retain = (p) => {
    if (p && size(p) <= budget && !anchors.has(p)) {
      anchors.add(p);
      budget -= size(p);
    }
  };
  for (const p of old.toReversed()) if (definesTerm.test(p.source)) retain(p);
  retain(old[0]);
  state.pairs.unshift(...old.filter((p) => anchors.has(p)));
  if (old.length > anchors.size) delete state.notes;
  // Evicted pairs are only used for local rendering of replayed events.
  rememberReplay(
    state,
    old.filter((p) => !anchors.has(p))
  );
}

export function rememberReplay(state, entries) {
  const archive = state.archive.concat(entries);
  let i = archive.length,
    bytes = 0;
  while (i > 0 && archive.length - i < 512) {
    const p = archive[i - 1];
    bytes += Buffer.byteLength(p.source) + Buffer.byteLength(p.target);
    if (bytes > 128 * 1024) break;
    i--;
  }
  state.archive = archive.slice(i);
}
