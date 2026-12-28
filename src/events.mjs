import { existsSync, watch } from 'node:fs';
import path from 'node:path';
import { readdir, lstat } from 'node:fs/promises';
import { config } from './config.mjs';
import { sessionFiles } from './session-files.mjs';

// Push instead of polling: the server watches the session logs and the notes, and tells
// every open page "something changed". The page then reloads its data.
// Server-sent events do this with plain HTTP, so no library is needed.

const pages = new Set();
// In-process listeners (the MCP tool `wait`): called after the pages get the change, once per burst.
const listeners = new Set();
let timer = null;
let stale = false;

// Many file events arrive together (a log grows line by line): send one message for a burst.
export function notify() {
  stale = true;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    for (const res of pages) res.write('data: change\n\n');
    for (const fn of listeners) { try { fn(); } catch (e) { console.error(e.message); } }
  }, 600);
}

// `listen(fn)` returns the function that removes it; a caller must remove it when it is done.
export function listen(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const listenerCount = () => listeners.size;

// True once after a change: the next data request must read the logs again.
export function takeStale() {
  const was = stale;
  stale = false;
  return was;
}

export function subscribe(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(': connected\n\n');
  pages.add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => { clearInterval(beat); pages.delete(res); });
}

function watchDir(dir, accept, onFailure) {
  if (!dir) return; // no vault set: nothing to watch
  // A folder that is not there yet (no vault before setup, no Claude logs on a new machine) is no error: no log line.
  // The watcher starts at the next server start, so the page says a restart is needed after setup. Logs fall back to polling.
  if (!existsSync(dir)) return onFailure?.();
  const failed = (e) => {
    console.error(`cannot watch ${dir}: ${e.message}`);
    onFailure?.();
  };
  try {
    // Not persistent: a test that imports the model must be able to exit; the server stays up by its own listener.
    watch(dir, { recursive: true, persistent: false }, (event, name) => { if (name && accept(String(name))) notify(); }).on('error', failed);
  } catch (e) { failed(e); }
}

// Some file systems cannot provide recursive events. Keep SSE live for connected
// pages by checking the same file stamps used by the indexer in that case.
let logPoll = null;
function pollSessionLogs() {
  if (logPoll) return;
  const signature = () => [...sessionFiles()].map((s) => JSON.stringify([s.id, s.file, s.mtime, s.size])).sort().join('\n');
  let previous = signature();
  logPoll = setInterval(() => {
    if (!pages.size && !listeners.size) return;
    const current = signature();
    if (previous !== current) notify();
    previous = current;
  }, 3000);
  logPoll.unref();
}

const isLog = (name) => name.endsWith('.jsonl');
watchDir(config.claudeProjects, isLog, pollSessionLogs);

for (const dir of new Set([config.codexSessions, config.codexArchivedSessions])) {
  const isCodexChange = (name) => isLog(name) || /^\d{4}(?:\/\d{2}){0,2}$/.test(name);
  if (existsSync(dir)) watchDir(dir, isCodexChange, pollSessionLogs);
  else if (existsSync(path.dirname(dir))) {
    // Codex creates its archive and dated sessions on demand.
    const root = path.basename(dir);
    watchDir(path.dirname(dir), (name) => name === root ||
      (name.startsWith(root + path.sep) && isCodexChange(name.slice(root.length + 1))), pollSessionLogs);
  } else {
    pollSessionLogs();
  }
}
// Work that follows a change in the notes (for example a stage that moves by itself).
// It runs once the notes have been quiet for 2 seconds.
const followers = [];
let quiet = null;
export const onNotesChanged = (fn) => followers.push(fn);
// A vault that is not set or not there yet is no error: no watcher starts, and the page says a restart is needed after setup.
function notesChanged() {
  clearTimeout(quiet);
  quiet = setTimeout(() => { for (const fn of followers) { try { fn(); } catch (e) { console.error(e.message); } } }, 2000);
  return true;
}

let pollingNotes = false;
function pollNotes() {
  if (pollingNotes || !existsSync(config.vault)) return;
  pollingNotes = true;
  console.warn('Using periodic Markdown checks for automatic note updates.');
  let previous;
  let failed = false;
  async function check() {
    // Read metadata only. Never follow links out of the notes tree or compare a partial scan.
    const files = [];
    async function walk(dir) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const info = await lstat(file);
          files.push(JSON.stringify([file, info.ino, info.size, info.mtimeMs, info.ctimeMs]));
        }
      }
    }
    try {
      await walk(config.vault);
      const current = files.sort().join('\n');
      if (previous !== undefined && previous !== current) {
        notesChanged();
        notify();
      }
      previous = current;
      failed = false;
    } catch (error) {
      if (!failed) console.warn('Markdown check incomplete, retrying:', error.code);
      failed = true;
    }
    setTimeout(check, 3000).unref();
  }
  void check();
}

watchDir(config.vault, name => name.endsWith('.md') && !name.startsWith('.') && notesChanged(), pollNotes);
