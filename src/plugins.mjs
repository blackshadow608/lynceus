import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from './config.mjs';
import { NO_WRITE } from './vault.mjs';
import { TASK, fenced, wordsOf } from './markers.mjs';

// Plugins: a folder `<pluginsDir>/<name>/` with a `plugin.json`. The core finds them, runs one on "Run again" and puts the
// new note in place after a good run. The contract and the files: docs/plugins.md.

// `./events.mjs` only after the first run or state change, not at import time: its module body starts `fs.watch` on the
// Claude, Codex and vault folders, which a read-only caller of `check`, `noteOf` or `fileIn` (`npm run plugin:check`,
// `src/plugin-check.mjs`) must never trigger.
let notifyMod = null;
const notify = () => { (notifyMod ??= import('./events.mjs')).then((m) => m.notify()); };

const NAME = /^[a-z0-9-]+$/;
// The reason a plugin's folder name is not valid, or null. Exported so `npm run plugin:check` (`src/plugin-check.mjs`)
// reads one copy of the rule instead of its own literal regex.
export const nameProblem = (name) => (NAME.test(name) ? null : 'the folder name must be lower-case letters, digits and "-"');
const FIELDS = ['title', 'command', 'cwd', 'schedule', 'retry', 'timeoutMs', 'note', 'page'];
const KEEP_RUNS = 10;

const dataDir = () => path.join(config.dataDir, 'plugins');
const file = (name, ext) => path.join(dataDir(), `${name}.${ext}`);

const span = (ms) => {
  const [n, unit] = ms < 60_000 ? [Math.round(ms / 1000), 'second'] : [Math.round(ms / 60_000), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

// The end of a file, at most `max` bytes; '' when it cannot be read.
function tailOf(f, max = 2000) {
  try {
    const fd = fs.openSync(f, 'r');
    try {
      const size = fs.fstatSync(fd).size, n = Math.min(size, max);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

// ---- find the plugins ---------------------------------------------------------------------------

// `{dir}` and `~/` are replaced in `cwd` and in each word of `command`; `{note}` and `{out}` only when a run starts.
const expand = (s, vars) => {
  let v = s;
  for (const [k, val] of Object.entries(vars)) v = v.replaceAll(`{${k}}`, () => val);
  return v.startsWith('~/') ? path.join(os.homedir(), v.slice(2)) : v;
};

function inPath(cmd) {
  return String(process.env.PATH || '').split(path.delimiter).filter(Boolean).some((d) => {
    try { fs.accessSync(path.join(d, cmd), fs.constants.X_OK); return fs.statSync(path.join(d, cmd)).isFile(); } catch { return false; }
  });
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The note as `{ rel, full }` when it is a note the tool may keep (in the vault, `.md`, not a refused note); else a reason.
// Exported for `npm run plugin:check` (`src/plugin-check.mjs`), which reuses this instead of a second note rule.
export function noteOf(note) {
  if (typeof note !== 'string' || !note.trim()) return { why: '"note" must be a path in the vault' };
  if (!config.vault) return { why: 'no vault is set: set `vault` in config.local.json' };
  const full = path.resolve(config.vault, note);
  const rel = path.relative(config.vault, full).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { why: `"note" is outside the vault: ${note}` };
  if (!rel.endsWith('.md')) return { why: `"note" must end with .md: ${note}` };
  if (NO_WRITE.test(rel)) return { why: `"note" is a note the tool never writes: ${rel}` };
  return { rel, full };
}

// What `plugin.json` says, or the reason it is broken.
// Exported for `npm run plugin:check` (`src/plugin-check.mjs`), which reuses this instead of a second manifest rule.
export function check(dir, json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return 'plugin.json must be a JSON object';
  const missing = FIELDS.filter((f) => json[f] === undefined);
  if (missing.length) return `plugin.json has no ${missing.map((f) => `"${f}"`).join(', ')}`;
  const bad = (f, what) => `"${f}" must be ${what}`;
  if (typeof json.title !== 'string' || !json.title.trim()) return bad('title', 'a text');
  if (!Array.isArray(json.command) || !json.command.length || json.command.some((w) => typeof w !== 'string')) return bad('command', 'a list of words (the program first)');
  if (typeof json.cwd !== 'string' || !json.cwd) return bad('cwd', 'a folder');
  if (typeof json.schedule !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(json.schedule)) return bad('schedule', 'a time "HH:MM"');
  const r = json.retry;
  if (!r || typeof r !== 'object' || !(r.everyMin > 0) || !(r.forMin >= 0)) return bad('retry', '{ "everyMin": minutes, "forMin": minutes }');
  if (!(json.timeoutMs > 0)) return bad('timeoutMs', 'a number of milliseconds above 0');
  if (typeof json.page !== 'string' || !json.page) return bad('page', 'a file name');
  return noteOf(json.note).why || null;
}

// The reason a good plugin cannot run on this machine (the first missing path), or null.
function missingPath(p) {
  const vars = { dir: p.dir };
  const cwd = expand(p.cwd, vars);
  if (!isDir(cwd)) return `the folder ${cwd} was not found`;
  const cmd = expand(p.command[0], vars);
  if (!cmd.includes('/')) return inPath(cmd) ? null : `the command ${cmd} was not found in PATH`;
  const at = path.resolve(cwd, cmd);
  return fs.existsSync(at) ? null : `the file ${at} was not found`;
}

function read(name) {
  const dir = path.join(config.pluginsDir, name);
  const base = { name, dir, title: name, state: 'broken', why: null, note: null, notePath: null };
  const nameWhy = nameProblem(name);
  if (nameWhy) return { ...base, why: nameWhy };
  let text;
  try { text = fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'); } catch { return { ...base, why: 'plugin.json was not found' }; }
  let json;
  try { json = JSON.parse(text); } catch (e) { return { ...base, why: `plugin.json is not valid JSON: ${e.message}` }; }
  const n = json && typeof json === 'object' ? noteOf(json.note) : {};
  const own = { ...base, title: typeof json?.title === 'string' && json.title.trim() ? json.title : name, note: n.rel || null, notePath: n.full || null };
  const why = check(dir, json);
  if (why) return { ...own, why };
  const p = { ...own, command: json.command, cwd: json.cwd, schedule: json.schedule, retry: json.retry, timeoutMs: json.timeoutMs, page: json.page };
  const gone = missingPath(p);
  return gone ? { ...p, state: 'not-set-up', why: gone } : { ...p, state: 'ok' };
}

// Every plugin, sorted by name. No folder means no plugins. Read on every call: a new plugin shows up without a restart.
export function listPlugins() {
  let names;
  try { names = fs.readdirSync(config.pluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name); } catch { return []; }
  return names.sort().map(read);
}

// A name is a folder name: never a path, never a dot folder (`.` and `..` would name the plugins folder and its parent).
export const getPlugin = (name) => (typeof name === 'string' && name && !name.startsWith('.') && !/[/\\\0]/.test(name) && isDir(path.join(config.pluginsDir, name)) ? read(name) : null);

// The plugin that keeps this note (`rel`: the path in the vault), whatever its state; null for any other note.
export function pluginOfNote(rel) {
  const key = String(rel).toLowerCase();
  return listPlugins().find((p) => p.note && p.note.toLowerCase() === key) || null;
}

// ---- state --------------------------------------------------------------------------------------

// `data/plugins/<name>.json`, a cache: `{ runs, changed, changedAt, seenAt, lastGoodAt, today }`.
// `runs`: the last 10, newest first, `{ start, end, ok, why, by }`. `changed`: the task lines (`{ added, removed }`) of the last
// good run that changed any, at `changedAt` (the end of that run). `seenAt`: when the page was last opened (`markSeen`).
// `lastGoodAt`: the end of the last good run (the list of runs is short). `today`: the scheduled tries of one local day,
// `{ day, tries, firstFailAt, lastFailAt }`: the retry reads it.
export function readState(name) {
  const s = readJson(file(name, 'json')) || {};
  return {
    runs: Array.isArray(s.runs) ? s.runs : [], changed: s.changed || null, changedAt: s.changedAt || null, seenAt: s.seenAt || null,
    lastGoodAt: s.lastGoodAt || null, today: s.today && typeof s.today === 'object' ? s.today : null,
  };
}

export function writeState(name, state) {
  fs.mkdirSync(dataDir(), { recursive: true });
  const tmp = `${file(name, 'json')}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file(name, 'json'));
}

// A change is unseen when `changedAt` is after `seenAt`: time, not a hash (one rule for the dots, the notification and the docs).
export const isUnseen = (s) => !!s.changedAt && (!s.seenAt || Date.parse(s.changedAt) > Date.parse(s.seenAt));

// `POST /api/plugin-seen`: the page of the plugin was opened. Only `seenAt` changes; tabs hear of it when a dot goes out.
export function markSeen(name) {
  const p = getPlugin(name);
  if (!p) throw new Error(`There is no plugin "${name}". Plugins: ${listPlugins().map((x) => x.name).join(', ') || 'none'}.`);
  const s = readState(p.name), was = isUnseen(s);
  s.seenAt = new Date().toISOString();
  writeState(p.name, s);
  if (was) notify();
  return { ok: true, seenAt: s.seenAt };
}

const taskLines = (text) => {
  const lines = text.split('\n'), code = fenced(lines);
  return lines.filter((l, n) => !code[n] && TASK.test(l));
};

// The task lines in `after` and not in `before` (added) and the other way (removed), as whole raw lines.
export function taskChange(before, after) {
  const left = new Map();
  for (const l of taskLines(before)) left.set(l, (left.get(l) || 0) + 1);
  const added = [];
  for (const l of taskLines(after)) {
    if (left.get(l)) left.set(l, left.get(l) - 1); else added.push(l);
  }
  const removed = [];
  for (const [l, n] of left) for (let i = 0; i < n; i++) removed.push(l);
  return { added, removed };
}

const openLines = (text) => taskLines(text).filter((l) => TASK.exec(l)[2] === ' ').length;

// One finished run into the state file. A scheduled try also counts in `today` (the day of its start); a click run never does,
// so a click that failed starts no retry.
function record(p, { startedAt, ok, why, by, change }) {
  const end = Date.now();
  const s = readState(p.name);
  s.runs = [{ start: new Date(startedAt).toISOString(), end: new Date(end).toISOString(), ok, why, by }, ...s.runs].slice(0, KEEP_RUNS);
  if (ok && change && (change.added.length || change.removed.length)) { s.changed = change; s.changedAt = new Date(end).toISOString(); }
  if (ok) s.lastGoodAt = new Date(end).toISOString();
  if (by === 'schedule') {
    const day = dayKey(startedAt);
    const t = s.today?.day === day ? s.today : { day, tries: 0, firstFailAt: null, lastFailAt: null };
    t.tries += 1;
    if (!ok) { t.firstFailAt = t.firstFailAt || new Date(end).toISOString(); t.lastFailAt = new Date(end).toISOString(); }
    s.today = t;
  }
  writeState(p.name, s);
}

// ---- run ----------------------------------------------------------------------------------------

// Runs this server started and still waits for: name -> the lock. The lock file is for a run that outlives a restart.
const active = new Map();

// A run lives in its own process group (`detached`), so it survives a restart of this server. The lock file holds its pid and
// start: a second run is refused while the run is going. After a restart the process may be alive (it is stopped once it
// outlives the time limit) or dead. A dead run with an `{out}` is good: the script writes `{out}` last, by temp file and rename,
// so the file is whole; it is put in place. A dead run with no `{out}` is lost (a failed try).
export function runningNow(name, now = Date.now()) {
  if (active.has(name)) return { startedAt: new Date(active.get(name).startedAt).toISOString() };
  const lock = readJson(file(name, 'lock'));
  if (!lock) return null;
  let alive = true;
  try { process.kill(lock.pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
  const limit = lock.limitMs || 600_000;
  const over = now - lock.startedAt > limit + 30_000;
  if (alive && !over) return { startedAt: new Date(lock.startedAt).toISOString() };
  if (alive) { try { process.kill(-lock.pid, 'SIGKILL'); } catch { /* already gone */ } }
  const p = getPlugin(name), out = file(name, 'out');
  let ok = false, why = alive ? `stopped after ${span(limit)}` : 'lost: the run ended after a restart of the server and wrote no output file', change = null;
  if (!alive && p && fs.existsSync(out)) {
    try { change = putInPlace(p, out); ok = true; why = ''; } catch (e) { why = `could not put the note in place: ${e.message}`; }
  }
  fs.rmSync(out, { force: true });
  fs.rmSync(file(name, 'lock'), { force: true });
  if (p) record(p, { startedAt: lock.startedAt, ok, why, by: lock.by || 'click', change });
  notify();
  return null;
}

// Renames `{out}` over the note (atomic) and answers the task lines it changed.
function putInPlace(p, out) {
  const before = readText(p.notePath);
  fs.mkdirSync(path.dirname(p.notePath), { recursive: true });
  fs.renameSync(out, p.notePath);
  return taskChange(before, readText(p.notePath));
}

export const runningSince = (name) => runningNow(name)?.startedAt || null;

// Starts the plugin and returns at once: `{ started, startedAt, done }`; `done` resolves with the run record when it ended.
// A plugin that is broken or not set up, or one that runs now, is refused with the reason.
export function runPlugin(name, { by = 'click' } = {}) {
  const p = getPlugin(name);
  if (!p) throw new Error(`There is no plugin "${name}". Plugins: ${listPlugins().map((x) => x.name).join(', ') || 'none'}.`);
  if (p.state === 'broken') throw new Error(`The plugin ${name} is broken: ${p.why}.`);
  if (p.state === 'not-set-up') throw new Error(`The plugin ${name} is not set up: ${p.why}.`);
  if (runningNow(name)) throw new Error(`The ${p.title} run is already going.`);

  fs.mkdirSync(dataDir(), { recursive: true });
  const out = file(name, 'out'), log = file(name, 'log');
  fs.rmSync(out, { force: true });
  const vars = { dir: p.dir, note: p.notePath, out };
  const [prog, ...args] = p.command.map((w) => expand(w, vars));
  const cwd = expand(p.cwd, { dir: p.dir });
  // stderr is a file, not a pipe: after a restart of this server a pipe has no reader, and the next stderr line of the run
  // would kill it with SIGPIPE.
  const err = fs.openSync(log, 'w');
  let child;
  try { child = spawn(prog, args, { cwd, detached: true, stdio: ['ignore', 'ignore', err], env: process.env }); } finally { fs.closeSync(err); }
  const startedAt = Date.now();
  let timedOut = false;
  let killTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
    killTimer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref();
  }, p.timeoutMs);

  if (!child.pid) {
    // The thrown error is the answer; the late 'error' event must not end a second run.
    child.removeAllListeners('error').removeAllListeners('close').on('error', () => {});
    clearTimeout(timer);
    const why = `could not start: ${prog} was not found`;
    record(p, { startedAt, ok: false, why, by });
    throw new Error(`The ${p.title} run ${why}.`);
  }
  const lock = { pid: child.pid, startedAt, limitMs: p.timeoutMs, by };
  active.set(name, lock);
  fs.writeFileSync(file(name, 'lock'), JSON.stringify(lock));

  const done = new Promise((resolve) => {
    let ended = false;
    const end = (ok, why) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      let change = null;
      if (ok) {
        if (!fs.existsSync(out)) { ok = false; why = 'stopped with code 0: the run wrote no output file'; } else {
          try { change = putInPlace(p, out); } catch (e) { ok = false; why = `could not put the note in place: ${e.message}`; }
        }
      }
      if (!ok) fs.rmSync(out, { force: true });
      // The lock goes even when the state cannot be written (a full disk): else the plugin would show "running" until a restart.
      try { record(p, { startedAt, ok, why: ok ? '' : why, by, change }); } catch (e) { console.error(`plugin ${name}: ${e.message}`); } finally {
        active.delete(name);
        fs.rmSync(file(name, 'lock'), { force: true });
        notify();
      }
      resolve(readState(name).runs[0] || { start: new Date(startedAt).toISOString(), end: new Date().toISOString(), ok, why: ok ? '' : why, by });
    };
    child.on('error', (e) => end(false, `could not start: ${e.code === 'ENOENT' ? `${prog} was not found` : e.message}`));
    child.on('close', (code, signal) => {
      const tail = timedOut || code === 0 ? '' : tailOf(log).trim();
      end(code === 0 && !timedOut, timedOut ? `stopped after ${span(p.timeoutMs)}` : code === 0 ? '' : `stopped with ${signal || `code ${code}`}${tail ? `: ${tail.split('\n').pop().slice(0, 200)}` : ''}`);
    });
  });
  child.unref();
  notify();
  return { started: true, startedAt: new Date(startedAt).toISOString(), done };
}

// ---- schedule -----------------------------------------------------------------------------------

// The local calendar day of a time, "YYYY-MM-DD".
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// The `schedule` ("HH:MM", local) on the day of `ms`, plus `days` days (`setDate`: a day that is 23 or 25 hours long is no problem).
function slot(ms, schedule, days = 0) {
  const [h, m] = schedule.split(':').map(Number);
  const d = new Date(ms);
  d.setDate(d.getDate() + days);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

// Is a scheduled run due, and when is the next one? A pure function of the clock, so a test can fix it. Times are ms.
// `lastGood`: the end of the last good run (a click run too). `failed`: the failed scheduled tries of today, `{ first, last }`.
// Due: now is at or after today's time and the last good run is before it. After a failed try the next one is `retry.everyMin`
// after the last failed one, and none follows the window of `retry.forMin` after the first failed one: then the next run is
// tomorrow. Answer: `run`, `next` (the time of the next run; when `run` is true, the time it became due) and `retryUntil` (the end
// of the window while a try is still to come, else null).
export function due({ now, schedule, lastGood, failed, retry }) {
  const today = slot(now, schedule), tomorrow = slot(now, schedule, 1);
  if (now < today) return { run: false, next: today, retryUntil: null };
  if (lastGood != null && lastGood >= today) return { run: false, next: tomorrow, retryUntil: null };
  if (!failed) return { run: true, next: today, retryUntil: null };
  const until = failed.first + retry.forMin * 60_000, tryAt = failed.last + retry.everyMin * 60_000;
  if (tryAt > until || now > until) return { run: false, next: tomorrow, retryUntil: null };
  return { run: now >= tryAt, next: tryAt, retryUntil: until };
}

// Today's scheduled tries as `due` wants them: only the tries of the day of `now`.
function planOf(p, s, now) {
  const t = s.today?.day === dayKey(now) ? s.today : null;
  const lastGood = Date.parse(s.lastGoodAt || s.runs.find((r) => r.ok)?.end || '') || null;
  const failed = t?.firstFailAt ? { first: Date.parse(t.firstFailAt), last: Date.parse(t.lastFailAt) } : null;
  return due({ now, schedule: p.schedule, lastGood, failed, retry: p.retry });
}

// What the pages show: the next planned run and the end of the retry window (ISO, or null). Nothing for a plugin that cannot
// run or runs now.
function planView(p, s, now = Date.now()) {
  if (p.state !== 'ok' || runningNow(p.name, now)) return { next: null, retryUntil: null };
  const d = planOf(p, s, now);
  return { next: new Date(d.next).toISOString(), retryUntil: d.retryUntil == null ? null : new Date(d.retryUntil).toISOString() };
}

// One look at every plugin: start each that is due. Called at the start of the server and on every poll tick; there is no long
// timer, because a timer drifts while the laptop sleeps. A plugin that runs, is broken or is not set up is skipped. A run of the
// old server that is still going holds the lock; the state file knows today's tries: a restart starts no second run.
export function scheduleTick(now = Date.now()) {
  const started = [];
  for (const p of listPlugins()) {
    if (p.state !== 'ok') continue;
    try {
      if (runningNow(p.name, now)) continue;
      if (!planOf(p, readState(p.name), now).run) continue;
      runPlugin(p.name, { by: 'schedule' });
      started.push(p.name);
    } catch (e) { console.error(`plugin ${p.name}: ${e.message}`); }
  }
  return started;
}

export function startSchedule(paused = () => false) {
  const tick = () => { if (!paused()) scheduleTick(); };
  tick();
  setInterval(tick, config.pollMs).unref();
}

// ---- view ---------------------------------------------------------------------------------------

// Recovery can publish a note and append a run. Read both only after checking the lock.
function pluginSnapshot(p) {
  const since = runningSince(p.name);
  return { since, state: readState(p.name), text: p.notePath ? readText(p.notePath) : '' };
}

// `GET /api/plugins`: every plugin with its state, title, note, running since, last run, the count of open `[ ]` lines, the next
// planned run (`next`), the end of the retry window (`retryUntil`), and the last change: `changedAt`, `seenAt`, `unseen` and
// `change` (counts of the lines of the last change, for the notification).
export function pluginsView() {
  return {
    plugins: listPlugins().map((p) => {
      const { since, state: s, text } = pluginSnapshot(p);
      return {
        name: p.name, title: p.title, state: p.state, why: p.why, note: p.note,
        runningSince: since, lastRun: s.runs[0] || null,
        open: openLines(text),
        changedAt: s.changedAt, seenAt: s.seenAt, unseen: isUnseen(s),
        change: s.changed ? { added: s.changed.added.length, removed: s.changed.removed.length } : null, ...planView(p, s),
      };
    }),
  };
}

// ---- pages --------------------------------------------------------------------------------------

const FILE_TYPES = { '.js': 'text/javascript', '.css': 'text/css' };

// A file at `root/rel`: `{ file, type, mtime }` on success, or `{ reason }` when it is refused. Only `.js` and `.css`, and
// the real file (after symlinks) must be of the same type as `rel` asks for, so a link cannot dress up another kind of
// file as this one. The reason is "a file name" (no usable `rel`), "must stay inside the plugin folder" (a `..`, a dot
// part, a backslash, or a symlink whose real path ends outside `root`), "was not found" (missing, or not a file) or
// "is really a different kind of file" (a symlink to a recognised type that is not the one `rel` asks for).
function resolveFile(root, rel) {
  if (typeof rel !== 'string' || !rel) return { reason: 'a file name' };
  const parts = rel.split('/');
  if (parts.some((s) => !s || s.startsWith('.') || /[\\\0]/.test(s))) return { reason: `must stay inside the plugin folder: ${rel}` };
  const type = FILE_TYPES[path.extname(rel).toLowerCase()];
  if (!type) return { reason: `was not found: ${rel}` };
  try {
    const top = fs.realpathSync(root), real = fs.realpathSync(path.join(root, ...parts)), st = fs.statSync(real);
    if (!st.isFile()) return { reason: `was not found: ${rel}` };
    if (!real.startsWith(top + path.sep)) return { reason: `must stay inside the plugin folder: ${rel}` };
    if (FILE_TYPES[path.extname(real).toLowerCase()] !== type) return { reason: `is really a different kind of file: ${rel}` };
    return { file: real, type, mtime: st.mtimeMs };
  } catch { return { reason: `was not found: ${rel}` }; }
}

// `{ file, type, mtime }`, or null when `resolveFile` refuses `rel`. Shared by `pluginFile` below (the active plugins
// folder, by name) and `npm run plugin:check` (`src/plugin-check.mjs`, a folder that may sit elsewhere): one rule for a
// candidate page and an installed one.
export function fileIn(root, rel) {
  const r = resolveFile(root, rel);
  return r.reason ? null : r;
}

// The reason `fileIn(root, rel)` would refuse `rel` (see `resolveFile`), or null when it resolves. Exported so
// `npm run plugin:check` (`src/plugin-check.mjs`) prints the specific reason instead of a second copy of the same test.
export function fileProblem(root, rel) {
  return resolveFile(root, rel).reason || null;
}

// A file of a plugin's own folder for the page: `fileIn`, rooted at its folder. No unknown plugin, no folder: null, and the
// caller says "not found" for all of them.
export function pluginFile(name, rel) {
  if (typeof name !== 'string' || !NAME.test(name)) return null;
  const dir = path.join(config.pluginsDir, name);
  return isDir(dir) ? fileIn(dir, rel) : null;
}

// The runs of the state with `tries`: for a scheduled run the scheduled tries of its day (the first run and its retries, the same on
// each of them), for a click run 1. The state keeps 10 runs only, so the count of today is the larger of that and `today.tries`.
function withTries(s) {
  const perDay = {};
  for (const r of s.runs) if (r.by === 'schedule') { const k = dayKey(Date.parse(r.start)); perDay[k] = (perDay[k] || 0) + 1; }
  if (s.today && perDay[s.today.day] !== undefined) perDay[s.today.day] = Math.max(perDay[s.today.day], s.today.tries);
  return s.runs.map((r) => ({ ...r, tries: r.by === 'schedule' ? perDay[dayKey(Date.parse(r.start))] : 1 }));
}

// `GET /api/plugin?name=`: what the page of one plugin draws from. `text` is the raw note ('' when there is none yet). `page` and
// `css` say what the page can load (`/plugin-files/<name>/…`); `v` changes when either file does, so the browser loads it again.
// A broken plugin has no page. Null for an unknown name.
export function pluginView(name) {
  const p = getPlugin(name);
  if (!p) return null;
  const { since, state: s, text } = pluginSnapshot(p);
  const builtin = p.page === 'builtin:tasks';
  const mod = builtin || p.state === 'broken' ? null : pluginFile(p.name, p.page);
  const css = builtin || p.state === 'broken' ? null : pluginFile(p.name, 'page.css');
  const runs = withTries(s);
  return {
    name: p.name, title: p.title, state: p.state, why: p.why, note: p.note, vault: config.vaultName,
    text,
    tasks: taskLines(text).map(line => {
      const [, , box, , body] = TASK.exec(line);
      return { line, box, words: wordsOf(body.replace(/\s+\^[\w-]+\s*$/, '')) };
    }),
    runningSince: since,
    lastGood: runs.find((r) => r.ok) || null, lastFailed: runs.find((r) => !r.ok) || null, runs, ...planView(p, s),
    changed: s.changed, changedAt: s.changedAt, unseen: isUnseen(s),
    page: p.state === 'broken' ? null : p.page, css: !!css, v: Math.max(mod?.mtime || 0, css?.mtime || 0),
  };
}
