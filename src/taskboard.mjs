import path from 'node:path';
import { today as todayOf } from './config.mjs';
import { noteOwnerOf as ownerOf, scanVault, scanTaskLines, waitsWhy, INBOX, taskRepo } from './vault.mjs';
import { markOf } from './runmap.mjs';
import { pluginsView } from './plugins.mjs';

// The Tasks page: the task lines of `scanTaskLines` (`src/vault.mjs`), the tickets and the review
// comments of the features, put in three views: by week, by state, by feature / repo.

export { ownerOf };

// "Needs you": why an item waits for me, or null. One rule for the Tasks page, the Board and the
// feature pages (`src/model.mjs`). Surface #me work alongside tickets so it cannot disappear behind ticket progress.
//   answers      research questions wait for my answers
//   waiting      a session waits for my reply (the strip only; `waiting` of `buildBoard`)
//   needs-human  a ticket with that status
//   blocked      an agent task or a review comment with a `blocked:` line
//   overdue      an open task past its 📅 date: a task with an owner, or a line of the Inbox (the lines the Tasks page reads)
//   plugin       a plugin has open `[ ]` lines or its last run failed: one line per plugin (the strip only)
export const NEEDS = ['blocked', 'answers', 'waiting', 'needs-human', 'overdue', 'owner-task', 'plugin'];
export function needsOf(x, kind, today, feature) {
  if (x.state === 'done' || x.state === 'cancelled') return null;
  if (kind === 'ticket' && x.state === 'needs-me') return { why: 'needs-human', text: `status: ${x.status || 'needs-human'}` };
  if (kind === 'task' && x.owner === 'me' && feature?.kind === 'feature' && feature.tickets.length &&
      feature.tasks.some(t => t.file === x.file && t.line === x.line)) {
    const required = ['repo', 'default'].includes(feature.workflowSource);
    const reason = required ? 'required for stage progress' : 'outside ticket progress';
    const due = x.due && today && x.due < today ? ', past its date ' + x.due : '';
    return { why: 'owner-task', required, text: '#me · ' + reason + due };
  }
  if (x.research?.phase === 'answers' && x.state !== 'review') return { why: 'answers', text: waitsWhy(x.research) };
  if (kind === 'ticket') return null;
  if (x.state === 'blocked' && (kind === 'comment' || x.owner === 'ai')) return { why: 'blocked', text: `blocked: ${x.blockedWhy || 'no reason given'}` };
  if (kind === 'task' && x.due && today && x.due < today && (x.owner || x.file === INBOX)) return { why: 'overdue', text: `past its date ${x.due}` };
  return null;
}

// An agent task the queue skips: no `repo:` line (a task of a feature or project runs in its repo)
// or no `done when:` line. A list of what is missing, or null.
function cannotStart(t, f) {
  if (t.owner !== 'ai' || t.state !== 'todo') return null;
  const sub = (k) => t.sub.find((s) => s.key === k)?.value.replace(/`/g, '').trim() || '';
  const missing = [];
  if (!f && [null, 'none'].includes(taskRepo(t))) missing.push('repo');
  if (!sub('done when')) missing.push('done when');
  return missing.length ? missing : null;
}

const STATE_ORDER = { doing: 0, blocked: 1, 'needs-me': 2, review: 3, todo: 4, done: 5 };
const PRIORITY_ORDER = { high: 0, medium: 1, low: 3, lowest: 4 };

const isClosed = (f) => f.kv.some((k) => /^closed$/i.test(k.key) && k.value);
// A feature or project that is closed (`**Closed:**`) or in the computed stage Done waits for nobody: the Tasks page hides
// its items or puts them under "Left open", and `load()` in src/model.mjs marks none of them "needs you", so the Board,
// the feature or project page and the Tasks page agree. A single plan file (`doc`) is never shut.
export const shutFeature = (f) => ['feature', 'project'].includes(f?.kind) && (!!f.finished || isClosed(f));

// In progress, blocked, todo; then high, medium, none; then the 📅 date (none last). Equal rows keep note order.
const byUrgency = (a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state])
  || ((PRIORITY_ORDER[a.priority] ?? 2) - (PRIORITY_ORDER[b.priority] ?? 2))
  || (a.due ? (b.due ? a.due.localeCompare(b.due) : -1) : b.due ? 1 : 0);

const baseRow = (kind, file, feature) => ({
  kind, file, line: null, week: null, priority: null, due: null, overdue: false, owner: null,
  feature: feature ? { key: feature.key, title: feature.title } : null,
});

// A ticket row. Its state is the ticket's own, except that ready counts as todo and an open
// research question makes it "needs me" (the same rule as the feature page).
function ticketRow(t, feature) {
  const asked = needsOf(t, 'ticket', null)?.why === 'answers';
  const state = asked ? 'needs-me' : t.state === 'ready' ? 'todo' : t.state;
  return { ...baseRow('ticket', t.rel, feature), label: `${t.num} ${t.title}`, state, owner: t.owner, note: feature.title, research: t.research?.phase || null };
}

function commentRow(c, round, index, feature) {
  return { ...baseRow('comment', c.file, feature), line: c.line, label: c.label, state: c.state, owner: c.owner, round: round.n, ref: `${round.n}:${index}`, note: `round ${round.n}`, research: c.research?.phase || null };
}

// The queue an agent task belongs to on the Queue page: its feature or project, else `repo:<repo>`; none without a repo.
const scopeOf = (repo, f) => (f ? f.key : repo && repo.toLowerCase() !== 'none' ? `repo:${repo}` : null);

// `f` = the feature or project of the note (it names the repo when the task does not).
// `startOf(t, f)`: the start data of an agent task (the queue item), see `startLookup` in `src/model.mjs`.
function taskRow(t, f, today, startOf) {
  // The same reading as the Queue page (`taskRepo`), so the group and the "Queue ›" scope match its queues.
  const repo = t.owner === 'ai' ? taskRepo(t) : null;
  return {
    ...baseRow('task', t.file, f?.kind === 'feature' ? f : null), line: t.line, label: t.label, state: t.state, owner: t.owner, week: t.week, priority: t.priority,
    due: t.due, doneDate: t.doneDate, overdue: t.state !== 'done' && t.state !== 'cancelled' && !!t.due && t.due < today, note: path.basename(t.file, '.md'),
    repo, research: t.research?.phase || null, cannot: cannotStart(t, f),
    scope: t.owner === 'ai' ? scopeOf(repo, f) : null,
    start: t.owner === 'ai' && t.state === 'todo' ? startOf(t, f) : null,
    // What the task panel shows in full; the line above stays the one the writes find.
    detail: { text: t.text, sub: t.sub, ctx: t.ctx, key: t.key, lead: t.lead, section: t.section, blockedWhy: t.blockedWhy, doneDate: t.doneDate, research: t.research },
  };
}

// Each open item goes to one place: `main` (the view's sections), noOwner, doneToday, leftOpen, or nowhere.
// A closed feature or project, or one in stage Done, is shut (`shutFeature`).
function place(row, f, today) {
  if (row.state === 'cancelled') return null;
  if (row.state === 'done') return row.kind === 'task' && row.doneDate === today ? 'doneToday' : null;
  if (shutFeature(f)) return isClosed(f) ? 'leftOpen' : null;
  return row.kind === 'task' && !row.owner ? 'noOwner' : 'main';
}

// The group of a row in "by feature / repo": its feature or project, else the repo its agent task names, else Personal.
// `home` is the note its "+ Add" writes to: the home note of a feature or project, the project note of a repo; none = the Inbox.
function groupOf(row, f, vault) {
  if (f) return { key: f.key, kind: f.kind === 'project' ? 'project' : 'feature', title: f.title, repo: f.repo, home: f.home };
  if (row.repo && row.repo.toLowerCase() !== 'none') {
    return { key: `repo:${row.repo}`, kind: 'repo', title: row.repo, repo: row.repo, home: vault.features.find((x) => x.kind === 'project' && x.repo === row.repo)?.home || null };
  }
  return { key: 'personal', kind: 'personal', title: 'Personal', repo: null, home: null };
}

// The notes the new-task form offers: the Inbox first, then the home notes of open features and of projects, the
// branch work notes, and every note that already has a task line with an owner. Every note of a closed feature or a
// feature in stage Done is left out (a task put there would be hidden or land in "Left open").
// A note the tool refuses to write never gets here: the queue scan skips those notes.
export function noteChoices({ lines, vault }) {
  const out = new Map([[INBOX, { file: INBOX, label: 'Inbox', kind: 'inbox' }]]);
  // A home note carries its own repo: the server accepts it for a task there, also when it has no folder (`checkRepoIn`).
  const add = (file, label, kind, repo) => { if (file && !out.has(file)) out.set(file, { file, label, kind, ...(repo ? { repo } : {}) }); };
  const owner = ownerOf(vault);
  for (const f of vault.features) {
    if (shutFeature(f)) continue;
    add(f.home, `${f.title} (${f.kind === 'project' ? 'project' : 'feature'})`, f.kind === 'project' ? 'project' : 'feature', f.repo);
    for (const w of f.workNotes) add(w.rel, `${f.repo}/${w.branch} (work note)`, 'work');
  }
  for (const t of lines) if (t.owner && !shutFeature(owner(t.file))) add(t.file, path.basename(t.file, '.md'), 'note');
  return [...out.values()];
}

// `marks`: the run map (`runMap` in `src/runmap.mjs`); `waiting`: sessions that wait for my reply.
// `plugins`: `pluginsView().plugins`; see `pluginLines`.
export function buildBoard({ lines, vault, today, marks = new Map(), waiting = [], startOf = () => null, plugins = [] }) {
  const owner = ownerOf(vault);
  const main = [], noOwner = [], doneToday = [], leftOpen = [];
  const where = { main, noOwner, doneToday, leftOpen };
  const comments = new Map();
  // Each row gets its agent mark, and why it waits for me (on rows the page shows open).
  const finish = (row, raw, p, feature) => {
    row.agent = row.state === 'done' || row.state === 'cancelled' ? null : markOf(marks, row);
    row.needs = p === 'main' || p === 'noOwner' ? needsOf(raw, row.kind, today, feature) : null;
    return row;
  };
  const add = (row, f, raw) => {
    const p = place(row, f, today);
    if (!p) return;
    row.group = groupOf(row, f, vault);
    where[p].push(finish(row, raw, p, f));
  };
  for (const t of lines) {
    const f = owner(t.file);
    add(taskRow(t, f, today, startOf), f, t);
  }
  for (const f of vault.features) {
    for (const t of f.tickets) if (!['done', 'cancelled'].includes(t.state)) add(ticketRow(t, f), f, t);
    // Review comments: open ones of every feature and project (`Plans/<repo>/reviews/` belongs to the project); never in
    // the state sections. A shut one is placed like its tasks (`place`): closed = "Left open", in stage Done = hidden.
    if (!['feature', 'project'].includes(f.kind) || (shutFeature(f) && !isClosed(f))) continue;
    for (const round of f.rounds) {
      round.comments.forEach((c, i) => {
        if (c.state === 'done') return;
        if (!comments.has(f.key)) comments.set(f.key, { key: f.key, title: f.title, rows: [] });
        // A closed feature waits for nobody: its comments show, but not in "Needs you" (as on the Board).
        comments.get(f.key).rows.push(finish(commentRow(c, round, i, f), c, isClosed(f) ? 'leftOpen' : 'main'));
      });
    }
  }
  const sort = (rows) => rows.sort(byUrgency);
  for (const rows of [main, noOwner, doneToday, leftOpen]) sort(rows);

  const tasks = main.filter((r) => r.kind === 'task');
  const week = { now: [], next: [], backlog: [] };
  for (const r of tasks) week[r.week === 'now' ? 'now' : r.week === 'next' ? 'next' : 'backlog'].push(r);
  const state = { doing: [], blocked: [], needsMe: [], review: [], todo: [] };
  for (const r of main) state[{ doing: 'doing', blocked: 'blocked', 'needs-me': 'needsMe', review: 'review' }[r.state] || 'todo'].push(r);

  const groups = new Map();
  for (const r of main) {
    if (!groups.has(r.group.key)) groups.set(r.group.key, { ...r.group, rows: [] });
    groups.get(r.group.key).rows.push(r);
  }
  const rank = { feature: 0, project: 1, repo: 2, personal: 3 };
  const groupList = [...groups.values()].sort((a, b) => rank[a.kind] - rank[b.kind] || a.title.localeCompare(b.title));

  // The "Needs you" strip: the rows that wait for me, and the sessions that wait for my reply, by kind.
  // A session that waits on an item already in the strip (it wrote `blocked:`) is that same wait.
  const rows = [...main, ...noOwner, ...[...comments.values()].flatMap((c) => c.rows)].filter((r) => r.needs);
  const shown = new Set(rows.map((r) => r.agent?.id).filter(Boolean));
  const needs = rows
    .concat(waiting.filter((s) => !shown.has(s.id)).map((s) => ({ kind: 'session', id: s.id, label: s.title, needs: { why: 'waiting', text: 'the agent waits for your reply' }, note: 'session', since: s.since })));
  needs.push(...pluginLines(plugins));
  needs.sort((a, b) => NEEDS.indexOf(a.needs.why) - NEEDS.indexOf(b.needs.why));
  // Rule R1: at most 3 of my own tasks in progress. A warning, not a limit.
  const inProgress = [...main, ...leftOpen].filter((r) => r.kind === 'task' && r.owner === 'me' && r.state === 'doing').length;

  return {
    today, needs, inProgress, week, state, groups: groupList, noOwner, doneToday, notes: noteChoices({ lines, vault }),
    comments: [...comments.values()].sort((a, b) => a.title.localeCompare(b.title)), leftOpen,
  };
}

// "Needs you": one line per plugin that is set up. Red "<title>: run failed" when its last run failed (a failed run comes first:
// the list is old), else amber "<title>: N to do" when its note has open `[ ]` lines. A plugin that is not set up or is broken
// gets no line (it never runs; the Plugins page shows it). A plugin that never ran has no failed run.
function pluginLines(plugins) {
  const out = [];
  for (const p of plugins) {
    if (p.state !== 'ok') continue;
    const failed = p.lastRun && !p.lastRun.ok;
    if (!failed && !p.open) continue;
    out.push({ kind: 'plugin', plugin: p.name, label: `${p.title}: ${failed ? 'run failed' : `${p.open} to do`}`, failed: !!failed, note: 'plugin', needs: { why: 'plugin', text: failed ? p.lastRun.why || '' : '' } });
  }
  return out;
}

// `src/model.mjs` passes the vault it loaded with sessions, and the run map of those sessions.
export const taskBoard = ({ vault = scanVault(), marks, waiting, startOf } = {}) => buildBoard({ lines: scanTaskLines(), vault, today: todayOf(), marks, waiting, startOf, plugins: pluginsView().plugins });
