import { issueReview } from './review-state.mjs';
import { featureId } from '../public/feature-id.js';
import fs from 'node:fs';
import { recheck } from './signals.mjs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { config, today } from './config.mjs';
import { canMove } from './workflow-config.mjs';
import { awaitsOwner, planningNext, planningNow, reviewFacts, reviewFolder, ROUND_RE, roundFile, scanVault, SKIP_QUEUE, NO_WRITE, INBOX, KIND_LINE, tasksOf, taskRepo, headerField } from './vault.mjs';
import { pluginOfNote, runningNow } from './plugins.mjs';
import { PR_URL } from './stagegit.mjs';
import { TASK, fenced, subLines, checkPriority, setPriority, setDoneDate, setWeek, setDue, checkWeek, checkDue, setWords, checkWords, setKey, setOwner, checkKey, ownerOf } from './markers.mjs';

// Every action is one small edit of a markdown note. A line is found by the full raw line the
// page sent (state character included), so an edit never lands on the wrong line when the note
// changed meanwhile: a changed line, or a line that is twice in the note, raises Conflict.

export class Conflict extends Error {}

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Does the disk of the vault ignore case (macOS, Windows by default)? Then `tasks/inbox.md` is `Tasks/Inbox.md`. On Linux
// they are two notes: folding case there would join two different files. Probed once per vault: the same path in other
// letters is the same folder or it is not. A path with no letters falls back to the platform.
const caselessBy = new Map();
export function caseless(dir = config.vault) {
  if (caselessBy.has(dir)) return caselessBy.get(dir);
  if (!dir) return process.platform === 'darwin' || process.platform === 'win32';
  const other = dir === dir.toUpperCase() ? dir.toLowerCase() : dir.toUpperCase();
  const byPlatform = process.platform === 'darwin' || process.platform === 'win32';
  if (other === dir) return byPlatform;
  let yes;
  try {
    const a = fs.statSync(dir);
    try {
      const b = fs.statSync(other);
      yes = a.ino === b.ino && a.dev === b.dev;
    } catch { yes = false; }
  } catch { return byPlatform; }
  caselessBy.set(dir, yes);
  return yes;
}

// One key per note file, for every check that two names are the same note (`staged`, `moveTask`, the bulk selection).
const foldPath = (full) => (caseless() ? full.toLowerCase() : full);
const noteKey = (rel) => foldPath(path.resolve(config.vault, String(rel || '')));

// While `staged` is a Map (note key -> { full, text }), edits stay in memory; `atomically` writes them all at the end.
// Keyed by `noteKey`, so a second spelling of a note edits the staged text, not a fresh copy that would overwrite it.
let staged = null;

function atomically(work) {
  if (staged) return work();
  staged = new Map();
  try {
    work();
    for (const { full, text } of staged.values()) fs.writeFileSync(full, text);
  } finally { staged = null; }
}

// A feature folder with only tickets has no home note. Its home note has a fixed place,
// `Plans/<repo>/<slug>.md` next to the folder; the first edit of it starts from this skeleton.
function homeSkeleton(rel, full) {
  if (!/^Plans\/[^/]+\/[^/]+\.md$/.test(String(rel)) || fs.existsSync(full)) return null;
  const folder = full.slice(0, -3);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return null;
  const title = path.basename(folder).replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return [`# ${title}`, '', '## Decisions', '', '## Open questions', '', '## Tasks', ''].join('\n');
}

// A plugin note (`note` of a `plugin.json`): no write while its run goes (the run renames a new note over it), and only the
// writes that pass `{ plugin: true }` (`task`: the state box) otherwise.
function edit(rel, change, { plugin = false, readOnly = false } = {}) {
  const full = path.resolve(config.vault, String(rel || ''));
  const inVault = path.relative(config.vault, full).split(path.sep).join('/');
  if (NO_WRITE.test(inVault)) throw new Error(`The tool does not write to ${inVault}: a script, an Obsidian view or the workflow rules own it.`);
  const owner = pluginOfNote(inVault);
  if (owner) {
    if (runningNow(owner.name)) throw new Error(`The ${owner.title} run is writing this note. Try again when it ends.`);
    if (!plugin) throw new Error(`In ${inVault} the tool only changes the state box of a task.`);
  }
  const key = foldPath(full);
  const held = staged?.get(key);
  const fresh = held ? null : homeSkeleton(rel, full);
  if (!full.startsWith(config.vault + path.sep) || !full.endsWith('.md') || (!fs.existsSync(full) && fresh == null && !held)) throw new Error('Not a note in the vault.');
  const lines = (held?.text ?? fresh ?? fs.readFileSync(full, 'utf8')).split('\n');
  change(lines);
  if (readOnly) return;
  if (staged) staged.set(key, { full: held?.full ?? full, text: lines.join('\n') }); else fs.writeFileSync(full, lines.join('\n'));
}

const LOOSE_NOTE = /^Plans\/[^/]+\/(?!project\.md$)[^/]+\.md$/i;

// Use the same workflowFor(repo) result as the current stage, including for a
// feature whose first home edit will create the note next to its folder.
function homeFeature(file, field) {
  const key = noteKey(file);
  const f = scanVault().features.find(item => {
    if (item.kind === 'project') return field === 'Closed' && noteKey(item.home) === key;
    return item.kind === 'feature' && ((item.home && noteKey(item.home) === key) ||
      (item.folder && noteKey(`${item.folder}.md`) === key));
  });
  if (f?.home && noteKey(f.home) !== key) throw new Conflict('The feature has another home note. Reload and try again.');
  return f;
}

function checkStage(f, text, { auto = false } = {}) {
  if (!f) return;

  if (f.workflowBlock && f.workflowErrors.includes(f.workflowBlock)) throw new Error(`Cannot set the stage because ${f.workflowBlock}.`);
  const word = text.toLowerCase();
  const to = f.stages.find((s) => [s.id, s.label, ...(s.aliases || [])]
    .some((name) => typeof name === 'string' && name.toLowerCase() === word));
  if (!to) throw new Error(`Unknown stage "${text}". Choose one of ${f.stages.map((s) => s.label).join(', ')}.`);
  if (f.workflowBlock) throw new Error(f.workflowBlock);
  if (auto === true) {
    if (f.moved?.to !== text || to.state !== 'current' || to.blockedBy) throw new Error('No automatic move to this stage.');
    return;
  }
  const from = f.stages.find((s) => s.state === 'current');
  if (!from) throw new Error('There is no current stage.');
  const move = canMove(f.stages, from.id, to.id);
  if (!move.ok) throw new Error(move.why);
}

const short = (s) => (s.length > 90 ? `${s.slice(0, 90)}…` : s);

// The one line equal to `line`, outside code blocks. Not found: it changed since the page loaded.
// Found twice: the edit could land on the wrong one.
function find(lines, line) {
  if (typeof line !== 'string' || !line.trim()) throw new Error('The page sent no line. Reload and try again.');
  const code = fenced(lines);
  const hits = lines.flatMap((l, n) => (!code[n] && l === line ? [n] : []));
  if (!hits.length) throw new Conflict(`This line changed since the page loaded: "${short(line.trim())}". Reload and try again.`);
  if (hits.length > 1) throw twice(line, hits.length);
  return hits[0];
}
// A line that is more than once in its note: no write and no start may pick one of them (`taskStart` in src/model.mjs).
export const twice = (line, n) => new Conflict(`This line is ${n} times in the note: "${short(line.trim())}". Change one of them in the note, then try again.`);

// A new or moved task line that the note has already (trimmed, at any indent, outside code blocks) would be the same task
// twice: every later write on either line would raise Conflict (`find`). `addTask` and `moveTask` refuse it.
function hasLine(lines, line) {
  const code = fenced(lines);
  return lines.some((l, n) => !code[n] && l.trim() === line.trim());
}
const sameLine = (line, where) => new Error(`${where} has this exact line already: "${short(line.trim())}". Change one of the two lines first.`);

// The task line equal to `line`.
function findTask(lines, line) {
  const i = find(lines, line);
  if (!TASK.test(lines[i])) throw new Error('This line is not a task.');
  return i;
}

// The task context shown by a start form, including research sessions that leave the box open.
export function taskLaunchContext(t) {
  return {
    file: t.file, line: t.line, state: t.state, blockedWhy: t.blockedWhy || null,
    repo: t.sub ? taskRepo(t) : null, doneWhen: (t.sub || []).filter((s) => s.key === 'done when').map((s) => s.value),
    research: t.research || null,
  };
}

// Check the original task and its launch context before a provider starts real work.
// `claim` is independent: only a build of a todo task changes its box after dispatch.
export function validateTaskClaim(claim, context = null) {
  try {
    const { file, line } = context ?? claim;
    if (typeof file !== 'string' || !file.trim()) throw new Conflict('The page sent no note. Reload and try again.');
    if (claim && (claim.file !== file || claim.line !== line)) throw new Conflict('The task claim changed. Reload and try again.');
    edit(file, (lines) => {
      findTask(lines, line);
      const task = tasksOf(lines.join('\n'), file).find((t) => t.line === line);
      if (claim && task.state !== 'todo') throw new Conflict('This task is no longer open to start. Reload and try again.');
      if (context && !isDeepStrictEqual(context, taskLaunchContext(task))) throw new Conflict('This task changed since the page loaded. Reload and try again.');
    }, { plugin: true, readOnly: true });
  } catch (error) {
    if (error instanceof Conflict) throw error;
    throw new Conflict(error.message);
  }
}
// The ticket statuses the tool writes. `close` adds a reason in brackets.
const STATUS = /^(ready-for-agent|needs-human|done|cancelled)( \([^()]{1,100}\))?$/;
const headEnd = (lines, code) => { const i = lines.findIndex((l, n) => !code[n] && /^## /.test(l)); return i < 0 ? lines.length : i; };


// The folders a `repo:` line may name: the folders under the projects folder, but no git worktree
// (its `.git` is a file), and `none`. An old value like `a, b` stays in the note as written, but the tool writes only these.
export function repoFolders() {
  let names = [];
  try { names = fs.readdirSync(config.projectsDir, { withFileTypes: true }); } catch { return []; }
  return names.filter((d) => d.isDirectory() && !d.name.startsWith('.') && !fs.lstatSync(path.join(config.projectsDir, d.name, '.git'), { throwIfNoEntry: false })?.isFile()).map((d) => d.name).sort();
}
function checkRepo(v) {
  const repo = oneLine(v);
  if (repo !== 'none' && !repoFolders().includes(repo)) throw new Error(`"${short(repo)}" is not a folder under the projects folder. Choose one of them, or none.`);
  return repo;
}
// A feature or project of a repo with no folder under the projects folder (a vault-only one, e.g. `Plans/leadership/`):
// its home note may still name that repo, as the feature-page form does.
const homeOfRepo = (file, repo) => scanVault().features.some((f) => f.home === file && f.repo === oneLine(repo));
// The `repo` value of a task in this note, for every write that sets it (`addTask`, `owner`, `sub`).
const checkRepoIn = (file, repo) => (homeOfRepo(file, repo) ? oneLine(repo) : checkRepo(repo));

// The sub-lines a person edits. `done when` and `repo` are what an agent task needs; `context` is free text.
const SUB_KEYS = ['done when', 'repo', 'context'];
// With two `repo:` lines the readers use the last one (`taskRepo`), so a write changes that one; other keys: the first.
const subAt = (lines, i, key) => {
  const at = subLines(lines, i).filter((n) => new RegExp(`^\\s+[-*] ${key}:`).test(lines[n]));
  return key === 'repo' ? at[at.length - 1] : at[0];
};
// Set the sub-line `key: value` of the task at line i: change the one it has, or add it after its last sub-line.
function setSub(lines, i, key, value) {
  const at = subAt(lines, i, key);
  if (at != null) { lines[at] = lines[at].replace(new RegExp(`${key}:.*$`), () => `${key}: ${value}`); return; }
  const subs = subLines(lines, i);
  lines.splice((subs.length ? subs[subs.length - 1] : i) + 1, 0, `${lines[i].match(/^\s*/)[0]}  - ${key}: ${value}`);
}
const indent = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;
// The line after the last top-level task line (the task line with the least indent) outside code blocks, past its
// sub-lines and child tasks: they are the lines right after it that are indented deeper. { at, indent } (the new line takes that indent), or null when the note has no task line.
function afterLastTask(lines, code) {
  const tasks = lines.flatMap((l, n) => (!code[n] && TASK.test(l) ? [n] : []));
  if (!tasks.length) return null;
  const top = Math.min(...tasks.map((n) => indent(lines[n])));
  const last = tasks.filter((n) => indent(lines[n]) === top).pop();
  let at = last + 1;
  while (at < lines.length && lines[at].trim() && indent(lines[at]) > top) at++;
  return { at, indent: lines[last].match(/^\s*/)[0] };
}
// Put the lines of one new task (the task line and its sub-lines, with no indent) where a new task goes: the end of
// `## Tasks`; a note with no such heading takes it after its last top-level task line and that task's sub-lines and
// child tasks; only a note with no task line gets a `## Tasks` heading at its end. Used by `addTask` and `moveTask`.
// Returns the task line as written.
function placeBlock(lines, block) {
  const code = fenced(lines);
  const h = lines.findIndex((l, n) => !code[n] && /^##+ +tasks\s*$/i.test(l));
  if (h < 0) {
    const after = afterLastTask(lines, code);
    if (!after) {
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
      lines.push('', '## Tasks', '', ...block, '');
      return block[0];
    }
    lines.splice(after.at, 0, ...block.map((l) => after.indent + l));
    return after.indent + block[0];
  }
  let end = lines.findIndex((l, n) => n > h && !code[n] && /^## /.test(l));
  if (end < 0) end = lines.length;
  while (end > h + 1 && lines[end - 1].trim() === '') end--;
  lines.splice(end, 0, ...(end === h + 1 ? [''] : []), ...block);
  return block[0];
}
// The owner tag of the task equal to `line`. `strict`: an agent task must have a `repo:` and a `done when:`, given or already
// there (one task). Not strict (a bulk edit): none needed; the board then says "agent cannot start" until they are added.
function setOwnerAt(lines, line, to, given, strict) {
  const i = findTask(lines, line);
  const m = lines[i].match(TASK);
  notDone(lines[i], 'owner');
  if (to === 'ai' && strict) {
    for (const key of ['repo', 'done when']) {
      if (!given[key] && subAt(lines, i, key) == null) throw new Error(`An agent task needs ${key === 'repo' ? 'a repo' : '"done when"'}${key === 'repo' ? ': a folder under the projects folder, or none' : ': how the agent knows it is finished'}.`);
    }
  }
  const now = lines[i] = `${m[1]}${m[2]}${m[3]}${setOwner(m[4], to)}`;
  if (to === 'ai') for (const key of ['repo', 'done when']) if (given[key]) setSub(lines, i, key, given[key]);
  return now;
}
const notDone = (line, what) => { if (/[xX]/.test(line.match(TASK)[2])) throw new Error(`A done task keeps its ${what}. It is the record of finished work.`); };

// Set the box and the ✅ date of the task at line i. A new state removes its `blocked:` sub-lines, except cancelled: a dropped
// task keeps its reason, the record of why it was dropped. Returns the new raw line. Used by `task`, `finish` and `dropComment`.
const BOX = { done: 'x', doing: '/', todo: ' ', cancelled: '-' };
function setState(lines, i, to) {
  const m = lines[i].match(TASK);
  const now = lines[i] = `${m[1]}${BOX[to]}${m[3]}${setDoneDate(m[4], to, today())}`;
  if (to !== 'cancelled') for (const n of subLines(lines, i).reverse()) if (/^\s+[-*] blocked:/.test(lines[n])) lines.splice(n, 1);
  return now;
}
// The reason of a `blocked:` sub-line.
function reasonOf(reason, what) {
  const why = oneLine(reason);
  if (!why) throw new Error(`Write why ${what}.`);
  if (why.length > 300) throw new Error('The reason is too long: 300 characters at most.');
  return why;
}
// Set `blocked: <why>` right under the task at line i: change the one it has, or insert it.
function setBlocked(lines, i, why) {
  const sub = subLines(lines, i).find((n) => /^\s+[-*] blocked:/.test(lines[n]));
  if (sub != null) lines[sub] = lines[sub].replace(/blocked:.*$/, () => `blocked: ${why}`);
  else lines.splice(i + 1, 0, `${lines[i].match(/^\s*/)[0]}  - blocked: ${why}`);
}
// A review comment lives in a round note of a feature.
const ROUND_NOTE = /(^|\/)reviews\/round-\d+\.md$/i;

const BULK_OPS = ['task', 'week', 'owner', 'priority'];

const actions = {
  // Tick, untick or start a task line. Done gets the Tasks-plugin date mark.
  task({ file, line, to }) {
    if (!Object.hasOwn(BOX, to)) throw new Error('Unknown task state.');
    let now;
    edit(file, (lines) => { now = setState(lines, findTask(lines, line), to); }, { plugin: true });
    return { line: now };
  },

  // Done with its result: the box `[x]`, the ✅ date and the sub-line `result: <what was done>` in one write. `sub` cannot do it
  // (it has no `result` and refuses a done task), and two writes could stop half way.
  finish({ file, line, result }) {
    const text = oneLine(result);
    if (!text) throw new Error('Write the result: what was done.');
    if (text.length > 500) throw new Error('The result is too long: 500 characters at most.');
    let now, sub;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      if (/[xX]/.test(lines[i].match(TASK)[2])) throw new Error('The task is done already. A done task keeps its result: it is the record of finished work.');
      now = setState(lines, i, 'done');
      setSub(lines, i, 'result', text);
      sub = lines[subAt(lines, i, 'result')];
    });
    return { line: now, sub };
  },

  // Drop a review comment: the box `[-]` and the sub-line `blocked: <reason>` in one write (the page does it in
  // two: `block`, then `task` cancelled). "Open again" (`task` todo) removes the reason. A fixed comment is the record of a fix.
  dropComment({ file, line, reason }) {
    const why = reasonOf(reason, 'the comment is dropped');
    if (!ROUND_NOTE.test(String(file))) throw new Error('This is not a review comment: it is not in a reviews/round-N.md note of a feature.');
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const box = lines[i].match(TASK)[2];
      if (/[xX]/.test(box)) throw new Error('A fixed comment is the record of a fix. It is not dropped.');
      if (box === '-') throw new Error('This comment is dropped already.');
      now = setState(lines, i, 'cancelled');
      setBlocked(lines, i, why);
    });
    return { line: now };
  },

  // Block a task, for any owner: the box goes back to `[ ]` and the sub-line `blocked: <reason>`
  // says why. A new state (`task`) removes the sub-line, except cancelled. A done task is the record of finished work.
  block({ file, line, reason }) {
    const why = reasonOf(reason, 'the task is blocked');
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const m = lines[i].match(TASK);
      if (/[xX]/.test(m[2])) throw new Error('A done task cannot be blocked. It is the record of finished work.');
      lines[i] = now = `${m[1]} ${m[3]}${setDoneDate(m[4], 'todo', today())}`;
      setBlocked(lines, i, why);
    });
    return { line: now };
  },

  // The week tag of the task: `now`, `next` or `none`.
  week({ file, line, to }) {
    checkWeek(to);
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const m = lines[i].match(TASK);
      lines[i] = now = `${m[1]}${m[2]}${m[3]}${setWeek(m[4], to)}`;
    });
    return { line: now };
  },

  // The 📅 due date of the task: a day (YYYY-MM-DD), or '' to clear it.
  due({ file, line, to }) {
    checkDue(to);
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const m = lines[i].match(TASK);
      lines[i] = now = `${m[1]}${m[2]}${m[3]}${setDue(m[4], to)}`;
    });
    return { line: now };
  },

  // Change the words of a task. Every marker, the key, the `ctx` part and every other token stay as written.
  // Not while the task is in progress; `src/server.mjs` also refuses it while a session or the running queue has it.
  text({ file, line, text }) {
    checkWords(text);
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const m = lines[i].match(TASK);
      notDone(lines[i], 'words');
      if (m[2] === '/') throw new Error('The task is in progress: change its text after it stops.');
      lines[i] = now = `${m[1]}${m[2]}${m[3]}${setWords(m[4], text)}`;
    });
    return { line: now };
  },

  // The leading key: `none`, `DEV`, `FIX` or a key of the `ticketKey` setting.
  taskKey({ file, line, to }) {
    checkKey(to);
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const m = lines[i].match(TASK);
      notDone(lines[i], 'key');
      lines[i] = now = `${m[1]}${m[2]}${m[3]}${setKey(m[4], to)}`;
    });
    return { line: now };
  },

  // Who does the task. `ai` needs a `repo:` and a `done when:` sub-line: given here, or already in the note.
  // The tag and both sub-lines are one write.
  owner({ file, line, to, repo, doneWhen }) {
    if (to !== 'me' && to !== 'ai') throw new Error('Choose who does the task.');
    const given = { repo: oneLine(repo), 'done when': oneLine(doneWhen) };
    if (given.repo) given.repo = checkRepoIn(file, given.repo);
    let now;
    edit(file, (lines) => { now = setOwnerAt(lines, line, to, given, true); });
    return { line: now };
  },

  // A sub-line `done when:`, `repo:` or `context:` of a task: set it, or remove it with ''.
  // `repo` is a folder under the projects folder, `none`, or in a home note the repo of its feature or project.
  sub({ file, line, key, value }) {
    if (!SUB_KEYS.includes(key)) throw new Error('This sub-line cannot be edited from here.');
    const text = oneLine(value);
    if (text.length > 500) throw new Error('The text is too long: 500 characters at most.');
    if (text && key === 'repo') checkRepoIn(file, text);
    let sub;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      notDone(lines[i], `${key} line`);
      const at = subAt(lines, i, key);
      if (!text) {
        if (at == null) throw new Conflict('The note changed since this page loaded. Reload and try again.');
        lines.splice(at, 1);
      } else setSub(lines, i, key, text);
      sub = text ? lines[subAt(lines, i, key)] : null;
    });
    return { line, sub };
  },

  // Remove a task line and its sub-lines from the note. A done task stays: it is the record
  // of finished work (workflow rule R4).
  deleteTask({ file, line }) {
    edit(file, (lines) => {
      const i = findTask(lines, line);
      if (/[xX]/.test(lines[i].match(TASK)[2])) throw new Error('A done task is never deleted. It is the record of finished work.');
      lines.splice(i, 1 + subLines(lines, i).length);
    });
  },

  // Move a task line and its sub-lines to another note, where a new task goes (`placeBlock`). Two notes, one write:
  // both are checked first, then both files are written (`atomically`); one refusal writes nothing.
  // A done task stays (the record of finished work) and a task with child tasks stays (move the children first).
  // `src/server.mjs` also refuses it while a session or a running queue has the task: its place there is the old file and words.
  moveTask({ file, line, to }) {
    if (typeof to !== 'string' || !to.trim()) throw new Error('Choose the note to move the task to.');
    if (noteKey(to) === noteKey(file)) throw new Error('The task is in this note already. Choose another note.');
    const target = path.relative(config.vault, path.resolve(config.vault, to)).split(path.sep).join('/');
    if (SKIP_QUEUE.test(target)) throw new Error(`The board does not read ${target}: a task there would vanish. Choose another note.`);
    let block, now;
    atomically(() => {
      edit(file, (lines) => {
        const i = findTask(lines, line);
        notDone(lines[i], 'note');
        // Outside the Inbox the board lists only tasks with an owner (`ownerOf`, the parser's rule): an untagged one would vanish.
        if (target.toLowerCase() !== INBOX.toLowerCase() && !ownerOf(lines[i].match(TASK)[4])) throw new Error('The task has no owner. Choose who does it first: outside the Inbox the board lists only tasks with #me or #ai.');
        const subs = subLines(lines, i);
        const at = i + 1 + subs.length;
        if (at < lines.length && TASK.test(lines[at]) && indent(lines[at]) > indent(lines[i])) throw new Error('The task has child tasks. Move the children first, or move them out of it.');
        const lead = lines[i].match(/^\s*/)[0];
        block = lines.slice(i, at).map((l) => (l.startsWith(lead) ? l.slice(lead.length) : l.trimStart()));
        lines.splice(i, 1 + subs.length);
      });
      edit(to, (lines) => {
        // `placeBlock` may write the line with the indent of that note, so the check ignores the indent.
        if (hasLine(lines, block[0])) throw sameLine(block[0], 'The other note');
        now = placeBlock(lines, block);
      });
    });
    return { file: to, line: now };
  },

  // One edit over many task lines of any notes, all or nothing (`atomically`, like `close`). See docs/writes.md (`bulk`).
  bulk({ op, to, items }) {
    if (!BULK_OPS.includes(op)) throw new Error('This edit cannot be done on many tasks at once.');
    if (!Array.isArray(items) || !items.length) throw new Error('Select at least one task.');
    if (items.length > 200) throw new Error('At most 200 tasks at once.');
    const seen = new Set();
    for (const it of items) {
      if (typeof it?.file !== 'string' || typeof it?.line !== 'string') throw new Error('The page sent a task with no note or line. Reload and try again.');
      const id = `${noteKey(it.file)}\n${it.line}`;
      if (seen.has(id)) throw new Conflict(`This task is twice in the selection: "${short(it.line.trim())}".`);
      seen.add(id);
    }
    if (op === 'owner' && to !== 'me' && to !== 'ai') throw new Error('Choose who does the tasks.');
    if (op === 'task' && !['done', 'doing', 'todo', 'cancelled'].includes(to)) throw new Error('Unknown task state.');
    if (op === 'week') checkWeek(to);
    if (op === 'priority') checkPriority(to);
    atomically(() => {
      for (const { file, line } of items) {
        if (op === 'owner') edit(file, (lines) => setOwnerAt(lines, line, to, {}, false));
        else actions[op]({ file, line, to });
      }
    });
    return { count: items.length };
  },

  // Close a feature: deal with its unfinished tasks and tickets, then write a Closed line.
  //   tasks: 'cancel' marks them `[-]`, 'delete' removes their lines, 'keep' leaves them
  // An item is { file, line }. Open tickets get `**Status:** cancelled` unless tasks is 'keep'. A ticket is { file, was }:
  // `was` is the status the page showed; a ticket that says something else now raises Conflict.
  close({ file, tasks, items = [], tickets = [] }) {
    if (!['cancel', 'delete', 'keep'].includes(tasks)) throw new Error('Choose what to do with the unfinished tasks.');
    if (!Array.isArray(items) || !Array.isArray(tickets)) throw new Error('The page sent no list of open work. Reload and try again.');
    // All or nothing: a stale line raises Conflict before any file is written.
    atomically(() => {
      if (tasks !== 'keep') {
        for (const it of items) actions[tasks === 'delete' ? 'deleteTask' : 'task']({ file: it?.file, line: it?.line, to: 'cancelled' });
        for (const t of tickets) actions.status({ file: t?.file, status: `cancelled (feature closed ${today()})`, expect: t.was ?? '' });
      }
      actions.key({ file, key: 'Closed', value: today() });
    });
  },

  // The priority mark of the Tasks plugin: high ⏫ (first in its queue), medium 🔼, or none.
  // It replaces every other priority mark, also 🔺 🔽 ⏬.
  priority({ file, line, to }) {
    checkPriority(to);
    let now;
    edit(file, (lines) => {
      const i = findTask(lines, line);
      const m = lines[i].match(TASK);
      lines[i] = now = `${m[1]}${m[2]}${m[3]}${setPriority(m[4], to)}`;
    });
    return { line: now };
  },

  // Research before building: set or remove the mark that asks for a research session first.
  // A task or review comment (`line` = its raw line) gets the sub-line `research: first`; a ticket
  // (no `line`) gets the line `**Research:** first`. Only a `first` mark can be removed: a `done`
  // mark is the record that the research ran.
  research({ file, line, to }) {
    if (to !== 'first' && to !== 'none') throw new Error('Unknown research mark.');
    edit(file, (lines) => {
      if (line) {
        const i = findTask(lines, line);
        const sub = subLines(lines, i).find((n) => /^\s+[-*] research:/.test(lines[n]));
        if (to === 'first') {
          if (sub != null) throw new Error(/research:\s*first\s*$/.test(lines[sub]) ? 'This item is already marked research first.' : 'This item already had its research.');
          lines.splice(i + 1, 0, `${lines[i].match(/^\s*/)[0]}  - research: first`);
        } else {
          if (sub == null || !/research:\s*first\s*$/.test(lines[sub])) throw new Conflict('The note changed since this page loaded. Reload and try again.');
          lines.splice(sub, 1);
        }
        return;
      }
      const i = lines.findIndex((l) => /^\*\*Research:\*\*/i.test(l));
      if (to === 'first') {
        if (i >= 0) throw new Error(/first\s*$/i.test(lines[i]) ? 'This ticket is already marked research first.' : 'This ticket already had its research.');
        const at = lines.findIndex((l) => /^\*\*Status:\*\*/i.test(l));
        if (at >= 0) lines.splice(at + 1, 0, '**Research:** first');
        else lines.splice(lines.findIndex((l) => /^# /.test(l)) + 1, 0, '', '**Research:** first');
      } else {
        if (i < 0 || !/first\s*$/i.test(lines[i])) throw new Conflict('A ticket changed since this page loaded. Reload and try again.');
        lines.splice(i, lines[i + 1]?.trim() === '' && lines[i - 1]?.trim() === '' ? 2 : 1);
      }
    });
  },

  // My answer to a question of a research session: a new `answer:` line under the question line,
  // which is found by its full text. Under a task or comment (`line`), only its own sub-lines are searched.
  researchAnswer({ file, line, question, answer }) {
    const words = oneLine(answer);
    if (!words) throw new Error('The answer is empty.');
    const q = oneLine(question);
    if (!q) throw new Error('The page sent no question. Reload and try again.');
    let written;
    edit(file, (lines) => {
      const isQ = (n) => lines[n].match(/^\s*[-*] question: (.+)$/)?.[1].trim() === q;
      const code = fenced(lines);
      const hits = (line ? subLines(lines, findTask(lines, line)) : lines.map((l, n) => n)).filter((n) => !code[n] && isQ(n));
      if (!hits.length) throw new Conflict('The note changed since this page loaded. Reload and try again.');
      if (hits.length > 1) throw new Conflict(`This question is ${hits.length} times in the note: "${short(q)}". Change one of them in the note, then try again.`);
      const at = hits[0];
      const indent = lines[at].match(/^\s*/)[0];
      const next = lines[at + 1] || '';
      if (next.startsWith(indent + ' ') && /^\s+[-*] answer:/.test(next)) throw new Error('This question already has an answer. Change it in the note.');
      lines.splice(at + 1, 0, written = `${indent}  - answer: ${words}`);
    });
    return { line: written };
  },

  // Strike the question and write the answer after it, as the notes already do by hand.
  // `line` is the question's raw list line.
  answer({ file, line, answer }) {
    const text = oneLine(answer);
    if (!text) throw new Error('The answer is empty.');
    edit(file, (lines) => {
      const item = /^(\s*(?:[-*]|\d+\.) (?:\[.\] )?)(.+)$/;
      const i = find(lines, line);
      const m = lines[i].match(item);
      if (!m) throw new Error('This line is not a question.');
      lines[i] = `${m[1]}~~${m[2].trim()}~~ Answered ${today()}: ${text}`;
    });
  },

  // A new task line in Tasks-plugin format. The key, week, priority and due date come from the caller; no key is added here.
  // Place: the end of `## Tasks`; a note with no such heading takes it after its last top-level task line and that task's
  // sub-lines and child tasks; only a note with no task line gets a `## Tasks` heading at its end.
  // An agent task also gets the two sub-lines an agent needs: where, and when it is done.
  addTask({ file, text, owner, key = 'none', week = 'none', priority = 'none', due = '', doneWhen, repo }) {
    if (owner !== 'ai' && owner !== 'me') throw new Error('Choose who does the task.');
    const words = checkWords(text);
    checkKey(key); checkWeek(week); checkPriority(priority); checkDue(due);
    if (owner === 'ai' && !oneLine(doneWhen)) throw new Error('An agent task needs "done when": how the agent knows it is finished.');
    if (owner === 'ai') checkRepoIn(file, repo);
    if (oneLine(doneWhen).length > 500) throw new Error('"Done when" is too long: 500 characters at most.');
    let body = `#${owner} ${key === 'none' ? '' : `[${key}] `}${words}`;
    body = setDue(setPriority(setWeek(body, week), priority), due);
    const block = [`- [ ] ${body}`];
    if (owner === 'ai') block.push(`  - repo: ${oneLine(repo)}`, `  - done when: ${oneLine(doneWhen)}`);
    let line;
    edit(file, (lines) => {
      if (hasLine(lines, block[0])) throw sameLine(block[0], 'The note');
      line = placeBlock(lines, block);
    });
    return { file, line };
  },

  // A new review round: the one write that makes a file. `reviews/round-N.md` gets the next
  // number and is never overwritten. `expect` is the number the page showed: if another round
  // was saved meanwhile, the page is old.
  // `pr`: the PR links a round read from a PR ("Read PR comments") came from; written as `**PR:** <url> …`
  // under the date, so its fix sessions push to that PR.
  round({ folder, title, comments = [], expect, pr, clean = false, state }) {
    const prs = pr == null ? [] : (Array.isArray(pr) ? pr : [pr]).map(oneLine);
    if (prs.some((u) => !new RegExp(`^${PR_URL.source}$`).test(u))) throw new Error('A PR link must be a GitHub pull request URL.');
    const feature = scanVault().features.find(f => (f.folder || 'Plans/' + f.key) === folder);
    const rel = feature && reviewFolder(feature);
    if (!rel || folder !== rel) throw new Error('This folder is not a feature folder.');
    const dir = path.join(config.vault, rel);
    if (typeof clean !== 'boolean' || !Array.isArray(comments)) throw new Error('Invalid review form.');
    const reviews = path.join(dir, 'reviews');
    const latest = () => fs.existsSync(reviews) ? Math.max(0, ...fs.readdirSync(reviews).map(name => Number(name.match(ROUND_RE)?.[1] || 0))) : 0;
    const n = latest() + 1;
    const conflict = () => {
      const last = latest();
      return Object.assign(new Conflict(`Another round was saved. Latest round ${last} for ${feature.key}. Reload and try again.`),
        { roundKey: feature.key, nextRound: last + 1 });
    };
    if (expect != null && Number(expect) !== n) throw conflict();
    if (!feature.folder && expect == null) throw new Error('Specify the expected round number.');
    if (clean) {
      if (comments.length || prs.length || !Number.isSafeInteger(expect)) throw new Error('Confirm a manual review with no comments and the expected round number.');
      if (feature.rounds.some(r => r.done !== r.total)) throw new Error('Resolve open comments first.');
      if (!reviewFacts(feature).built || feature.kv.some(k => /^closed$/i.test(k.key) && k.value)) throw new Error('Finish the work on an open feature first.');
    }
    // A comment must not become an agent task or a list of its own.
    const lines = comments.map((c) => oneLine(c).replace(/^(?:[-*]|\d+[.)])\s+(?:\[.\]\s+)?/, '').replace(/#(ai|me)\b/g, '$1')).filter(Boolean);
    if (!clean && !lines.length) throw new Error('Write at least one comment.');
    if (lines.length > 50) throw new Error('A round holds at most 50 comments. Split it in two rounds.');
    if (state != null) {
      if (prs.length || expect !== n) throw new Conflict('Reload the review before saving.');
      issueReview(feature, n, state);
    }
    const body = [`# Review round ${n} — ${oneLine(title) || path.basename(dir)}`, '', `**Round:** ${n}`, `**Date:** ${today()}`, ...(clean ? ['**Review:** No findings'] : []),
      ...(state || clean ? [`**Code state:** ${state || 'unknown'}`] : []), ...(prs.length ? [`**PR:** ${prs.join(' ')}`] : []), '', '## Comments', '', ...lines.map((l) => `- [ ] ${l}`), ''];
    try {
      if (!feature.folder) fs.mkdirSync(dir);
      if (!fs.existsSync(reviews)) fs.mkdirSync(reviews);
      fs.writeFileSync(path.join(config.vault, roundFile(rel, n)), body.join('\n'), { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST' && reviewFolder(feature) && latest() >= n) throw conflict();
      throw e;
    }
  },

  decision({ file, text, why }) {
    if (!oneLine(text)) throw new Error('The decision is empty.');
    const line = `- ${today()} ${oneLine(text)}${oneLine(why) ? ` — why: ${oneLine(why)}` : ''}`;
    let block = [line];
    edit(file, (lines) => {
      const h = lines.findIndex((l) => /^##+ +decisions/i.test(l));
      if (h < 0) { block = ['## Decisions', '', line]; lines.push('', ...block); return; }
      lines.splice(lines[h + 1]?.trim() === '' ? h + 2 : h + 1, 0, line);
    });
    return { line, block: block.join('\n') };
  },

  // A line under `## Worktrees`: where the feature works in one repo. The heading is made before
  // `## Open questions` when missing. One line per repo.
  worktree({ file, repo, folder, branch }) {
    const [r, d, b] = [repo, folder, branch].map(oneLine);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(r) || !d || !/^\S+$/.test(b)) throw new Error('A worktree line needs a repo, a folder and a branch.');
    const line = `- ${r}: ${d} — branch ${b}`;
    edit(file, (lines) => {
      const h = lines.findIndex((l) => /^##+ +worktrees\s*$/i.test(l));
      if (h < 0) {
        const at = lines.findIndex((l) => /^## +open questions/i.test(l));
        if (at < 0) {
          while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
          lines.push('', '## Worktrees', '', line, '');
          return;
        }
        lines.splice(at, 0, '## Worktrees', '', line, '');
        return;
      }
      let end = lines.findIndex((l, n) => n > h && /^## /.test(l));
      if (end < 0) end = lines.length;
      if (lines.slice(h + 1, end).some((l) => l.startsWith(`- ${r}: `))) throw new Error(`The note already lists a worktree of ${r}.`);
      while (end > h + 1 && lines[end - 1].trim() === '') end--;
      lines.splice(end, 0, ...(end === h + 1 ? [''] : []), line);
    });
  },

  // Remove one line under `## Worktrees`, found by its full text. Nothing else is touched; the heading stays.
  unworktree({ file, line }) {
    const text = oneLine(line);
    edit(file, (lines) => {
      const h = lines.findIndex((l) => /^##+ +worktrees\s*$/i.test(l));
      let end = h < 0 ? -1 : lines.findIndex((l, n) => n > h && /^## /.test(l));
      if (h >= 0 && end < 0) end = lines.length;
      const i = h < 0 || !text ? -1 : lines.findIndex((l, n) => n > h && n < end && oneLine(l) === text);
      if (i < 0) throw new Conflict('The note changed since this page loaded. Reload and try again.');
      lines.splice(i, 1);
    });
  },

  // Set, change or remove a `**Key:** value` line above the first section (Stage, Now, Next).
  key({ file, key, value }, options) {
    if (typeof key !== 'string' || !/^(Stage|Now|Next|Closed|Rechecked)$/.test(key)) throw new Error('This line cannot be edited from here.');
    const text = oneLine(value);
    if (key === 'Rechecked' && !recheck(text)) throw new Error('Provide the completed UTC timestamp, pass and a description of the successful feature recheck.');
    if (key === 'Closed' && text && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error('The Closed line holds a date: YYYY-MM-DD.');
    edit(file, (lines) => {
      if (key === 'Stage' || key === 'Closed') {
        const f = options?.feature ?? homeFeature(file, key);
        if (key === 'Stage' && text) checkStage(f, text, options);
        if (key === 'Closed' && text && f?.closeBlock) throw new Error(f.closeBlock);
      }
      const code = fenced(lines);
      const end = headEnd(lines, code);
      const i = lines.findIndex((l, n) => n < end && !code[n] && headerField(l)?.key.toLowerCase() === key.toLowerCase());
      // edit splits on LF. Keep the original terminator on replacement.
      const cr = lines[i]?.endsWith('\r') ? '\r' : '';
      if (key === 'Rechecked' && i >= 0) {
        const old = lines[i].replace(/\r$/, '').match(/^\*\*Rechecked:\*\* (.+)$/i);
        if (!old || !recheck(old[1]) || old[1].slice(0, 24) >= text.slice(0, 24)) throw new Conflict('Check the existing recheck before recording another result.');
      }
      if (i >= 0 && text) lines[i] = `**${key}:** ${text}${cr}`;
      else if (i >= 0 && key === 'Stage' && LOOSE_NOTE.test(String(file)) && !lines.slice(0, end).some((l, n) => !code[n] && KIND_LINE.test(l))) {
        // A loose plan note is a feature by its Stage line or its Kind line: removing the first keeps it a feature.
        lines[i] = '**Kind:** feature' + cr;
      } else if (i >= 0) lines.splice(i, i + 2 < lines.length && !lines[i + 1].trim() ? 2 : 1);
      else if (text) {
        let after = -1;
        for (let n = 0; n < end; n++) if (!code[n] && (/^\*\*[^*]+\*\*/.test(lines[n]) || /^# /.test(lines[n]))) after = n;
        const suffix = lines[0].endsWith('\r') ? '\r' : '';
        const atEnd = after === lines.length - 1;
        if (atEnd) lines[after] += suffix;
        lines.splice(after + 1, 0, suffix, `**${key}:** ${text}` + (atEnd ? '' : suffix));
      }
    });
  },

  // `expect`: the status the caller saw, '' for no line. Another value raises Conflict.
  status({ file, status, expect }, { fromMcp = false } = {}) {
    const text = oneLine(status);
    if (!STATUS.test(text)) throw new Error('Unknown ticket status.');
    if (typeof expect !== 'string') throw new Error('The page did not say which status it showed. Reload and try again.');
    edit(file, (lines) => {
      const i = lines.findIndex((l) => /^\*\*Status:\*\*/i.test(l));
      if ((i < 0 ? '' : lines[i].replace(/^\*\*Status:\*\*\s*/i, '').trim()) !== expect.trim()) {
        throw new Conflict('A ticket changed since this page loaded. Reload and try again.');
      }
      if (fromMcp && awaitsOwner(expect.trim())) {
        throw new Error('Only the owner can change a held ticket. Use Set status on the Work tab.');
      }
      if (i >= 0) lines[i] = `**Status:** ${text}`;
      else lines.splice(lines.findIndex((l) => /^# /.test(l)) + 1, 0, '', `**Status:** ${text}`);
    });
    return { line: `**Status:** ${text}` };
  },
};

// A new feature starts as one plan note, `Plans/<repo>/<slug>.md` (place P7 of the workflow).
// The Kind line makes the tool show it as a feature; it has no Stage line, so the stage is computed. `/to-spec` and `/to-tickets` later add
// the folder `Plans/<repo>/<slug>/` next to it; the note stays the home note.
export { slugOf } from '../public/feature-id.js';

actions.newFeature = ({ repo, title, problem, goal, slug: requested }) => {
  const name = oneLine(title);
  const folder = oneLine(repo);
  if (!name) throw new Error('Give the feature a name.');
  const slug = featureId(name, requested);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(folder)) throw new Error('Choose the repo the feature belongs to: a folder name, letters, digits, dots and dashes only.');
  // External worktrees often share the main checkout's final folder name.
  const checkout = path.resolve(config.projectsDir, folder);
  if (scanVault().features.some((f) => f.worktrees.some((w) => w.dir === checkout))) throw new Error(`${folder} is the worktree folder of a feature, not a repo. Choose its repo.`);
  // Also a worktree no note lists: its `.git` is a file that points to the main checkout.
  if (fs.lstatSync(path.join(checkout, '.git'), { throwIfNoEntry: false })?.isFile()) throw new Error(`${folder} is a git worktree, not a repo. Choose its repo.`);
  const dir = path.join(config.vault, 'Plans', folder);
  const file = path.join(dir, `${slug}.md`);
  for (const parent of [path.dirname(dir), dir]) {
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Choose a project folder without links.');
  }
  if ([file, path.join(dir, slug)].some(p => fs.lstatSync(p, { throwIfNoEntry: false }))) throw new Error(`A plan named "${slug}" already exists in ${folder}. Choose another identifier.`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, [
    `# ${name}`, '',
    `**Problem:** ${oneLine(problem) || 'Not written yet.'}`, '',
    `**Goal:** ${oneLine(goal) || 'Not written yet.'}`, '',
    '**Kind:** feature', '',
    `**Now:** ${planningNow(today())}`, '',
    '**Next:** ' + planningNext, '',
    '## Decisions', '', '## Open questions', '', '## Tasks', '',
  ].join('\n'), { flag: 'wx' });
  return { key: `${folder}/${slug}`, file: `Plans/${folder}/${slug}.md`, repo: folder, slug };
};

// Writes that follow a git step or have their own route (`/api/worktree`, `/api/newfeature`):
// `unworktree` runs only after `git worktree remove` worked, `worktree` only for a folder that was made.
const INTERNAL = new Set(['worktree', 'unworktree', 'newFeature']);

// The names of the actions `act` takes.
export const actNames = () => Object.keys(actions).filter((n) => !INTERNAL.has(n));

// Internal options (in particular auto) never come from the page or MCP body.
export function act(body, options) {
  const name = body?.action;
  if (typeof name !== 'string' || !Object.hasOwn(actions, name) || INTERNAL.has(name)) throw new Error('Unknown action.');
  return actions[name](body, options);
}

// The internal writes. Called only from `src/worktree.mjs`.
export function actInternal(body) {
  if (!INTERNAL.has(body?.action)) throw new Error('Unknown action.');
  return actions[body.action](body);
}

// A manual selection is user data. Keep one Markdown list outside the project scanner.
const choices = 'Lynceus model choices.md';
export function choiceLine(token) {
  const full = path.join(config.vault, choices);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Conflict('Expected a regular model choices note.');
  const rows = fs.readFileSync(full, 'utf8').split('\n').filter((s) => s.startsWith('- ' + token + ' '));
  if (rows.length > 1) throw new Conflict('Duplicate model choice. Check the choices note.');
  return rows[0] ?? null;
}

export function writeChoice(token, expected, record) {
  if (choiceLine(token) !== expected) throw new Conflict('Model choice changed. Reload and retry.');
  if (!record && !expected) return;
  const full = path.join(config.vault, choices);
  if (!fs.existsSync(full)) fs.writeFileSync(full, '# Lynceus model choices\n\n', { flag: 'wx' });
  edit(choices, (lines) => {
    const row = '- ' + token + ' ' + JSON.stringify(record);
    if (expected) lines.splice(find(lines, expected), 1, ...(record ? [row] : []));
    else lines.push(row);
  });
}
