import fs from 'node:fs';
import { inspectReviews, reviewToken, issueReview } from './review-state.mjs';
import { activeWork, workState } from './work-state.mjs';
import { canMove } from './workflow-config.mjs';
import { attachEstimates } from './estimate-steps.mjs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setupState } from './setup-state.mjs';
import { guideLaunch } from './rules.mjs';
import { planningNext, planningNow, reviewFolder, reviewFacts, tasksOf, scanVault, scanQueue, taskRepo, rankOf, readDoc, taskRunInput, waitsWhy, prStepOf, cleanupEligible } from './vault.mjs';
import { profileOf, profileNow, profileLabel, profileReference, featureBranch } from './profile.mjs';
import { hasRemote, mainOf } from './stagegit.mjs';
import { ownerOf, needsOf, taskBoard, shutFeature } from './taskboard.mjs';
import { runMap, markOf, noteItemDone } from './runmap.mjs';
import { allSessions, allSeen, setSeen, sessionSource, allRuns, ingest } from './store.mjs';
import { parseSession, subagentStep } from './sessions.mjs';
import { findSessionById } from './session-id.mjs';
import { STRONG, placeOf, startDirs } from './place.mjs';
import { promptFor } from '../public/provider.js';
import { fillPrompt } from '../public/swapbase.js';
import { executorFor, queueRestriction, providerChoices } from './executors.mjs';
import { refreshExternal } from './external.mjs';
import { config, workflow, today as todayOf, ROOT } from './config.mjs';
import { act, Conflict, repoFolders, twice, validateTaskClaim, taskLaunchContext } from './write.mjs';
import { trackerKeys } from './markers.mjs';
import { agentOf, agentByPrefix, liveOf } from './live.mjs';
import { summaryOf } from './summary.mjs';
import { runOf, runNow, runConf, EFFORTS, claudeStageChoice } from './pick.mjs';
import { latestSignals, checkStatus } from './signals.mjs';
import { reasonsFor } from './links.mjs';
import { worktreeInfo, baseOf, treeBases, gitRepos, homeShort, newFeaturePlans, repoChoices } from './worktree.mjs';
import { codexTrustRevision, folderTrust, launchExecutable, launchFolder, preflightFor } from './preflight.mjs';

export { startDirs };

const ACTIVE_MS = 120_000;
export { repoOfScope } from './repo-scope.mjs';

// What a working agent does now: its last tool call, or the step of its running subagent, whichever is newer.
function doingOf(s) {
  const own = s.lastAction || null;
  const sub = s.subagents?.length ? subagentStep(s.file) : null;
  return sub && (!own || (sub.ts || '') >= (own.ts || '')) ? sub : own;
}

function readActivity(s) {
  // Claude falls back to recent log activity when its agents list is unavailable.
  // Codex supports actions only when Lynceus owns the active turn.
  s.live = s.external ? { kind: 'external', agent: s.run.status === 'finished' ? 'stopped' : 'unknown', canStop: false, canReply: false } : s.provider === 'codex' ? liveOf(s.id) : null;
  const finished = s.codexTurn && (!s.live?.turnId || s.live.turnId === s.codexTurn.id) && s.codexTurn.status !== 'unknown';
  const agent = s.live ? (s.live.agent === 'unknown' && finished ? 'stopped' : s.live.agent) : agentOf(s.id);
  s.agent = agent === undefined && s.provider === 'claude' ? (Date.now() - s.mtime < ACTIVE_MS ? 'working' : null) : (agent ?? null);
  s.active = s.agent === 'working';
  s.doing = s.active ? doingOf(s) : null;
}

// A one-session round fix is saved with the item "Review round N: K comments";
// the round number N is what links the session to the comments.
export const roundOfItem = (item) => Number(/^Review round (\d+):/.exec(item || '')?.[1]) || null;

// An agent review is saved with the item "review round N: <repo>": the repo is the git repo of its folder, so one
// review per worktree folder can run at the same time, and a second one for the same folder is refused as an open item.
// The old form "review round N" (no repo) is still read. N is what the review expects to write; the session takes the next
// free number when the file is there by then (the review prompt says so), so N is no more than a hint.
export const reviewItem = (n, repo) => `review round ${n}: ${repo}`;
export const reviewOfItem = (item) => { const m = /^review round (\d+)(?:: (.+))?$/.exec(item || ''); return m ? { n: Number(m[1]), repo: m[2] || null } : null; };

// A research session is saved with the item "Research: <label>": it is not the build of that item.
const RESEARCH = 'Research: ';
export const researchItem = (label) => RESEARCH + label;
const researchOfItem = (item) => (String(item || '').startsWith(RESEARCH) ? item.slice(RESEARCH.length) : null);

const sessionBrief = (s, reasons) => ({
  id: s.id, provider: s.provider, nativeId: s.nativeId, title: s.run?.item || s.title || s.firstPrompt?.slice(0, 80) || '(no prompt)', item: s.run?.item || null, round: roundOfItem(s.run?.item), review: reviewOfItem(s.run?.item), repo: s.repo, cwd: s.cwd, branch: s.branch,
  startTs: s.startTs, endTs: s.endTs, prompts: s.prompts, toolCalls: s.toolCalls, errors: s.errors,
  activeMs: s.activeMs, outputTokens: s.tokens.output, contextTokens: s.contextTokens, model: s.model,
  active: s.active, agent: s.agent, itemDone: !!s.itemDone, subagents: s.subagents.length, firstPrompt: s.firstPrompt, reasons,
  kind: s.live?.kind, canStop: s.live?.canStop, canReply: s.live?.canReply, turnId: s.live?.turnId,
  signals: s.validationSignals ?? s.signals?.filter(e => e.type === 'validation'), signal: latestSignals(s.signals), doing: s.doing || null,
});

const maxTs = (list) => list.filter(Boolean).sort().at(-1) || null;

function progressOf(f) {
  const { items, unit } = activeWork(f);
  return { unit, done: items.filter(t => t.state === 'done').length, total: items.length };
}

// The item a session was started for is done (or dropped) in the notes. An item that is not found there is not done.
function itemDone(f, item) {
  if (!f || !item) return false;
  const closed = (x) => x.state === 'done' || x.state === 'cancelled';
  const round = roundOfItem(item);
  if (round) {
    const r = f.rounds.find((x) => x.n === round);
    return !!r && (r.comments.length + r.dropped.length) > 0 && r.comments.every((c) => c.state === 'done');
  }
  // A research session is done when its item left the research phase (or the item is closed).
  const label = researchOfItem(item);
  const want = label ?? item;
  const same = [
    ...f.tickets.filter((t) => `${t.num} ${t.title}` === want),
    ...f.tasks.filter((t) => t.label === want),
    ...f.rounds.flatMap((r) => [...r.comments, ...r.dropped]).filter((c) => c.label === want),
  ];
  return same.length > 0 && same.every((x) => closed(x) || (label != null && x.research?.phase && x.research.phase !== 'research'));
}

export function withReview(key, fn, autoOnly = false) {
  return inspectReviews(() => scanVault().features, key, fn, autoOnly);
}

function load() {
  const vault = scanVault({ withSessions: true });
  const { sessions, ctx, forFeature } = vault.links;
  // Claude lists a session as "blocked" when its last reply asked something, even after the work is
  // finished. When its item is done in the notes, nothing waits for the user: it counts as stopped.
  // A run outside features (a task of the Inbox) is found in the note its prompt names.
  const byKey = new Map(vault.features.map((f) => [f.key, f]));
  for (const s of sessions) {
    readActivity(s);
    if (s.agent === 'waiting' && s.run && (itemDone(byKey.get(s.run.feature_key), s.run.item) || noteItemDone(s.run))) { s.agent = 'stopped'; s.itemDone = true; }
  }
  const today = todayOf();
  const seen = allSeen();
  const linked = new Set();
  for (const f of vault.features) {
    f.sessions = forFeature(f).map(({ session, reasons }) => {
      if (reasons.some(x => STRONG.includes(x))) linked.add(session.id);
      return sessionBrief(session, reasons);
    });
    // An item a started session is working on is in progress, even when its line is not marked yet.
    const working = new Set(f.sessions.filter((s) => s.active && s.item).map((s) => s.item));
    for (const t of f.tickets) if (working.has(`${t.num} ${t.title}`) && (t.state === 'ready' || t.state === 'todo')) t.state = 'doing';
    for (const t of f.tasks) if (working.has(t.label) && t.state === 'todo') t.state = 'doing';
    const fixing = new Set(f.sessions.filter((s) => s.active && s.round).map((s) => s.round));
    // A round session leaves out the comments that wait for research or for my answers.
    const inRound = (c) => !c.research || c.research.phase === 'build';
    for (const r of f.rounds) for (const c of r.comments) if ((working.has(c.label) || (fixing.has(r.n) && inRound(c))) && c.state === 'todo') c.state = 'doing';
    // A closed feature or a feature in stage Done waits for nobody (`shutFeature`, the rule of the Tasks page).
    const needs = shutFeature(f) ? () => null : needsOf;
    for (const t of f.tickets) t.needs = needs(t, 'ticket', today);
    for (const t of f.tasks) t.needs = needs(t, 'task', today, f);
    for (const r of f.rounds) for (const c of r.comments) c.needs = needs(c, 'comment', today);
    for (const t of f.noteTasks) t.needs = needs(t, 'task', today);
    const strong = f.sessions.filter((s) => s.reasons.some((x) => STRONG.includes(x)));
    f.lastActivity = maxTs([...f.docs.map((d) => d.mtime), ...strong.map((s) => s.endTs)]);
    f.progress = progressOf(f);
    if (f.reviewState === 'current' && f.stages.some(s => s.state === 'current' && s.done === 'reviewed')) {
      const p = prOf(f);
      if (p.needsLink && !p.step && !p.reading) f.manualPr = 'Open or link the PR and add **PR:** <url> to the home note.';
      if (p.urls.length) f.externalPr = true;
    }
    f.needsMe = needsMeItems(f).length;
    f.seen = seen[f.key] || null;
    f.unseen = !!f.lastActivity && (!f.seen || f.lastActivity > f.seen);
  }
  return { vault, sessions, linked, ctx };
}

function runningOf(f) {
  const brief = (s) => ({ id: s.id, agent: s.agent, since: s.startTs, doing: s.doing });
  const open = f.sessions.filter((s) => s.agent && s.item).reverse();
  const byRound = {};
  for (const s of open) if (s.round) byRound[s.round] = brief(s);
  const out = {};
  for (const r of f.rounds) if (byRound[r.n]) for (const c of r.comments) out[c.label] = byRound[r.n];
  for (const s of open) {
    out[s.item] = brief(s);
    // A research session is also the agent on its item, until a build session starts for it.
    const label = researchOfItem(s.item);
    if (label != null && !open.some((o) => o.item === label && o.startTs > s.startTs)) out[label] = { ...brief(s), research: true };
  }
  return out;
}

function launchDefaults() {
  const rd = { ...runConf(), efforts: EFFORTS, providers: providerChoices() };
  rd.stages = Object.fromEntries(Object.entries({ plan: 'plan', ticketReview: 'ticket_review', stage: 'review', deliver: 'deliver', monitor: 'monitor', cleanup: 'cleanup' })
    .map(([kind, step]) => [kind, claudeStageChoice(step, rd)]));
  return rd;
}

const kvOf = (f, re) => f.kv.find((k) => re.test(k.key))?.value || '';

// What waits for the user, as text: the items `needsOf` (`src/taskboard.mjs`) marks in `load()`.
// The same rule as the "Needs you" strip of the Tasks page; open #me tasks are not in it.
// `other`: a task line of another note of the feature (`f.noteTasks`); the feature page opens its note.
const needItem = (x, text, rel, ref) => ({ text, rel, ref, answers: x.needs.why === 'answers', why: x.needs.text });
const needsMeItems = (f) => [
  ...(f.manualPr ? [{ text: f.manualPr, rel: f.home, manualPr: true }] : []),
  ...f.tickets.filter((t) => t.needs).map((t) => needItem(t, `${t.num} ${t.title}`, t.rel)),
  ...f.tasks.filter((t) => t.needs).map(t => t.needs.why === 'owner-task'
    ? { ...needItem(t, '#me ' + t.label, t.file), ownerTask: true, required: t.needs.required }
    : needItem(t, t.label, t.file)),
  ...(f.noteTasks || []).filter((t) => t.needs).map((t) => ({ ...needItem(t, t.label, t.file), other: true })),
  ...f.rounds.flatMap((r) => r.comments.map((c, i) => c.needs && needItem(c, c.label, c.file, `${r.n}:${i}`))).filter(Boolean),
];

// The next step: what the note says, or else the first item that is not done.
function nextOf(f, said) {
  if (f.reviewBlock && (f.stamped || !f.unverified)) return { state: null, text: f.reviewBlock + ' Review the current worktree again.' };
  if (f.prBlock) return { state: null, text: f.prBlock };
  const waiting = f.tickets.find(t => t.state === 'needs-me');
  if (waiting) return { state: waiting.state, text: waiting.humanHold };
  const task = f.tasks.find(t => t.needs?.why === 'owner-task' && t.needs.required);
  if (task) return { state: task.state, text: '#me ' + task.label + ' · open Work' };
  if (f.manualPr) return { state: null, text: f.manualPr };
  if (f.externalPr) return { state: null, text: 'Check external PR approval.' };
  if (f.release && f.monitoring && !f.finished) return { state: null, text: f.monitoring.reason };
  if (said) return { state: null, text: said };
  if (f.release) return { state: null, text: f.finished ? 'Finish cleanup and close the feature' : `Monitor ${f.release.tag}` };
  if (f.unverified) return { state: null, text: 'Check the direct release evidence or use the normal delivery process' };
  for (const state of ['doing', 'review', 'ready', 'todo', 'blocked']) {
    const t = f.tickets.find((x) => x.state === state);
    if (t) return { state, text: `${t.num} ${t.title}` };
    const k = f.tasks.find((x) => x.state === state && x.owner !== 'me');
    if (k) return { state, text: k.label };
  }
  return null;
}

const QUIET_MS = 14 * 86_400_000;

// Stalled = work has started, is not finished, and nothing moved for 2 weeks.
function health(f) {
  const p = f.progress;
  const allDone = p.total > 0 && p.done === p.total;
  const quiet = !!f.lastActivity && Date.now() - Date.parse(f.lastActivity) > QUIET_MS;
  const started = p.done > 0 || f.tickets.some((t) => t.state === 'doing' || t.state === 'review') || f.tasks.some((t) => t.state === 'doing');
  return { allDone, quiet, stalled: quiet && !allDone && started };
}

// Sessions of this feature whose agent is in the given state. A session only in the same repo does not count.
const isLinked = (s) => s.reasons.some((r) => r !== 'repo' && r !== 'read');
const linkedAgents = (f, state) => f.sessions.filter((s) => s.agent === state && !s.itemDone && isLinked(s)).length;

// The newest step among the working agents of a feature: { text, ts, id }, or null.
const newestDoing = (f) => f.sessions.filter((s) => s.agent === 'working' && !s.itemDone && isLinked(s) && s.doing)
  .map((s) => ({ ...s.doing, id: s.id })).sort((a, b) => (b.ts || '').localeCompare(a.ts || ''))[0] || null;

// The Tasks page: its rows with their agent marks (one run map per load) and the sessions that wait for my reply.
export function tasksPage() {
  const { vault, sessions } = load();
  const waiting = sessions.filter((s) => s.agent === 'waiting')
    .map((s) => ({ id: s.id, title: s.run?.item || s.title || s.firstPrompt?.slice(0, 80) || '(no prompt)', since: s.endTs }));
  const look = startLookup(vault);
  const startOf = (t, f) => { const i = look(t, f); return i && forPage(i); };
  return { ...taskBoard({ vault, marks: runMap(sessions), waiting, startOf }), repos: repoFolders() };
}

// A task of a feature in a note that is neither its home note nor one of its work notes is not in its queue
// (`featureItems`): the Tasks page and the Queue page both say so, with this reason.
const NOT_IN_QUEUE = 'the queue of its feature starts only the tasks of its home note and its work notes';

// The queue item of an agent task line: the one its queue would start (same prompt, folder and research phase),
// or null when the queue does not list it. Built with `build: false`, so the Tasks page never asks for a model pick.
// `vault` is read once; each feature and each repo is turned into items once per lookup.
function startLookup(vault) {
  const lists = new Map();
  const itemsFor = (key, make) => { if (!lists.has(key)) lists.set(key, make()); return lists.get(key); };
  return (t, f) => {
    const repo = taskRepo(t);
    const items = f ? itemsFor(f.key, () => featureItems(f.key, { vault })?.items || []) : repo && repo !== 'none' ? itemsFor(`repo:${repo}`, () => looseItems(repo, { vault })) : [];
    const item = items.find((i) => i.id === `${t.file}#${t.label}` && i.line === t.line);
    // `featureItems` lists the tasks of the home note and the work notes: the queue of a feature does not start the tasks of its other notes.
    return item || (f ? { ready: false, why: NOT_IN_QUEUE } : null);
  };
}

// What the start form of the Tasks page needs for one agent task line (`file`, full raw `line`).
// The model pick runs here, when the form opens: this call waits for it (a few seconds).
export async function taskStart(file, line) {
  const { vault } = load();
  const hits = tasksOf(readDoc(file) ?? '', file).filter((x) => x.line === line);
  // The same rule as the writes: two equal lines would both start, and the run's mark would match both rows.
  if (hits.length > 1) throw twice(line, hits.length);
  const t = hits[0];
  if (!t || t.owner !== 'ai') throw new Error('This task line changed in the note. Reload the page.');
  const f = ownerOf(vault)(file);
  let item = startLookup(vault)(t, f);
  if (!item) throw new Error('The queue does not list this task: an agent task needs a repo and a done when.');
  if (!item.ready) throw new Error(`This task cannot start now: ${item.why || 'it is done'}.`);
  // The Tasks tab must launch the same settings as the feature panel and MCP.
  const task = f?.tasks.findIndex((x) => x.file === file && x.line === line) ?? -1;
  const step = task < 0 ? null : attachEstimates(f, [{ step: 'start_item', kind: 'task', task }])[0];
  if (step?.provider !== 'codex') {
    await runNow(item.runInput);
    item = startLookup(vault)(t, f);
  }
  if (step?.estimateId) {
    item = { ...item, estimateId: step.estimateId, estimateRevision: step.estimateRevision, estimate: step.estimate, run: step.run || item.run };
  }
  const dirs = [...new Set([item.dir, ...(f ? startDirs(f) : [])])];
  return { item: forPage(item), taskContext: taskLaunchContext(t), title: f?.title || path.basename(file, '.md'), key: item.featureKey, startDirs: dirs, runDefault: launchDefaults(), home_: os.homedir() };
}

// The facts `busyWhy` (`src/busy.mjs`) needs for one task line: its state, its agent mark, its id in a queue.
export function taskFacts(file, line) {
  const t = tasksOf(readDoc(file) ?? '', file).find((x) => x.line === line);
  if (!t) return null;
  return { state: t.state, mark: markOf(runMap(load().sessions), { file, label: t.label, kind: 'task' }), id: `${file}#${t.label}` };
}

// The step of every working agent, by session id: the page updates its marks from this, even with a panel open.
export function steps() {
  const { sessions } = load();
  return Object.fromEntries(sessions.filter((s) => s.agent === 'working' && s.doing).map((s) => [s.id, s.doing]));
}

// Open sessions of a feature, for the list behind "N agents working" / "N agents wait for you".
//   working, waiting  what the label counts
//   finished          waiting in Claude's list, but the item is done in the notes: shown under "waiting", not counted
// Each row: since when, and why (the last message the agent wrote).
export async function agents(key, state) {
  const { vault } = load();
  const f = vault.features.find((x) => x.key === key);
  if (!f) return null;
  const open = f.sessions.filter(isLinked);
  const pick = state === 'working' ? open.filter((s) => s.agent === 'working') : [...open.filter((s) => s.agent === 'waiting'), ...open.filter((s) => s.agent === 'stopped' && s.itemDone)];
  const rows = await Promise.all(pick.map(async (s) => {
    const l = liveOf(s.id);
    const src = sessionSource(s.id);
    const last = src ? lastOf((await parseSession(src, { provider: s.provider, withSteps: true }).catch(() => ({ steps: [] }))).steps) : { message: '' };
    return {
      id: s.id, provider: s.provider, nativeId: s.nativeId, name: l?.name || s.title, item: s.item, title: s.title, repo: s.repo, kind: l?.kind || null,
      canStop: l?.canStop, canReply: l?.canReply, turnId: l?.turnId,
      state: s.itemDone ? 'finished' : s.agent, since: s.agent === 'working' ? s.startTs : s.endTs, started: s.startTs, ...last, doing: s.doing,
    };
  }));
  const age = (r) => r.since || '';
  rows.sort((a, b) => age(a).localeCompare(age(b)));
  return { key: f.key, title: f.title, state: state === 'working' ? 'working' : 'waiting', rows };
}

// What the MCP tool `wait` compares before and after each change: the stage, the state of each item, the linked agents.
export function featureState(key) {
  const { vault } = load();
  const f = vault.features.find((x) => x.key === key);
  if (!f) return null;
  // label → state; a review comment also has its round, so a fix queue that runs can say when it ends.
  const items = {};
  for (const t of f.tickets) items[`${t.num} ${t.title}`] = { state: t.state };
  for (const t of f.tasks) items[t.label] = { state: t.state };
  for (const r of f.rounds) for (const c of r.comments) items[`review round ${r.n}: ${c.label}`] = { state: c.state, comment: c.label };
  const agents = {};
  for (const s of f.sessions) if (s.agent && isLinked(s)) agents[s.id] = { state: s.itemDone ? 'finished' : s.agent, item: s.item || s.title, since: s.endTs };
  return { key: f.key, stage: f.current, closed: !!kvOf(f, /^closed/i), items, agents };
}

// The driver of a feature: the session whose log has `do` calls of the Lynceus MCP for this feature (its key, or the end of
// one that fits only this feature, the rule of `resolveKey`); the newest call wins. A driver often sits in the main checkout,
// so it need not be linked to the feature. Derived from the logs (`drives` of parseSession), no state of its own.
function driverOf(f, sessions, keys) {
  const names = (k) => k === f.key || (!keys.includes(k) && keys.filter((x) => x.endsWith(`/${k}`)).length === 1 && f.key.endsWith(`/${k}`));
  let best = null;
  for (const s of sessions) {
    for (const [k, d] of Object.entries(s.drives || {})) {
      if (!names(k)) continue;
      if (best && (d.ts || '') <= (best.last.ts || '')) continue;
      best = { id: s.id, name: liveOf(s.id)?.name || s.run?.item || s.title || s.firstPrompt?.slice(0, 80) || '(no prompt)', agent: s.agent, cwd: s.cwd, last: d };
    }
  }
  return best;
}

// Linked sessions (not just the same repo) whose newest validation signal is a failure, and no
// later linked session reported a pass.
const checksOf = (f) => checkStatus(
  f.sessions.filter((s) => s.reasons.some((r) => r !== 'repo' && r !== 'read')),
  kvOf(f, /^rechecked$/i),
);

function stagesWithMoves(f) {
  const from = f.stages.find((s) => s.state === 'current');
  const blocked = f.workflowBlock;
  return f.stages.map((s) => {
    if (s === from) return { ...s, allowed: true };
    if (!from) return { ...s, allowed: false, why: 'There is no current stage.' };
    const move = canMove(f.stages, from.id, s.id);
    if (blocked || !move.ok) return { ...s, allowed: false, why: blocked || move.why };
    return { ...s, allowed: true };
  });
}

const brief = (f) => {
  const checks = checksOf(f);
  // Only suppress the exact starter text in the read model. Keep the note
  // intact and let the current stage and real open items supply the guidance.
  const planned = f.finished || f.stages.some(s => s.state === 'done' && ['hasPlan', 'hasTickets', 'reviewed'].includes(s.done));
  const nowText = kvOf(f, /^now/i), nextText = kvOf(f, /^next/i);
  const date = nowText.match(/^Created (\d{4}-\d{2}-\d{2})\./)?.[1];
  const now = planned && date && nowText === planningNow(date) ? '' : nowText;
  const next = planned && nextText === planningNext ? '' : nextText;
  const [tree] = f.worktrees;
  const agents = { working: linkedAgents(f, 'working'), waiting: linkedAgents(f, 'waiting') };
  return {
    cleanupEligible: !f.closeBlock && cleanupEligible(f),
    cleanupTree: tree ? { branch: tree.branch, dir: tree.dir } : null,
    workState: workState(f, agents), reviewState: f.reviewState, reviewBlock: f.reviewBlock, manualPr: f.manualPr,
    externalPr: f.externalPr, prBlock: f.prBlock,
    key: f.key, kind: f.kind, repo: f.repo, title: f.title, stage: f.current, stages: stagesWithMoves(f), stageSource: f.source, stageAhead: f.ahead,
    workflowSource: f.workflowSource, workflowErrors: f.workflowErrors, stalePin: f.stalePin,
    blockedPin: f.blockedPin, closeBlock: f.closeBlock,
    progress: f.progress, needsMe: f.needsMe, lastActivity: f.lastActivity, unseen: f.unseen,
    // Finished = the pipeline reached its last stage. `stageMoved` = a stage moved on by itself.
    finished: f.finished, stageMoved: f.moved,
    // A closed feature is finished or dropped: it leaves the board lists and no queue runs it.
    closed: kvOf(f, /^closed/i) || null,
    sessions: f.sessions.filter((s) => s.prompts > 0).length, active: f.sessions.some((s) => s.active),
    agents,
    doing: newestDoing(f),
    release: f.release, monitoring: f.monitoring, monitorPolicy: f.monitoring ? kvOf(f, /^monitoring$/i) : null,
    failedChecks: checks.failed.length, passedCheck: checks.passed,
    next, now, nextStep: nextOf(f, next),
    ...health(f),
  };
};

export function board() {
  const { vault, sessions, linked } = load();
  const repos = vault.repos.map((repo) => {
    const all = vault.features.filter((f) => f.repo === repo).map(brief);
    const byRecent = (a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || '');
    return {
      repo,
      features: all.filter((f) => f.kind !== 'doc').sort(byRecent),
      docs: all.filter((f) => f.kind === 'doc').sort(byRecent),
      lastActivity: maxTs(all.map((f) => f.lastActivity)),
    };
  }).filter((r) => r.features.length || r.docs.length)
    .sort((a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || ''));
  const needs = vault.features.filter((f) => f.needsMe && !shutFeature(f))
    .sort((a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || ''))
    .map((f) => ({ key: f.key, title: f.title, items: needsMeItems(f) }));
  const byRecent = (a, b) => (b.lastActivity || '').localeCompare(a.lastActivity || '');
  return {
    setup: setupState(),
    features: repos.flatMap((r) => r.features).sort(byRecent),
    planFiles: repos.flatMap((r) => r.docs).sort(byRecent),
    needs, repoNames: repoChoices(vault.repos), gitRepos: gitRepos(), wtPlans: newFeaturePlans(), projectsDir: homeShort(config.projectsDir),
    totals: {
      features: vault.features.filter((f) => f.kind !== 'doc').length,
      sessions: sessions.length,
      active: sessions.filter((s) => s.active).length,
      unlinked: sessions.filter((s) => !linked.has(s.id)).length,
    },
  };
}

// Reloads within 10 minutes are one visit, so "since your last visit" survives a page refresh.
const visits = new Map();
function visitStart(f) {
  const v = visits.get(f.key);
  if (v && Date.now() - v.at < 600_000) return v.prev;
  visits.set(f.key, { prev: f.seen, at: Date.now() });
  setSeen(f.key, new Date().toISOString());
  return f.seen;
}

// What the linked sessions produced outside the vault: files they wrote, pull requests they touched.
const TEMP = /^\/(private\/)?(tmp|var\/folders)\//;
function outputsOf(f, sessions) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const files = new Map(), prs = new Set();
  for (const b of f.sessions) {
    if (!b.reasons.some((x) => STRONG.includes(x) && x !== 'repo')) continue;
    const s = byId.get(b.id);
    for (const p of s.filesWritten) if (!p.startsWith(config.vault + '/') && !TEMP.test(p)) files.set(p, (files.get(p) || 0) + 1);
    for (const u of s.prs || []) prs.add(u);
  }
  return { files: [...files].map(([file, n]) => ({ path: file, sessions: n })).slice(0, 200), prs: [...prs] };
}

// The repo rules of the planning prompt: for the first folder the start form offers, and the rules of every folder
// (the form swaps both when the folder changes, `swapRules`).
export function planRules(key) {
  const f = load().vault.features.find((x) => x.key === key);
  if (!f) return null;
  const dirs = startDirs(f);
  return { dir: dirs[0] || null, vars: rulesVars(f, dirs[0]), rules: Object.fromEntries(dirs.map((d) => [d, rulesVars(f, d)])) };
}

// `visit: false` reads the feature without counting it as a visit (the resume brief).
export function feature(key, { visit = true } = {}) {
  const { vault, sessions } = load();
  const f = vault.features.find((x) => x.key === key);
  if (!f) return null;
  // Decisions and tasks have their own tabs; activity is what happened: sessions and file changes.
  const timeline = [
    ...f.sessions.filter((s) => s.startTs && s.prompts > 0).map((s) => ({ ts: s.startTs, type: 'session', text: s.title, id: s.id, prompts: s.prompts })),
    ...f.docs.filter((d) => d.mtime).map((d) => ({ ts: d.mtime, type: 'doc', rel: d.rel })),
  ].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 400);
  const prevSeen = visit ? visitStart(f) : f.seen;
  const since = prevSeen ? {
    ts: prevSeen,
    sessions: f.sessions.filter((s) => s.endTs > prevSeen),
    docs: f.docs.filter((d) => d.mtime > prevSeen),
  } : null;
  return {
    // No home note yet (a folder with only tickets): its place is next to the folder, and
    // the first edit from the page creates it, so every note button works.
    ...brief(f), home: f.home || (f.folder && f.kind === 'feature' ? `${f.folder}.md` : null), homeMissing: !f.home, folder: f.folder, kv: f.kv, intro: f.intro, tickets: f.tickets.map((t) => ({ ...t, startPrompt: ticketPrompt(f, t, startDirs(f)[0]) })), tasks: f.tasks.map((t) => ({ ...t, startPrompt: taskPrompt(f, t, startDirs(f)[0]) })), startRules: planRules(key)?.rules || {},
    needsMeItems: needsMeItems(f), slug: f.slug, failed: checksOf(f).failed.map(({ id, title, signal }) => ({ id, title, ts: signal.validation.ts, text: signal.validation.text })),
    // The agent on each item: the newest session started for it that is still open.
    // A round session also works on every comment of its round; a session for one comment wins.
    running: runningOf(f),
    queue: featureItems(key, { build: visit }).items.filter((i) => !i.done).map(forPage), runDefault: launchDefaults(),
    outputs: outputsOf(f, sessions), startDirs: startDirs(f), worktree: worktreeInfo(f, repoChoices(vault.repos)), editor: config.editor, prompts: workflow().prompts || {}, vaultPath: config.vault, home_: os.homedir(),
    planDocs: [...new Set([f.home, ...f.docs.map((d) => d.rel).filter((r) => r.startsWith('Plans/') && !r.includes('/issues/'))].filter(Boolean))],
    driver: driverOf(f, sessions, vault.features.map((x) => x.key)),
    review: reviewOf(f), deliver: deliverOf(f), monitor: monitorOf(f), ticketReview: ticketReviewOf(f), cleanup: cleanupOf(f),
    decisions: f.decisions, questions: f.questions, docs: f.docs, workNotes: f.workNotes,
    sessionList: f.sessions, timeline, since, vaultName: config.vaultName,
    // The resume brief reads without a visit and must not start a summary build.
    summary: summaryOf(f, { build: visit }),
  };
}

// A signal needs the linked feature's stage names, without the rules, files or controls.
const sessionStages = (f) => f.stages.map(({ id, label, aliases }) => ({ id, label, aliases }));

export function sessions() {
  const { vault, sessions, ctx } = load();
  return sessions.map((s) => {
    const feats = vault.features.filter((f) => f.kind !== 'doc')
      .flatMap((f) => {
        const reasons = reasonsFor(s, f, ctx);
        if (!reasons.some((x) => STRONG.includes(x) || (s.provider === 'codex' && x === 'read'))) return [];
        return [{ key: f.key, title: f.title, reasons, stages: sessionStages(f) }];
      });
    return { ...sessionBrief(s, []), features: feats };
  }).sort((a, b) => (b.endTs || '').localeCompare(a.endTs || ''));
}

export async function session(id) {
  const { vault, sessions, ctx } = load();
  // A session started from the tool is known by its short id until its log is indexed.
  const s = findSessionById(sessions, id);
  const src = s && sessionSource(s.id);
  if (!s || (!src && !s.pendingLog && !s.external)) return null;
  const { summary, steps } = src ? await parseSession(src, { provider: s.provider, withSteps: true }) : { summary: s, steps: [] };
  const features = vault.features.flatMap((f) => {
    const reasons = reasonsFor(s, f, ctx);
    return reasons.length ? [{ key: f.key, title: f.title, kind: f.kind, reasons, stages: sessionStages(f) }] : [];
  });
  return {
    ...sessionBrief(s, []), tokens: summary.tokens, tools: summary.tools, skills: summary.skills, commands: summary.commands,
    subagentList: summary.subagents, filesWritten: summary.filesWritten, filesRead: summary.filesRead, version: summary.version,
    pendingLog: !src && !s.external, external: !!s.external, archived: !!src?.endsWith('.gz'), steps, features, home: os.homedir(), editor: config.editor, prs: summary.prs || [], vaultPath: config.vault,
    run: s.run && { prompt: s.run.prompt, output: s.run.output, item: s.run.item, model: s.run.model, effort: s.run.effort },
    lastMessage: lastMessageOf(steps), signals: summary.signals,
    recent: steps.flatMap((st) => st.actions).slice(-8).reverse().map((a) => ({ text: a.text || a.label, ts: a.ts, error: !!a.error })),
  };
}

// The last thing the agent said: when it is not working, this is usually why.
const lastMessageOf = (steps) => { const st = steps.at(-1); return st ? (st.reply || '').replace(/\s+/g, ' ').trim().slice(0, 400) : ''; };
// The same, and what the agent does now (its last tool call): for a session that works and has said nothing yet.
const lastOf = (steps) => ({ message: lastMessageOf(steps) });
export async function lastMessage(id) {
  const s = findSessionById(allSessions(), id);
  const src = s && sessionSource(s.id);
  return src ? lastMessageOf((await parseSession(src, { provider: s.provider, withSteps: true })).steps) : '';
}

// Where a session worked, from its own log: the git branches and the folders (worktrees) it was in.
// Null when its log cannot be found yet.
export async function sessionTies(id) {
  await ingest().catch(() => {});
  const s = findSessionById(allSessions(), id);
  const src = s && sessionSource(s.id);
  if (!src) return null;
  const { summary } = await parseSession(src, { provider: s.provider });
  return { branches: summary.gitBranches || [], cwds: summary.cwds || [] };
}

// ---- actions that leave the tool ---------------------------------------------

// The git repo a file belongs to, so the editor opens the file inside its project.
function projectOf(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
  }
  return null;
}

export const NO_EDITOR = 'No editor is set. Set `editor` in config.local.json (for example `code`).';

// The command that shows a file in the file manager, or null where the tool has none (Windows). macOS selects the file;
// `xdg-open` on Linux can only open the folder.
export function revealCommand(full, platform = process.platform) {
  if (platform === 'darwin') return { cmd: 'open', args: ['-R', full], what: 'Finder' };
  if (platform === 'linux') return { cmd: 'xdg-open', args: [path.dirname(full)], what: 'file manager' };
  return null;
}

// Open a file in the code editor (config.local.json "editor"), or show it in the file manager.
// Only files the tool already knows: notes in the vault and files a session wrote.
export function openPath({ path: p, how }) {
  if (how !== 'reveal' && !config.editor) throw new Error(NO_EDITOR);
  const full = path.resolve(String(p || ''));
  const known = (config.vault && full.startsWith(config.vault + path.sep)) || allSessions().some((s) => s.filesWritten.includes(full));
  if (!known || !fs.existsSync(full)) throw new Error('This file is gone, or the tool does not know it.');
  let cmd, args, missing;
  if (how === 'reveal') {
    const r = revealCommand(full);
    if (!r) throw new Error(`The tool cannot show a file in the file manager on ${process.platform}. The file is ${full}.`);
    ({ cmd, args } = r);
    missing = `The ${r.what} command "${cmd}" was not found on this machine. The file is ${full}.`;
  } else {
    const root = projectOf(full);
    cmd = config.editor;
    args = root ? [root, full] : [full];
    missing = `The editor command "${cmd}" was not found. Set \`editor\` in config.local.json.`;
  }
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout: 20_000 }, (err) => {
    if (err) return reject(new Error(err.code === 'ENOENT' ? missing : err.message));
    resolve({ ok: true, editor: config.editor });
  }));
}

const launching = new Set();

export async function startSession(opts, callbacks = {}) {
  if (opts.kind === 'guide' || Object.hasOwn(opts, 'guide')) opts = await guideLaunch(opts);
  const identity = JSON.stringify([opts.key, opts.item]);
  if (opts.dryRun || !opts.item) return launch(opts, callbacks);
  if (launching.has(identity)) throw new Error('This item is already starting.');
  launching.add(identity);
  try { return await launch(opts, callbacks); } finally { launching.delete(identity); }
}

async function launch({ key, cwd, prompt, name, item, claim, taskContext, kind, provider, model, effort, dryRun }, callbacks) {
  if (!dryRun && kind === 'task' && !taskContext) throw new Conflict('This task form needs to be reopened. Reload and try again.');
  const validateTask = () => {
    if (!dryRun && (claim != null || taskContext != null)) validateTaskClaim(claim, taskContext);
  };
  validateTask();
  const featureOf = (vault) => vault?.features.find((f) => f.key === key);
  const initial = key ? featureOf(scanVault()) : null;
  // The ticket button and older forms identify the ticket by its displayed
  // item. Bind that identity across waits, including research launches.
  const label = researchOfItem(item) ?? item;
  const matching = f => f?.tickets.filter(t => `${t.num} ${t.title}` === label) || [];
  const direct = !callbacks.fromQueue && (!kind || kind === 'ticket');
  const ticket = direct && matching(initial)[0];
  const checkTicket = f => {
    if (!direct) return;
    const matches = matching(f);
    if ((ticket || kind === 'ticket') && (matches.length !== 1 || matches[0].rel !== ticket?.rel))
      throw new Conflict('Ticket changed. Reload the feature.');
    if (matches[0]?.humanHold) throw new Conflict(matches[0].humanHold);
  };
  checkTicket(initial);
  // Older tabs send only the item label. Honor an explicit provider in the ticket there too.
  if (key && item && !provider) {
    provider = matching(initial)[0]?.note.provider;
  }
  provider ||= 'claude';
  const start = executorFor(provider, callbacks.fromQueue);
  const { dir, target } = launchFolder(cwd, initial?.worktrees);
  const executable = dryRun ? null : launchExecutable(provider, target);
  // Recheck after asynchronous preparation, including Codex model and thread setup.
  const validateLaunch = () => {
    const vault = callbacks.fromQueue ? load().vault : key ? scanVault() : null;
    callbacks.checkActive?.(vault);
    const current = featureOf(vault);
    checkTicket(current);
    if (initial && !current) throw new Error('This feature is no longer in the vault.');
    if (initial?.worktrees.length && !current.worktrees.length) throw new Error('The worktree assignment changed. Reload and try again.');
    if (launchFolder(dir, current?.worktrees).target !== target) throw new Error('The launch folder changed. Reload and try again.');
    if (executable && launchExecutable(provider, target)?.identity !== executable.identity) {
      throw new Error('The provider executable changed. Reload and try again.');
    }
    validateTask();
    // A stage form can outlive a workflow edit or withdrawn evidence. Check again
    // after any profile and duplicate-session waits, before dispatch.
    const step = kind || (item === CLEANUP_ITEM ? 'cleanup' : item);
    if (!callbacks.fromQueue && (step === 'pr' || item === OPEN_PR_ITEM || step === 'deliver' || item === DELIVER_ITEM)
        && (current?.prBlock || (current?.reviewBlock && current.stamped))) throw new Conflict(current.prBlock || current.reviewBlock + ' Review again.');
    if (!callbacks.fromQueue && ['deliver', 'monitor', 'cleanup'].includes(step)) {
      if (!key || !feature(key, { visit: false })?.[step]?.open) {
        throw new Conflict('This step is no longer available. Reload the feature and check its stage.');
      }
    }
  };
  // Readiness is checked here, not in a server gate, so the page button, MCP `do` and the queue share one refusal.
  const requireReady = (bad) => {
    if (bad?.status !== 'fail') return;
    const label = provider === 'claude' ? 'Claude' : provider === 'codex' ? 'Codex' : provider;
    throw new Error(`${label} is not ready in this folder: ${bad.name} — ${bad.message} ${bad.fix}`.trim());
  };
  if (!dryRun) {
    const { checks } = await preflightFor({ provider, dir, target, executable });
    requireReady(checks.find(c => c.status === 'fail'));
  }
  const checkTrust = async () => requireReady(await folderTrust(provider, dir, target));
  const validateDispatch = async (threadId) => {
    // A writer can arrive during the trust read. If trust changes during the
    // writer refresh, repeat the pair once so neither check uses stale data.
    if (threadId && callbacks.checkWriters) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const revision = codexTrustRevision();
        await checkTrust();
        await callbacks.checkWriters(threadId);
        if (revision === codexTrustRevision()) break;
        if (attempt === 2) throw new Error('Codex folder trust keeps changing. Check config.toml and try again.');
      }
    } else if (executable) await checkTrust();
    // Refresh after trust checks and again on resumed provider dispatch.
    const review = reviewOfItem(item);
    if (key && !callbacks.fromQueue && (review || ['pr', 'deliver'].includes(kind) || [OPEN_PR_ITEM, DELIVER_ITEM].includes(item))) {
      return withReview(key, () => {
        validateLaunch();
        const f = featureOf(scanVault());
        if (!f) throw new Conflict('Feature unavailable.');
        if ((kind === 'pr' || item === OPEN_PR_ITEM) && !feature(key, { visit: false })?.review.pr.open) throw new Conflict('Open PR is no longer available.');
        if (!dryRun && review && prompt.includes('**Code state:** ')) {
          const token = reviewToken(f, review.n);
          if (!token || !prompt.includes('**Code state:** ' + token) || f.rounds.some(r => r.n >= review.n) ||
              dir !== (f.worktrees[0]?.dir || mainOf(f.repo))) throw new Conflict('Review changed. Reload the feature.');
          issueReview(f, review.n, token);
        }
      });
    }
    validateLaunch();
  };
  if (String(prompt || '').includes(READING_REF)) { await profileNow(dir); prompt = String(prompt).split(READING_REF).join(profileRef(dir)); }
  const text = promptFor(provider, String(prompt || '').trim());
  if (!text) throw new Error('The prompt is empty.');
  model = String(model || '').trim(); effort = String(effort || '').trim();
  // One session per item: a second start for the same item while the first is still open
  // (a double click, or two buttons for the same work) would do the work twice.
  if (key && item && !dryRun) {
    for (const r of Object.values(allRuns())) {
      if (r.feature_key !== key || r.item !== item) continue;
      // Claude's live list, not the log index: a session that just started has no log yet. An external executor has
      // no list at all, so it is asked about this one session now (`refreshExternal`, the only caller: a page load
      // never runs an executor's command).
      const agent = ['claude', 'codex'].includes(r.provider) ? agentByPrefix(r.session_id) : await refreshExternal(r.session_id);
      if (agent === 'unknown') {
        if (r.provider === 'codex') {
          const last = allSessions().find((s) => s.id === r.session_id)?.codexTurn;
          if (!r.turn_id || last?.id !== r.turn_id || !['completed', 'failed', 'interrupted'].includes(last.status))
            throw new Error('A previous Codex launch for this item has an unknown outcome. Inspect its session before retrying.');
        } else {
          // An unobserved session of another provider holds the item: this tool cannot see whether it still works,
          // and a second start would do the work twice.
          throw new Error(`A previous ${r.provider} launch for this item has an unknown outcome (${r.session_id}). Inspect its session before retrying.`);
        }
      }
      const young = Date.now() - Date.parse(r.started_at) < 120_000;
      if (agent === 'working' || agent === 'waiting' || (young && !agent)) {
        throw new Error(`A session for "${String(item).slice(0, 80)}" is already open (${r.session_id.slice(0, 8)}), started ${Math.round((Date.now() - Date.parse(r.started_at)) / 1000)} s ago. Open it under Sessions.`);
      }
    }
  }
  if (callbacks.prepareBranch) {
    validateLaunch();
    await callbacks.prepareBranch(validateLaunch);
  }
  await validateDispatch();
  const result = await start({ key, item, dir, executable, text, name, model, effort, dryRun, validateTask: validateLaunch, validateDispatch, callbacks });
  if (!dryRun && claim) {
    // The session may already have edited this task. A failed claim must never cause a retry.
    try {
      validateTask();
      act({ action: 'task', file: claim.file, line: claim.line, to: 'doing' });
    } catch { /* The session is already running. */ }
  }
  return result;
}

// ---- queue items of one feature ------------------------------------------------

// A bullet that stays empty after the fill (`- {worktree}` outside a feature worktree) is dropped. `{tool}`: the folder of this clone.
export const fillTpl = (tpl, vars) => fillPrompt(tpl, { vault: config.vault, tool: ROOT, ...vars });

// `{profile}` and `{worktree}` of the prompts that work in a repo. A session in a feature's worktree is told so: Claude
// tried to enter or make another worktree there (2026-12-07). Outside a feature worktree the line is empty.
export const TREE_RULE = "This folder is already this feature's git worktree: work here, do not enter or make another worktree.";
// While the loader has not answered for the folder (after a restart), a prompt must not say "none: defaults": that tells the
// session the repo has no profile. It names READING_REF instead, and `launch` swaps in the real file once `profileNow` knows it.
export const READING_REF = '(being read: the start fills in the file)';
export const profileRef = (dir) => {
  if (!dir) return 'none: defaults';
  const p = profileOf(dir);
  return p.reading ? READING_REF : profileReference(p);
};
export const rulesVars = (f, dir) => ({ profile: profileRef(dir), worktree: dir && f?.worktrees?.some((w) => w.dir === dir) ? TREE_RULE : '' });

// An item as the page gets it: without the long text the model picker reads.
export const forPage = ({ runInput, vars, ...i }) => i;

// Research before building (`researchOf` in src/vault.mjs). An item marked "research first" changes with its phase:
//   research  a research session comes first: the research prompt, a pick for a session that only reads
//             (the `model:` / `effort:` lines of the note still win, as for the build),
//             and no claim of the task line (the line stays open for the build)
//   answers   it waits for my answers: not ready, so no queue takes it
//   build     the normal prompt, with the findings and my answers at the end
// `item` holds runInput, prompt, ready and why; `run` is added here, from the input of the phase.
function staged(item, r, { kind, path: file, build }) {
  const phase = !item.done && r?.phase ? r.phase : null;
  const out = { ...item, phase, research: r || null };
  const prompts = workflow().prompts || {};
  const ticket = kind === 'ticket';
  if (phase === 'research') {
    out.prompt = fillTpl(prompts.research, {
      ...item.vars, title: item.label, path: file, doneWhen: item.doneWhen || (ticket ? 'see the ticket file' : 'see the note'),
      where: ticket ? 'in the ticket file, in a section `## Research` at its end (make it if there is none), as list lines that start with `- `'
        : 'under the item line in the note, as sub-lines indented like its other sub-lines (two spaces, then `- `)',
      mark: ticket ? 'the line `**Research:** first` to `**Research:** done`' : 'the sub-line `research: first` to `research: done`',
    });
    out.runInput = { text: `A research session before the build: it reads the code and the notes, writes findings and questions, and changes no code.\n\n${item.runInput.text}`, note: { ...item.runInput.note } };
  } else if (phase === 'answers' && out.ready) {
    Object.assign(out, { ready: false, why: waitsWhy(r) });
  } else if (phase === 'build') {
    out.prompt = `${item.prompt}\n\n${fillTpl(prompts.researched, { notes: researchNotes(r) })}`;
  }
  const restriction = queueRestriction(out.runInput.note?.provider);
  if (out.ready && restriction) Object.assign(out, restriction, { ready: false });
  out.run = runOf(out.runInput, { build: build && out.ready });
  return out;
}

// The findings and the questions with my answers, as lines for a build prompt.
export const researchNotes = (r) => [
  ...r.findings.map((x) => `- Finding: ${x}`),
  ...r.questions.map((q) => `- Question: ${q.text}\n  My answer: ${q.answer || '(none)'}`),
].join('\n') || '- No findings and no questions.';

// What the picker reads for a ticket: its title and the start of its file.
const ticketRunInput = (t) => ({ text: `Ticket: ${t.num} ${t.title}\n\n${(readDoc(t.rel) || '').slice(0, 4000)}`, note: t.note });

// The start prompt of a ticket or a task for a folder; the queue items and the feature page's fallback share it.
const ticketPrompt = (f, t, dir) => fillTpl(workflow().prompts?.ticket, { ...rulesVars(f, dir), slug: f.slug || f.repo, num: t.num, title: t.title, path: `${config.vault}/${t.rel}` });
const taskPrompt = (f, t, dir) => fillTpl(workflow().prompts?.task, {
  ...rulesVars(f, dir), title: t.label, path: `${config.vault}/${t.file}`, doneWhen: t.sub.find((x) => x.key === 'done when')?.value || 'see the note',
});

// The work of one feature as queue items: tickets in number order, then its #ai tasks.
// `ready` = an agent can start it now. `done` = the queue may move on to the next one.
// `run` = the model and effort it starts with; with `build`, open items without a pick get one.
// `vault`: an already scanned vault (the AI tasks page reads every feature at once).
export function featureItems(key, { build = false, vault = load().vault } = {}) {
  const f = vault.features.find((x) => x.key === key);
  if (!f) return null;
  const byNum = Object.fromEntries(f.tickets.map((t) => [t.num, t]));
  const tickets = f.tickets.map((t) => {
    const { dir, why: noDir } = placeOf(f, t.repo);
    const why = t.owner === 'me' || t.state === 'needs-me' ? 'needs you' : t.humanHold ? t.humanHold
      : t.state === 'blocked' ? `blocked by ${t.blockedBy.join(', ')}` : t.state === 'doing' ? 'already in progress' : noDir;
    const done = t.state === 'done' || t.state === 'review' || t.state === 'cancelled';
    const item = staged({
      runInput: ticketRunInput(t),
      id: t.rel, kind: 'ticket', label: `${t.num} ${t.title}`, doc: t.rel, dir, repo: t.repo || f.repo, featureKey: f.key, done, ready: !done && !why, why: done ? null : why, vars: rulesVars(f, dir),
      prompt: ticketPrompt(f, t, dir),
    }, t.research, { kind: 'ticket', path: `${config.vault}/${t.rel}`, build });
    // Blocked only by other open tickets of this feature: a run starts it once they are done
    // (`runOrder`). Not when it will still need me: my answers, another provider, no folder.
    const provider = item.runInput.note?.provider;
    item.after = t.state === 'blocked' && !t.humanHold && t.owner !== 'me' && !noDir && item.phase !== 'answers' && !queueRestriction(provider)
      ? t.blockedBy.filter((n) => byNum[n] && byNum[n].state !== 'done').map((n) => byNum[n].rel) : [];
    return item;
  });
  const tasks = f.tasks.filter((t) => t.owner === 'ai' && t.state !== 'cancelled').map((t) => {
    const sub = Object.fromEntries(t.sub.map((s) => [s.key, s.value]));
    // The `repo:` line is read as `scanQueue` reads it (`taskRepo`): backticks off, `none` = no code repo.
    const repo = taskRepo(t), code = repo === 'none' ? null : repo;
    const { dir: where, why: noWhere } = repo === 'none' ? { dir: null, why: 'repo: none, not work in a code repo' } : placeOf(f, code);
    const done = t.state === 'done';
    const why = t.state === 'blocked' ? `blocked: ${t.blockedWhy}` : t.state === 'doing' ? 'already in progress' : !sub['done when'] ? 'no "done when:" line' : noWhere;
    return staged({
      id: `${t.file}#${t.label}`, kind: 'task', label: t.label, doc: t.file, dir: where, repo: code || f.repo, featureKey: f.key, done, ready: !done && !why, why: done ? null : why,
      doneWhen: sub['done when'] || null, line: t.line, text: t.text, first: rankOf(t.text) <= 2, runInput: taskRunInput(t), vars: rulesVars(f, where),
      prompt: taskPrompt(f, t, where),
    }, t.research, { kind: 'task', path: `${config.vault}/${t.file}`, build });
  });
  // Tasks keep the order of their lines, but a marked one goes first (same rule as /next-ai-task),
  // also before the tickets. Then the tickets, then the other tasks.
  const byRank = (a, b) => rankOf(a.text) - rankOf(b.text);
  tasks.sort(byRank);
  const items = [...tasks.filter((t) => t.first), ...tickets, ...tasks.filter((t) => !t.first)];
  if (kvOf(f, /^closed/i)) for (const i of items) if (!i.done) Object.assign(i, { ready: false, manualStart: false, after: [], why: 'the feature is closed' });
  return { title: f.title, items };
}

// ---- review rounds --------------------------------------------------------------

// The same target is checked again when saving a round.
// `open` = comments still to fix (to do, in progress). `blocked` = comments that wait for me;
// no fix session takes them. `ready` = open comments a fix session can start on now.
function reviewOf(f) {
  const folder = reviewFolder(f);
  const all = f.rounds.flatMap((r) => r.comments);
  const open = all.filter((c) => c.state !== 'done' && c.state !== 'blocked').length;
  const blocked = all.filter((c) => c.state === 'blocked').length;
  const answers = all.filter((c) => c.state === 'todo' && c.research?.phase === 'answers').length;
  const nextRound = Math.max(0, ...f.rounds.map((r) => r.n)) + 1;
  const lean = (c) => ({ id: `${c.file}#${c.label}`, line: c.line, text: c.text, label: c.label, state: c.state, result: c.result, blockedWhy: c.blockedWhy, doneDate: c.doneDate, research: c.research });
  return {
    stateToken: reviewToken(f, nextRound),
    canWrite: !!folder, folder, canConfirm: reviewFacts(f).built && !open && !blocked && !kvOf(f, /^closed/i), base: baseOf(f), bases: treeBases(f), rules: Object.fromEntries((f.worktrees || []).filter((w) => w.dir).map((w) => [w.dir, rulesVars(f, w.dir)])), rulesMain: rulesVars(f, placeOf(f).dir), nextRound, item: reviewItem(nextRound, f.repo), items: Object.fromEntries((f.worktrees || []).filter((w) => w.dir).map((w) => [w.dir, reviewItem(nextRound, w.repo)])), open, blocked, answers, pr: prOf(f),
    ready: open ? fixItems(f.key).items.filter((i) => i.ready && !i.done).length : 0,
    rounds: f.rounds.map((r) => ({ n: r.n, repo: r.repo, kind: r.kind, id: `fixall:${f.key}#round-${r.n}`, rel: r.rel, date: r.date, mtime: r.mtime, done: r.done, total: r.total, status: r.status, comments: [...r.comments, ...r.dropped].map(lean) })),
  };
}

// The PR step of the review: "Open PR ›" (a session runs the profile's `[review] pr` in the feature's worktree, which
// pushes the branch, opens the PR and writes `**PR:** <url>` in the home note) and "Read PR comments ›" (`src/prcomments.mjs`).
// `step` = `review.pr` of the repo's profile (null: no PR button). `open` = "Open PR ›" is offered: a repo with a
// remote, every ticket done, the last round clean, no PR link yet, not closed, a folder to run in. `prompt` = its prompt.
export const OPEN_PR_ITEM = 'open PR';
function prOf(f) {
  // Neither the PR button nor the manual PR hint applies after verified direct delivery.
  if (f.release) return { step: null, remote: false, urls: [], open: false, why: `direct release ${f.release.tag} verified`,
    item: OPEN_PR_ITEM, prompt: null, reading: false };
  const s = prStepOf(f);
  if (f.reviewBlock && f.stamped) return { step: null, remote: s.remote, urls: s.urls, open: false,
    why: f.reviewBlock, item: OPEN_PR_ITEM, prompt: null, reading: false };
  const place = placeOf(f);
  const prof = profileOf(place.dir || path.join(config.projectsDir, f.repo));
  const step = String(prof.config?.review?.pr || '').trim() || null;
  const closed = !!kvOf(f, /^closed/i);
  const needsLink = s.remote && s.built && s.clean && !s.urls.length && !closed;
  const open = !!step && needsLink && !!place.dir;
  const why = !step || s.urls.length || closed ? null : !s.remote ? 'the repo has no remote'
    : !s.built ? 'not every ticket or task is done' : !s.clean ? 'the last review round has open comments, or there is no round yet' : place.why;
  const last = f.rounds[0]?.n || null;
  const prompt = open ? fillTpl(workflow().prompts?.openPr, {
    title: f.title, path: `${config.vault}/${f.home}`, round: last, step,
    how: step.startsWith('/') ? 'It is a skill: use it.' : 'It is a shell command: run it in this folder.',
    branch: f.worktrees.find((w) => w.repo === f.repo)?.branch || 'the branch this folder is on',
    ...rulesVars(f, place.dir),
  }) : null;
  return { step, remote: s.remote, urls: s.urls, needsLink: f.kind === 'feature' && needsLink,
    open, why, item: OPEN_PR_ITEM, prompt, reading: !!prof.reading };
}

// The deliver step: "Deliver ›" in stage Deliver opens the start form with the repo's own deliver rules (the profile's
// `[deliver] doc`, `method`, `merge`). The agent merges only when `[deliver] merge` is `agent` or the box "Agent may merge"
// of the start form is ticked: the form swaps `rules.stop` for `rules.merge` in the prompt. The tool itself never merges.
// `prompt` = the prompt with the profile's merge rule; `promptMerge` = the same with the box ticked.
export const DELIVER_ITEM = 'deliver';
// The part of the stop rule that depends on the repo: a repo with a remote can push, one with no remote cannot.
const READY_REMOTE = 'the branch is pushed, and the PR (or the branch, when there is no PR) is ready to merge';
const READY_LOCAL = 'and every change is committed on the branch, ready for me to merge locally. This repo has no remote: do not push and do not open a PR';
function deliverOf(f) {
  const here = f.stages.some((s) => s.state === 'current' && s.done === 'delivered');
  const place = placeOf(f);
  const prof = profileOf(place.dir || path.join(config.projectsDir, f.repo));
  const cfg = prof.config?.deliver || {};
  const method = String(cfg.method || '').trim() || null;
  const doc = String(cfg.doc || '').trim() || null;
  const byProfile = cfg.merge === 'agent';
  const closed = !!kvOf(f, /^closed/i);
  const why = !here || closed ? null : f.workflowBlock || f.deliveryBlock || f.prBlock || (f.stamped && f.reviewBlock) || place.why;
  const open = here && !closed && !why && !!place.dir;
  const tpl = workflow().prompts || {};
  const rules = {
    // The session runs in the feature's own repo (`placeOf(f)`): only that repo's remote says whether it can push. A PR or a
    // remote of another repo of the feature does not.
    stop: fillTpl(tpl.deliverStop, { ready: hasRemote(mainOf(f.repo)) ? READY_REMOTE : READY_LOCAL }),
    merge: fillTpl(tpl.deliverMerge, { why: byProfile ? 'the profile says `[deliver] merge = agent`' : 'I ticked "Agent may merge" in the start form' }),
  };
  const urls = prStepOf(f).urls;
  // Point to the agreed work and evidence. Never interpolate untrusted ticket or round text.
  const folder = reviewFolder(f);
  const latest = f.rounds.find(r => r.kind === 'code' && (!r.repo || r.repo === f.repo));
  const build = (mergeRule) => fillTpl(tpl.deliver, {
    ticketsDir: folder ? `${config.vault}/${folder}/issues` : 'no ticket folder',
    codeRound: latest && folder ? `${config.vault}/${latest.rel}` : 'no matching round identified',
    title: f.title, path: `${config.vault}/${f.home}`,
    branch: f.worktrees.find((w) => w.repo === f.repo)?.branch || 'the branch this folder is on',
    pr: urls.length ? urls.join(' ') : 'none (no PR: deliver the branch)',
    doc: doc ? `\`${doc}\` (a path in the repo, or a skill: read it, or use it)` : 'none named in the profile: use the repo\'s CLAUDE.md / AGENTS.md',
    method: method ? `\`${method}\`` : 'none named in the profile: take it from the deliver doc',
    ...rulesVars(f, place.dir), mergeRule,
  });
  return {
    open, why, item: DELIVER_ITEM, merge: byProfile ? 'agent' : 'me', method, doc, rules,
    prompt: open ? build(byProfile ? rules.merge : rules.stop) : null,
    promptMerge: open ? build(rules.merge) : null,
    profile: profileLabel(prof), reading: !!prof.reading,
  };
}

// The monitor step: "Monitor ›" in stage Monitor opens the start form with the repo's own monitor rules (the profile's
// `[monitor] success`, `tools`, `doc`). The agent chooses how to check (now, an MCP query, a scheduled re-check with its
// own tools) and writes the result in the home note: `**Monitored:** YYYY-MM-DD ok|failed <what it saw>`, plus an open
// `#me` task when it failed or must look again. An `ok` line ends the stage (`monitored` in `src/vault.mjs`); the tool
// writes nothing for it.
export const MONITOR_ITEM = 'monitor';
const DEFAULT_SUCCESS = 'the first production run after the merge succeeded';
function monitorOf(f) {
  const here = f.stages.some((s) => s.state === 'current' && s.done === 'monitored');
  const place = placeOf(f);
  const prof = profileOf(place.dir || path.join(config.projectsDir, f.repo));
  const cfg = prof.config?.monitor || {};
  const success = f.monitoring
    ? 'The independent stable verifier must confirm Linux CI on main and a pre-install Mac test of the same tagged revision, installed commit, MCP and board smoke checks. A note alone cannot pass this gate.'
    : String(cfg.success || '').trim() || DEFAULT_SUCCESS;
  const tools = (Array.isArray(cfg.tools) ? cfg.tools : []).map((t) => String(t).trim()).filter(Boolean);
  const doc = String(cfg.doc || '').trim() || null;
  const closed = !!kvOf(f, /^closed/i);
  const open = here && !closed && !f.workflowBlock && !!place.dir;
  const why = !here || closed ? null : f.workflowBlock || place.why;
  const urls = prStepOf(f).urls;
  const prompt = open ? fillTpl(workflow().prompts?.monitor, {
    title: f.title, path: `${config.vault}/${f.home}`,
    branch: f.worktrees.find((w) => w.repo === f.repo)?.branch || 'the branch this folder is on',
    pr: f.release ? `none, direct release ${f.release.tag} at ${f.release.commit}` : urls.length ? urls.join(' ') : 'none',
    success,
    tools: tools.length ? tools.map((t) => `\`${t}\``).join(', ') : 'none named in the profile: use what the repo\'s docs name, or what you have (an MCP, logs, a query)',
    doc: doc ? `\`${doc}\` (a path in the repo, or a skill: read it, or use it)` : 'none named in the profile: use the repo\'s CLAUDE.md / AGENTS.md',
    ...rulesVars(f, place.dir), today: todayOf(),
  }) : null;
  const instructions = open && f.monitoring ? prompt + '\n\nProject override: Read docs/releases.md. Report the exact CI state and hand off the stable update to the external coordinator. Never stop this server or write Monitored ok yourself. Current gate: ' + f.monitoring.status : prompt;
  return { open, why, item: MONITOR_ITEM, success, tools, doc, prompt: instructions, profile: profileLabel(prof), reading: !!prof.reading };
}

// The ticket review step: "Review tickets ›" on the Work tab starts a session that reviews the tickets before the build
// with two subagent reviewers and writes a round file with `**Kind:** tickets` (the fix of it is a change to notes). It
// shows for a feature that is not closed, has a folder to run in and a ticket that is not done or cancelled. `primary`:
// nothing is started yet (no ticket doing, in review or done), no tickets round and no session of this item.
export const TICKET_REVIEW_ITEM = 'review tickets';
function ticketReviewOf(f) {
  if (f.kind !== 'feature') return null;
  const closed = !!kvOf(f, /^closed/i);
  const left = f.tickets.some((t) => !['done', 'cancelled'].includes(t.state));
  const place = placeOf(f);
  const open = !closed && left && !!f.folder && !!place.dir;
  const why = closed || !left ? null : !f.folder ? 'this feature has no folder' : place.why;
  const started = f.tickets.some((t) => ['doing', 'review', 'done'].includes(t.state));
  const primary = open && !started && !f.rounds.some((r) => r.kind === 'tickets') && !f.sessions.some((s) => s.item === TICKET_REVIEW_ITEM);
  const round = Math.max(0, ...f.rounds.map((r) => r.n)) + 1;
  const dirs = (f.worktrees || []).filter((w) => w.dir).map((w) => w.dir);
  const promptFor = (dir) => fillTpl(workflow().prompts?.ticketReview, {
    title: f.title, key: f.key, path: `${config.vault}/${f.home || `${f.folder}.md`}`, folder: `${config.vault}/${f.folder}`, reviewsDir: `${config.vault}/${f.folder}/reviews`,
    round, ...rulesVars(f, dir),
  });
  const prompt = open ? promptFor(place.dir) : null;
  return { open, why, primary, item: TICKET_REVIEW_ITEM, prompt, rules: open ? Object.fromEntries(dirs.map((d) => [d, rulesVars(f, d)])) : {}, rulesMain: open ? rulesVars(f, place.dir) : null };
}

// The done step: a feature whose Monitor is done (stage Done) gets one cleanup list. Rows: (1) every worktree removed
// (the existing "Remove worktree"), (2) tickets closed: vault tickets done or cancelled; the tracker keys the home note
// names (`trackerKeys` of `src/markers.mjs`) are a plain list, the tool reads no status of them, (3) the profile's `[done] steps`,
// (4) the `**Closed:**` line ("Close feature"). "Clean up ›" opens the start form for
// a session in the repo's main checkout (the worktree is gone by then): it closes the tickets and runs the steps.
// The tool writes nothing for it. Steps have no fact of their own: they count as run when a cleanup session ended.
export const CLEANUP_ITEM = 'clean up';
// A cleanup session that is not working or waiting any more has ended (the log may say it failed: its result is in the note).
export const cleanupRan = (sessions) => sessions.some((s) => s.item === CLEANUP_ITEM && s.agent !== 'working' && s.agent !== 'waiting');
function cleanupOf(f) {
  if (f.kind !== 'feature' || !f.finished) return null;
  const closed = !!kvOf(f, /^closed/i);
  const prof = profileOf(path.join(config.projectsDir, f.repo));
  const steps = (Array.isArray(prof.config?.done?.steps) ? prof.config.done.steps : []).map((x) => String(x).trim()).filter(Boolean);
  const trees = f.worktrees.map((w) => ({ repo: w.repo, folder: homeShort(w.dir), exists: fs.existsSync(w.dir) }));
  const vaultOpen = f.tickets.filter((t) => !['done', 'cancelled'].includes(t.state)).map((t) => ({ rel: t.rel, title: t.title, state: t.state }));
  const keys = f.home ? trackerKeys(readDoc(f.home)) : [];
  const ticketsDone = vaultOpen.length === 0;
  const ran = cleanupRan(f.sessions);
  const stepsDone = steps.length === 0 || ran;
  const dir = path.join(config.projectsDir, f.repo);
  const hasDir = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  const open = !closed && trees.length === 0 && hasDir && !(ticketsDone && stepsDone);
  const why = closed || open || (ticketsDone && stepsDone) ? null
    : trees.length ? 'remove the worktree first' : 'no folder for this repo under the projects folder';
  const prompt = open ? fillTpl(workflow().prompts?.cleanup, {
    title: f.title, path: `${config.vault}/${f.home}`, dir, vault: config.vault,
    branch: featureBranch(prof, f.slug),
    tickets: vaultOpen.length ? vaultOpen.map((t) => `\`${config.vault}/${t.rel}\``).join(', ') : 'none',
    keys: keys.join(', ') || 'none',
    steps: steps.length ? steps.map((x, i) => `${i + 1}. \`${x}\``).join('\n') : 'none in the profile',
    profile: profileReference(prof), today: todayOf(),
  }) : null;
  return {
    open, why, item: CLEANUP_ITEM, dir: open ? dir : null, prompt, closed, steps, ran, profile: profileLabel(prof), reading: !!prof.reading,
    done: closed || (trees.length === 0 && ticketsDone && stepsDone),
    rows: { worktrees: { done: trees.length === 0, list: trees }, tickets: { done: ticketsDone, vault: vaultOpen, keys },
      steps: { done: stepsDone, list: steps, ran }, closed: { done: closed } },
  };
}

// What the fix prompts say about pushing (`{push}`): a round read from a PR pushes to that PR; every other round does not push.
const pushRule = (r) => (r.kind === 'tickets' ? 'Do not push.' : r.prs?.length
  ? `This round comes from the PR ${r.prs.join(' ')}: push your commits to the PR branch (the branch this folder is on) with \`git push\`. Never force-push, never merge, never push to the default branch.`
  : 'Do not push.');

// `{ticketsRule}` of the fix prompts: empty for a code round (the bullet is dropped).
export const TICKETS_RULE = 'This round reviews the tickets, not code. The fix is a change to the ticket and spec files in the vault. Make no code change, no commit and no push in the repo. Leave every ticket status unchanged, including `needs-human (ticket review round N)`. Even after resolving the last blocker, only the owner can release the hold.';
const ticketsRule = (r) => (r.kind === 'tickets' ? TICKETS_RULE.replace('round N)', `round ${r.n})`) : '');
// `{commitRule}` of the fix prompts (`prompts.<name>Commit`): empty for a tickets round, which makes no commit.
const commitRule = (r, name) => (r.kind === 'tickets' ? '' : fillTpl(workflow().prompts?.[name], { push: pushRule(r) }));

// The open comments of all rounds as queue items, oldest round first: one fix session each.
// Same shape as a task item, so the queue runs them with the same checks.
// The same comments as one item per round: one session fixes the whole round, comment by
// comment. It keeps what it learned about the code, so it is faster and cheaper than a fresh
// session per comment. The round is done when no comment is left open (ticked or blocked).
export function fixRounds(key, { build = false } = {}) {
  const { vault } = load();
  const f = vault.features.find((x) => x.key === key);
  if (!f) return null;
  const tpl = (workflow().prompts || {}).fixAll;
  const closed = !!kvOf(f, /^closed/i);
  const fixTpl = (workflow().prompts || {}).fix;
  const items = [...f.rounds].reverse().flatMap((r) => {
    // A round with a `**Repo:**` line runs in the feature's worktree of that repo; one with none, in its own repo's.
    const place = placeOf(f, r.repo);
    const { dir, why: noDir } = place;
    // A comment marked "research first" gets its own research session before the round session.
    // Until I answer its questions, the round session leaves it out.
    const todo = r.comments.filter((c) => c.state === 'todo');
    const first = todo.filter((c) => c.research?.phase === 'research').map((c) => fixItem(f, r, c, place, closed, fixTpl, build));
    const open = todo.filter((c) => !c.research || c.research.phase === 'build');
    const working = r.comments.filter((c) => c.state === 'doing');
    const blocked = r.comments.filter((c) => c.state === 'blocked').map((c) => ({ label: c.label, why: c.blockedWhy }));
    const done = !open.length && !working.length;
    const why = closed ? 'the feature is closed' : !open.length && working.length ? 'its comments are already in progress' : noDir;
    // Label and pick input come from all comments of the round, not the open ones: they stay the same
    // while comments get fixed, so one round has one pick and one name in the queue log.
    const label = `Review round ${r.n}: ${r.comments.length} comment${r.comments.length === 1 ? '' : 's'}`;
    const runInput = taskRunInput({ label: `Fix ${r.comments.length} review comments in one session: ${r.comments.map((c) => c.label).join(' | ')}`.slice(0, 1500), sub: [] });
    const list = open.map((c, i) => `${i + 1}. ${c.label}${c.research ? `\n   Research done before this run, with my answers:\n${researchNotes(c.research).replace(/^/gm, '   ')}` : ''}`).join('\n');
    return [...first, {
      id: `fixall:${f.key}#round-${r.n}`, kind: 'batch', round: r.n, blocked, label, doc: r.rel, dir, repo: r.repo || f.repo, featureKey: f.key,
      done, ready: !done && !why, why: done ? null : why, runInput, run: runOf(runInput, { build: build && !done && !why }),
      doneWhen: `every comment of round ${r.n} is ticked or marked blocked`,
      prompt: fillTpl(tpl, { ...rulesVars(f, dir), round: r.n, feature: f.title, path: `${config.vault}/${r.rel}`, list, push: pushRule(r), commitRule: commitRule(r, 'fixAllCommit'), ticketsRule: ticketsRule(r) }),
    }];
  });
  return { title: `Review fixes in one session: ${f.title}`, items };
}

export function fixItems(key, { build = false } = {}) {
  const { vault } = load();
  const f = vault.features.find((x) => x.key === key);
  if (!f) return null;
  const tpl = (workflow().prompts || {}).fix;
  const closed = !!kvOf(f, /^closed/i);
  const items = [...f.rounds].reverse().flatMap((r) => { const place = placeOf(f, r.repo); return r.comments.map((c) => fixItem(f, r, c, place, closed, tpl, build)); });
  return { title: `Review fixes: ${f.title}`, items };
}

// One review comment as a queue item: a fix session, or first its research session.
function fixItem(f, r, c, { dir, why: noDir }, closed, tpl, build) {
  const done = c.state === 'done';
  const why = closed ? 'the feature is closed' : c.state === 'blocked' ? `blocked: ${c.blockedWhy}` : c.state === 'doing' ? 'already in progress' : noDir;
  return staged({
    id: `${c.file}#${c.label}`, kind: 'fix', round: r.n, label: c.label, line: c.line, text: c.text, doc: c.file, dir, repo: r.repo || f.repo, featureKey: f.key,
    done, ready: !done && !why, why: done ? null : why, runInput: taskRunInput(c), vars: rulesVars(f, dir),
    prompt: fillTpl(tpl, { ...rulesVars(f, dir), round: r.n, feature: f.title, path: `${config.vault}/${c.file}`, title: c.label, push: pushRule(r), commitRule: commitRule(r, 'fixCommit'), ticketsRule: ticketsRule(r) }),
  }, c.research, { kind: 'fix', path: `${config.vault}/${c.file}`, build });
}

// ---- all #ai tasks, grouped by project ------------------------------------------

// Tasks in notes that belong to no feature (Inbox, topic notes), for one repo, as queue items.
export function looseItems(repo, { build = false, vault = load().vault } = {}) {
  const owner = ownerOf(vault);
  const tpl = workflow().prompts?.task || '{title}';
  return scanQueue().filter((t) => t.repo === repo && !owner(t.file)).map((t) => staged({
    id: `${t.file}#${t.label}`, kind: 'task', label: t.label, line: t.line, text: t.text, doc: t.file, dir: t.dir, repo: t.repo, week: t.week, doneWhen: t.doneWhen,
    featureKey: 'queue', done: false, first: rankOf(t.text) <= 2, ready: t.ready, why: t.why, runInput: t.runInput,
    vars: rulesVars(null, t.dir), prompt: fillTpl(tpl, { ...rulesVars(null, t.dir), title: t.label, path: `${config.vault}/${t.file}`, doneWhen: t.doneWhen }),
  }, t.research, { kind: 'task', path: `${config.vault}/${t.file}`, build }));
}

// Every open #ai task of the vault, in groups: one per feature, one per repo for tasks in
// other notes, and one for tasks that name no repo. A group is what a queue runs.
export function taskGroups() {
  const { vault } = load();
  const owner = ownerOf(vault);
  // A task of a feature is ready when its queue can start it: `featureItems` places it in the
  // feature's worktree of its repo (`placeOf`), while `scanQueue` knows only `<projects>/<repo>`.
  const queues = new Map();
  const queued = (f, id) => {
    if (!queues.has(f.key)) queues.set(f.key, new Map((featureItems(f.key, { vault })?.items || []).map((i) => [i.id, i])));
    return queues.get(f.key).get(id);
  };
  const groups = new Map();
  for (const t of scanQueue()) {
    const f = owner(t.file);
    if (f && kvOf(f, /^closed/i)) continue;
    const q = f ? queued(f, `${t.file}#${t.label}`) : null;
    const key = f ? f.key : t.repo ? `repo:${t.repo}` : 'none';
    if (!groups.has(key)) {
      groups.set(key, {
        key, kind: f ? 'feature' : t.repo ? 'repo' : 'none', repo: f ? f.repo : t.repo || null,
        title: f ? f.title : t.repo ? `${t.repo}: tasks in other notes` : 'No project named', tasks: [],
      });
    }
    // A feature task the queue of its feature does not list cannot start: the same rule as `startLookup`.
    const [ready, why] = q ? [q.ready, q.why] : f ? [false, NOT_IN_QUEUE] : [t.ready, t.why];
    groups.get(key).tasks.push({ label: t.label, file: t.file, ready, why, week: t.week, doneWhen: t.doneWhen, phase: t.research?.phase || null });
  }
  const list = [...groups.values()].map((g) => ({ ...g, ready: g.tasks.filter((t) => t.ready).length, urgent: g.tasks.some((t) => t.week === 'now') }));
  list.sort((a, b) => (a.kind === 'none') - (b.kind === 'none') || b.urgent - a.urgent || b.ready - a.ready || a.title.localeCompare(b.title));
  return { groups: list, total: list.reduce((n, g) => n + g.tasks.length, 0) };
}

// ---- stages that move by themselves --------------------------------------------

// When a stage moved on by itself (monitoring went well), write the new stage into the home
// note, so the note says the same as the tool. Runs after notes change.
export function writeMovedStages() {
  for (const f of scanVault().features) {
    if (!f.moved || !f.home) continue;
    try {
      act({ action: 'key', file: f.home, key: 'Stage', value: f.moved.to }, { auto: true, feature: f });
    } catch { /* the note is being edited: next change tries again */ }
  }
}

// ---- skills a session can use --------------------------------------------------

// Skills the session will see: the user's (~/.claude/skills) and the repo's (<folder>/.claude/skills).
// Name and the first sentence of the description, read from each SKILL.md front matter.
export function skillsFor(dir) {
  const roots = [[path.join(os.homedir(), '.claude', 'skills'), 'yours']];
  const d = path.resolve(String(dir || ''));
  if (d.startsWith(os.homedir() + path.sep) && fs.existsSync(d)) roots.push([path.join(d, '.claude', 'skills'), 'this repo']);
  const out = new Map();
  for (const [root, where] of roots) {
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const n of names) {
      let md = '';
      try { md = fs.readFileSync(path.join(root, n, 'SKILL.md'), 'utf8'); } catch { continue; }
      const front = md.match(/^---\n([\s\S]*?)\n---/)?.[1] || '';
      const name = front.match(/^name:\s*(.+)$/m)?.[1].trim() || n;
      const about = (front.match(/^description:\s*(.+)$/m)?.[1] || '').replace(/^["']|["']$/g, '').split(/(?<=\.)\s/)[0].slice(0, 160);
      out.set(name, { name, about, where });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}
