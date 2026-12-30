import { queuedCodexTurn } from './queue-turn.mjs';
import { codexLive, codexLives } from './codex-runtime.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config, workflow } from './config.mjs';
import { taskState, ticketResearchNow, waitsWhy } from './vault.mjs';
import { startSession, featureItems, fixItems, looseItems, lastMessage, sessionTies, forPage, fixRounds, researchItem } from './model.mjs';
import { runNow } from './pick.mjs';
import { notify } from './events.mjs';
import { readRuns, writeRuns, begin, blank, isActive, holderOf, runOrder } from './runs.mjs';
import { addQueueRun, queueRunEvent, backfillQueueRuns, ingest } from './store.mjs';
import { onlyLynceusCalls } from './live.mjs';
import { sessionIdentity } from './session-id.mjs';
import { checksOf, profileNow, profileSource, featureBranch } from './profile.mjs';
import { limitSpent } from './usage.mjs';

// Runs work items one after another, each in a fresh background session in its repo folder.
// A queue always belongs to one project: a feature (its tickets, then its #ai tasks), or
// `repo:<name>` (the #ai tasks of that repo that sit in notes outside any feature), or
// `fix:<feature>` (the open comments of its review rounds, one fix session each), or
// `fixall:<feature>` (the same comments, one session per round).
//
// Tasks are written at different times and name no order, so safety does not come from a
// plan of dependencies. It comes from checks at run time:
//   - one writer per folder: an item starts only when no other session works in that folder
//   - a clean start: an item starts only when git has no uncommitted change
//   - a checkpoint: the commit before and after each item is logged, so an item can be undone
//   - a gate: after an item, the folder must be clean again and the repo's check must pass
//   - a blocked item is skipped, not forced; any other stop pauses the queue for the user
//   - without git there is no checkpoint, so a run does one item only
//   - an agent may work in its own git worktree, so its commit lands on another branch:
//     the queue fast-forwards the folder's work branch to it, so the next item builds on it.
//     The queue never moves main; on main it first makes a work branch. It takes only branches
//     of the item's own session (read from its log): a parallel session's branch is left alone.
//     When it cannot fast-forward, the paused box has one "Merge <branch> into <work branch>"
//     button per branch (`mergeBranch`): `git merge --no-edit`, undone with `--abort` on a conflict.
//   - an item marked "research first" runs twice: a research session (it writes findings and
//     questions, builds nothing), then the build. Questions take the item out of the queue until
//     I answer them; with no questions the build starts next. Both count as one item of the run.

// One run per folder: features of one repo, each in its own worktree, run at the same time.
// Each run keeps its own scope, log, place marks, pause and "Continue". See `runs.mjs`.
const FILE = path.join(config.dataDir, 'queue.json');
const runs = readRuns(FILE);
// Older saved runs have only the pause reason. Recognise the reason written by gate().
for (const s of runs) {
  if (s.status === 'paused' && !s.pauseKind && /^The check of .* fails after "/.test(s.reason || '')) s.pauseKind = 'check_failed';
}
const save = () => writeRuns(FILE, runs);
const runOf = (scope) => runs.find((r) => r.scope === scope);
// Several ticks may not work on one run at once.
const busy = new Set();
export const queueBusy = () => busy.size > 0;

const say = (s, text, sessionId) => { s.log.unshift({ ts: new Date().toISOString(), text, sessionId: sessionId || null }); s.log.length = Math.min(s.log.length, 200); save(); notify(); };
if (runs.length) save();

// Every run keeps its model, effort, pick source and how it ended (`outcomes.mjs`, table `queue_runs`).
// A failure here must never stop the queue.
const record = (fn) => { try { fn(); } catch (e) { console.error(`queue_runs: ${e.message}`); } };
const ended = (sessionId, kind, detail) => { if (sessionId) record(() => queueRunEvent(sessionId, { kind, detail })); };
record(() => backfillQueueRuns(FILE));

const run = (cmd, args, cwd, timeout = 180_000) => new Promise((resolve) => execFile(cmd, args, { cwd, timeout, maxBuffer: 8e6 },
  (err, out, errOut) => resolve({ ok: !err, out: String(out || '').trim(), err: String(errOut || err?.message || '').trim() })));

async function repoState(dir) {
  const head = await run('git', ['rev-parse', '--short', 'HEAD'], dir);
  if (!head.ok) return { git: false, head: null, dirty: [] };
  const status = await run('git', ['--no-optional-locks', 'status', '--porcelain'], dir);
  return { git: true, head: head.out, dirty: status.out.split('\n').filter(Boolean) };
}

async function sessions() {
  const res = await run(config.claudeBin, ['agents', '--json', '--all']);
  try { return JSON.parse(res.out); } catch { return null; }
}
const branchesOf = async (dir) => Object.fromEntries((await run('git', ['for-each-ref', '--format=%(refname:short) %(objectname:short)', 'refs/heads'], dir)).out.split('\n').filter(Boolean).map((l) => l.split(' ')));
const currentBranch = async (dir) => (await run('git', ['branch', '--show-current'], dir)).out;
const DEFAULT_BRANCHES = ['main', 'master'];

async function workBranchProblem(cur) {
  if (!cur.git) return null;
  if (!cur.workBranch || DEFAULT_BRANCHES.includes(cur.workBranch)) return `The queue has no saved work branch for "${cur.label}". Check the item before starting a new run.`;
  const here = await currentBranch(cur.dir);
  if (here !== cur.workBranch) return `${cur.dir} is on ${here || 'no branch'}. Check out the item's work branch ${cur.workBranch} first.`;
  return null;
}

// Branches the item's own session worked on: the branches in its log, and the branches of the
// worktrees it was in. A branch that another session made in the same repo is not in this set.
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
async function ownBranches(cur) {
  const ties = await sessionTies(cur.sessionId).catch(() => null);
  if (!ties) return null;
  const own = new Set(ties.branches);
  const cwds = new Set(ties.cwds.map(real));
  let tree = null;
  for (const l of (await run('git', ['worktree', 'list', '--porcelain'], cur.dir)).out.split('\n')) {
    if (l.startsWith('worktree ')) tree = real(l.slice(9));
    else if (l.startsWith('branch refs/heads/') && cwds.has(tree)) own.add(l.slice(18));
  }
  return own;
}

// Branches checked out in a worktree of the repo that is neither `dir` nor an agent's worktree inside it.
async function checkedOutElsewhere(dir) {
  const top = real(dir);
  const out = new Set();
  let tree = null;
  for (const l of (await run('git', ['worktree', 'list', '--porcelain'], dir)).out.split('\n')) {
    if (l.startsWith('worktree ')) tree = real(l.slice(9));
    else if (l.startsWith('branch refs/heads/') && tree !== top && !tree.startsWith(top + path.sep)) out.add(l.slice(18));
  }
  return out;
}

// The item's commits are on another branch (the agent used a worktree). Bring them here.
// Returns a problem text, or null when the folder now holds the work.
async function adopt(cur) {
  cur.mergeable = [];
  const now = await branchesOf(cur.dir);
  const here = cur.workBranch;
  const contains = async (outer, inner) => (await run('git', ['merge-base', '--is-ancestor', inner, outer], cur.dir)).ok;
  // Branches that are new or moved since the item started, and hold a commit this folder lacks.
  // An agent often leaves two names: the branch its worktree was made with (no commit on it)
  // and the branch it named and committed on. Only the second carries work.
  const moved = [];
  for (const b of Object.keys(now)) {
    if (b !== here && now[b] !== cur.branches[b] && !(await contains('HEAD', b))) moved.push(b);
  }
  if (!moved.length) return null;
  // A parallel session in another worktree of this repo moves branches too: take only our own.
  const own = await ownBranches(cur);
  if (!own) {
    // A branch checked out in another worktree (another feature's, the main checkout) is not this item's work.
    const other = await checkedOutElsewhere(cur.dir);
    const left = moved.filter((b) => !other.has(b));
    if (!left.length) return null;
    return `Branches moved in ${cur.dir} during "${cur.label}" (${left.join(', ')}), but the log of its session cannot be read, so the tool cannot tell if the work is its own. Look at them, merge the right one into ${here}, then continue.`;
  }
  const fresh = moved.filter((b) => own.has(b));
  if (!fresh.length) return null;
  // Several branches in one line of history are one piece of work: take the furthest.
  let top = null;
  for (const b of fresh) {
    let all = true;
    for (const o of fresh) if (o !== b && !(await contains(b, o))) all = false;
    if (all) { top = b; break; }
  }
  if (!top) {
    cur.mergeable = fresh.map((branch) => ({ branch, into: here }));
    return `"${cur.label}" left work on ${fresh.length} branches that go different ways (${fresh.join(', ')}). Merge what you want into ${here}, then continue.`;
  }
  const problem = await workBranchProblem(cur);
  if (problem) return problem;
  const merge = await run('git', ['merge', '--ff-only', top], cur.dir);
  if (!merge.ok) {
    cur.mergeable = [{ branch: top, into: here }];
    return `The work of "${cur.label}" is on branch ${top}, but ${here} got other commits meanwhile, so it cannot simply move forward. Merge ${top} into ${here} by hand, then continue.`;
  }
  cur.from = top;
  return null;
}

// A Codex turn waiting for input still owns its checkout, even after Stop queue.
const codexWriters = () => codexLives().filter(s => s.cwd && ['working', 'waiting'].includes(s.agent));

// Who works in `dir` now, for "Remove worktree": a run that holds it (running or paused), then busy
// sessions in it or in an agent's worktree inside it. A text that says who, or null when nobody.
export async function folderUsers(dir) {
  const run = holderOf(runs, dir);
  if (run) return `The queue of ${run.title || run.scope} works in ${dir} (${run.status === 'paused' ? 'paused' : 'running'}). Stop it first.`;
  const list = await sessions();
  if (!list) return `The tool cannot read the session list (claude agents --json fails), so it cannot tell if a session works in ${dir}. Try again.`;
  const top = real(dir);
  const names = list.filter((s) => s.status === 'busy' && s.cwd && (real(s.cwd) === top || real(s.cwd).startsWith(top + path.sep))).map((s) => s.name || s.id);
  for (const owner of codexWriters()) {
    if (real(owner.cwd) === top || real(owner.cwd).startsWith(top + path.sep)) names.push(owner.id);
  }
  if (!names.length) return null;
  return `${names.length === 1 ? 'A session is' : `${names.length} sessions are`} working in ${dir}: ${names.join(', ')}. Wait until ${names.length === 1 ? 'it ends' : 'they end'}, or stop ${names.length === 1 ? 'it' : 'them'}.`;
}

const isOurs = (s, id) => s.id === id || String(s.sessionId).startsWith(id);
// How a paused message tells the user to look at the current item's session: Claude's own
// terminal command, or a pointer to the page for every other provider (`sessionIdentity`).
const lookAt = (id) => sessionIdentity(String(id || '')).provider === 'claude' ? `claude attach ${id}` : `open "${id}" on the Queue page`;
// Other sessions that are working in this folder right now, by name. A session whose only open tool calls are tools of
// the Lynceus MCP is a driver that waits for this work or has just started it, not a writer: it does not count (`onlyLynceusCalls`, read from its log,
// read again now). `folderUsers` ("Remove worktree") still counts it.
async function busyIn(list, dir, exceptId) {
  const rows = (list || []).filter((s) => s.cwd === dir && s.status === 'busy' && !(exceptId && isOurs(s, exceptId)));
  if (rows.length) await ingest();
  const names = rows.filter((s) => !onlyLynceusCalls(s.sessionId)).map((s) => s.name || s.id);
  for (const owner of codexWriters()) {
    if (owner.id !== exceptId && real(owner.cwd) === real(dir)) names.push(owner.id);
  }
  return names;
}

// `build`: ready items without a model pick get one in the background (the queue page asks for it).
function itemsOf(scope, { build = false } = {}) {
  if (String(scope).startsWith('fixall:')) return fixRounds(scope.slice(7), { build }) || { title: scope, items: [] };
  if (String(scope).startsWith('fix:')) return fixItems(scope.slice(4), { build }) || { title: scope, items: [] };
  if (!String(scope).startsWith('repo:')) return featureItems(scope, { build }) || { title: scope, items: [] };
  const repo = scope.slice(5);
  return { title: `${repo}: tasks in other notes`, items: looseItems(repo, { build }) };
}

// A finished #ai task leaves the vault-wide list, so its line is read directly.
// A research session is done when the mark in the note says `done`.
function result(s, cur) {
  if (cur.phase === 'research') {
    const t = cur.kind === 'ticket' ? { state: null, research: ticketResearchNow(cur.doc) } : taskState(cur.doc, cur.label);
    return { done: !!t.research && t.research.phase !== 'research', blocked: t.state === 'blocked' ? t.blockedWhy : null, research: t.research };
  }
  if (cur.kind !== 'ticket' && cur.kind !== 'batch') { const t = taskState(cur.doc, cur.label); return { done: t.state === 'done', blocked: t.state === 'blocked' ? t.blockedWhy : null }; }
  // A round (batch) is done when no comment is open; its blocked comments do not stop the queue, but the log names them.
  const item = itemsOf(s.scope).items.find((i) => i.id === cur.id);
  return { done: !!item?.done, blocked: null, blockedComments: cur.kind === 'batch' ? item?.blocked || [] : [] };
}

function stop(s, status, reason, kind) {
  const sessionId = s.current?.sessionId;
  if (kind) ended(sessionId, kind, reason);
  // A failed check still needs verification if a retry encounters dirty work or a branch problem first.
  const pauseKind = status === 'paused' ? (s.pauseKind === 'check_failed' ? s.pauseKind : kind || null) : null;
  Object.assign(s, { status, reason, pauseKind, waiting: null, current: status === 'paused' ? s.current : null, left: status === 'idle' ? 0 : s.left, pausedAt: status === 'paused' ? new Date().toISOString() : null });
  say(s, reason, sessionId);
}

// A pause waits for the user to finish or merge the paused item. When that happened outside
// the queue (the item is done in the notes and its work is committed in this folder), the pause is
// over: the queue stops and says so. It starts nothing by itself.
async function clearStalePause(s) {
  const cur = s.current;
  // A clean checkout and a done note cannot resolve an uncertain or interrupted turn.
  if (s.status !== 'paused' || !cur || (cur.turnId && s.pauseKind === 'paused') || s.pauseKind === 'check_failed' || busy.has(s)) return;
  if (!result(s, cur).done) return;
  if (cur.git && cur.dir) {
    if (await workBranchProblem(cur)) return;
    // Files the item left uncommitted are the work that is not in the folder yet: the pause holds until they are committed.
    if ((await repoState(cur.dir)).dirty.length) return;
    const now = await branchesOf(cur.dir);
    const here = await currentBranch(cur.dir);
    const left = [];
    for (const b of Object.keys(now)) {
      if (b === here || now[b] === cur.branches?.[b]) continue;
      if (!(await run('git', ['merge-base', '--is-ancestor', b, 'HEAD'], cur.dir)).ok) left.push(b);
    }
    // Same rule as `adopt`: a branch that another session moved (e.g. in another worktree of
    // this repo) is not this item's work. An unreadable log keeps the pause.
    if (left.length) {
      const own = await ownBranches(cur);
      if (!own || left.some((b) => own.has(b))) return;
    }
  }
  // A button may have resumed or stopped the run while the git commands were in flight.
  if (s.status !== 'paused' || s.current !== cur || s.pauseKind === 'check_failed' || busy.has(s)) return;
  stop(s, 'idle', `"${cur.label.slice(0, 120)}" was finished and its work merged while the queue was paused. The queue stopped. Nothing was started; press Run to go on.`, 'by_hand');
}
function wait(s, reason) {
  if (s.waiting !== reason) say(s, reason);
  s.waiting = reason;
}

class WriterBusy extends Error {}

async function startNext(s) {
  const item = itemsOf(s.scope).items.find((t) => t.ready && !s.skipped.includes(t.id));
  if (!item) return stop(s, 'idle', 'Queue finished: no item is ready to start.');
  // The MCP-only usage rule (docs/mcp.md): a run started through MCP starts no session on a spent limit, because the
  // driver cannot see the page's warning. A run from the page only warns. "Continue" on the page after this pause takes the
  // mark off; "Continue" after any other pause keeps it.
  const spent = s.mcp && limitSpent();
  if (spent) {
    stop(s, 'paused', `Usage limit spent: ${spent}. This run was started through MCP, so it starts no session on paid usage credits. "Continue" goes on anyway.`);
    s.usagePause = true;
    return save();
  }
  // One writer per folder holds between runs too: a run of another feature may be about to start here.
  const holder = holderOf(runs, item.dir, s);
  if (holder) return wait(s, `Waiting: the queue of ${holder.title || holder.scope} works in ${item.dir}.`);
  // Claim the folder before any await, so a run of another feature cannot pass the same check.
  s.dir = item.dir;
  // The user can tell the queue to ignore named sessions for this run: a chat that is open in
  // the folder counts as working for as long as it runs anything, even when it will not write
  // a file. Any other session still holds the lock.
  const writerReason = async (exceptId) => {
    const others = (await busyIn(await sessions(), item.dir, exceptId)).filter(name => !s.ignored.includes(name));
    return others.length ? `Waiting: another session is working in ${item.dir} (${others.join(', ')}).` : null;
  };
  const reason = await writerReason();
  if (s.status !== 'running') return;
  if (reason) return wait(s, reason);
  const repo = await repoState(item.dir);
  if (s.status !== 'running') return;
  if (repo.dirty.length) return stop(s, 'paused', `Not started: ${item.dir} has ${repo.dirty.length} uncommitted change${repo.dirty.length === 1 ? '' : 's'} (${repo.dirty.slice(0, 3).map((l) => l.slice(3)).join(', ')}). Commit or discard them, so the item starts from a clean state.`);
  let workBranch = repo.git ? await currentBranch(item.dir) : null;
  if (s.status !== 'running') return;
  if (repo.git && !workBranch) return stop(s, 'paused', `Not started: ${item.dir} is on no branch. Check out a work branch first.`);
  // busy holds this run until startNext returns. Stop can still cancel a pending launch.
  const checkRunning = () => {
    if (s.status !== 'running') throw new Error('Queue stopped.');
  };
  // Check eligibility only before dispatch. A started agent can immediately edit its ticket.
  const checkActive = (vault) => {
    checkRunning();
    if (item.kind !== 'ticket') return;
    const latest = featureItems(s.scope, { vault })?.items.find(i => i.id === item.id);
    if (!latest?.ready || latest.dir !== item.dir || latest.phase !== item.phase ||
        latest.label !== item.label || (latest.run.provider || 'claude') !== (item.run.provider || 'claude')) {
      throw new Error('The ticket changed during launch. Check its status, folder and provider before continuing.');
    }
  };
  // Sign-in and Codex thread setup can both outlast the first session list.
  const checkWriters = async (exceptId) => {
    const reason = await writerReason(exceptId);
    checkRunning();
    if (reason) throw new WriterBusy(reason);
  };
  const prepareBranch = async (validateLaunch) => {
    await checkWriters();
    if (!repo.git) return;
    const profile = await profileNow(item.dir);
    checkRunning();
    const now = await repoState(item.dir);
    if (now.dirty.length || now.head !== repo.head || await currentBranch(item.dir) !== workBranch) {
      throw new Error('The checkout changed during launch. Check the folder before continuing.');
    }
    if (!DEFAULT_BRANCHES.includes(workBranch)) return;
    validateLaunch();
    const name = featureBranch(profile, `queue-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`);
    const made = await run('git', ['checkout', '-b', name], item.dir);
    checkRunning();
    if (!made.ok) throw new Error(`Could not make a work branch in ${item.dir}: ${made.err.slice(0, 200)}`);
    workBranch = name;
    say(s, `${item.dir} was on the default branch. The queue made the work branch ${name}; main is not touched.`);
  };
  try {
    // A research session leaves the task line open: the build takes it later.
    const research = item.phase === 'research';
    const claim = item.kind !== 'ticket' && item.kind !== 'batch' && !research ? { file: item.doc, line: item.line } : null;
    // A pick that is not there yet is made now; a failed pick falls back to the default.
    const run = await runNow(item.runInput);
    if (s.status !== 'running') return;
    const name = research ? researchItem(item.label) : item.label;
    const started = await startSession({ key: item.featureKey, cwd: item.dir, prompt: item.prompt, name, item: name, claim, provider: run.provider || 'claude', model: run.model, effort: run.effort }, {
      fromQueue: true, checkActive, prepareBranch, checkWriters,
    });
    checkRunning();
    const branches = repo.git ? await branchesOf(item.dir) : {};
    checkRunning();
    s.waiting = null;
    const { runInput, ...rest } = item;
    record(() => addQueueRun({ sessionId: started.sessionId, scope: s.scope, itemId: item.id, label: item.label, phase: research ? 'research' : 'build', model: run.model, effort: run.effort, source: run.source, startedAt: new Date().toISOString() }));
    s.current = { ...rest, run, sessionId: started.sessionId, turnId: started.turnId, startedAt: Date.now(), idlePolls: 0, git: repo.git, workBranch, base: repo.head, branches };
    say(s, `Started${research ? ' research' : ''}: ${item.label} · ${run.model}, effort ${run.effort} (${run.how})${repo.git ? ` · from commit ${repo.head}` : ' · no git in this folder'}`, started.sessionId);
  } catch (e) {
    if (s.status !== 'running') return;
    if (e instanceof WriterBusy) return wait(s, e.message);
    stop(s, 'paused', `Could not start a session for "${item.label}": ${e.message}`);
  }
}

// After an item: the folder must be clean and the repo's own check must pass.
// Returns null, or `{ kind, text }`: kind is the outcome (branch, dirty, check_failed).
const CHECK_MS = 600_000;
async function gate(cur, retry = false) {
  const branchProblem = await workBranchProblem(cur);
  if (branchProblem) return { kind: 'branch', text: branchProblem };
  let repo = await repoState(cur.dir);
  if (repo.git !== cur.git) return { kind: 'branch', text: `The git state of ${cur.dir} changed since "${cur.label}" started. Check the item before continuing.` };
  if (repo.git && !repo.dirty.length) {
    const problem = await adopt(cur);
    if (problem) return { kind: 'branch', text: problem };
    repo = await repoState(cur.dir);
  }
  if (repo.dirty.length) return { kind: 'dirty', text: `"${cur.label}" is done in the notes, but left ${repo.dirty.length} uncommitted change${repo.dirty.length === 1 ? '' : 's'} in ${cur.dir} (${repo.dirty.slice(0, 3).map((l) => l.slice(3)).join(', ')}). Look at them before the next item starts.` };
  // Checks are per repo: `[checks] run` of the repo's profile (a worktree finds the profile of its main repo),
  // else `checks.<repo>` of workflow.json. A feature worktree `<repo>-<slug>` runs the check of its repo.
  const name = cur.repo || path.basename(cur.dir);
  const checks = checksOf(cur.dir, name, await profileNow(cur.dir));
  // Saved commands identify what must still be configured. Only the live profile or workflow supplies executable commands.
  const required = cur.requiredChecks;
  if (retry && (!Array.isArray(required) || !required.length)) {
    return { kind: 'check_failed', text: `The queue has no saved required checks for "${cur.label}". Check the item before starting a new run.` };
  }
  if (required?.length &&
      ((cur.checkSource === 'profile' && checks.from !== 'profile') || required.some((check) => !checks.run.includes(check)))) {
    return { kind: 'check_failed', text: `Cannot retry the checks of ${name} after "${cur.label}": the required checks are unavailable. Restore the check configuration and retry.` };
  }
  cur.requiredChecks = checks.run;
  cur.checkSource = checks.from;
  save();
  for (const check of checks.run) {
    const problem = await workBranchProblem(cur);
    if (problem) return { kind: 'branch', text: problem };
    const res = await run('sh', ['-c', check], cur.dir, CHECK_MS);
    if (!res.ok) return { kind: 'check_failed', text: `The check of ${name} fails after "${cur.label}": ${check} → ${(res.err || res.out).split('\n').slice(-3).join(' ').slice(0, 300)}` };
  }
  const problem = await workBranchProblem(cur);
  if (problem) return { kind: 'branch', text: problem };
  cur.head = repo.head;
  return null;
}

// An item is done and passed the gate. Returns true when the queue goes on with the next item.
function finish(s, cur, res) {
  if (cur.phase === 'research') {
    // The research and the build of one item are one item of the run: research uses no count.
    const r = res.research;
    ended(cur.sessionId, 'done');
    say(s, `Research done: ${cur.label} · ${r?.phase === 'answers' ? `${waitsWhy(r)}; the queue leaves it until you answer` : 'no question, the build can start'}`, cur.sessionId);
    s.current = null;
    return true;
  }
  ended(cur.sessionId, 'done');
  say(s, `Done: ${cur.label}${cur.git ? (cur.head !== cur.base ? ` · commits ${cur.base}..${cur.head}${cur.from ? ` (made on branch ${cur.from}, now also in this folder)` : ''}` : ' · no new commit') : ''}`, cur.sessionId);
  for (const b of res.blockedComments || []) say(s, `Blocked, waits for you: ${b.label.slice(0, 120)} — ${b.why}`, cur.sessionId);
  s.current = null;
  if (--s.left <= 0) { stop(s, 'idle', 'Queue finished: the number of items you asked for is done.'); return false; }
  return true;
}

// Complete a paused item through the same gate as a running item. The caller holds busy
// and leaves the run paused until the gate succeeds, including if the tool restarts mid-check.
async function finishPaused(s, cur) {
  const problem = await gate(cur, s.pauseKind === 'check_failed');
  if (s.status !== 'paused' || s.current !== cur) return false;
  if (problem) { stop(s, 'paused', problem.text, problem.kind); return false; }
  const res = result(s, cur);
  if (s.pauseKind === 'check_failed' && !res.done) {
    stop(s, 'paused', `"${cur.label}" must be done in the notes before the queue can go on.`, 'paused');
    return false;
  }
  Object.assign(s, { status: 'running', reason: null, waiting: null, pausedAt: null, pauseKind: null, mergeNote: null });
  return finish(s, cur, res);
}

// The user merges a branch the item left behind into the work branch, from the paused box.
// A conflict is undone with `git merge --abort`. The queue never merges into main.
async function mergeBranch(s, branch) {
  const cur = s.current;
  if (s.status !== 'paused' || !cur) throw new Error('The queue is not paused on an item.');
  const entry = (cur.mergeable || []).find((m) => m.branch === branch);
  if (!entry) throw new Error('This branch is not one the paused item left behind.');
  if (busy.has(s)) throw new Error('The queue is busy. Try again in a moment.');
  busy.add(s);
  try {
    const problem = await workBranchProblem(cur);
    if (problem) throw new Error(problem);
    const here = cur.workBranch;
    if (!here) throw new Error('The tool cannot merge without a saved work branch.');
    const repo = await repoState(cur.dir);
    if (repo.dirty.length) throw new Error(`${cur.dir} has uncommitted changes (${repo.dirty.slice(0, 3).map((l) => l.slice(3)).join(', ')}). Commit or discard them first.`);
    const before = repo.head;
    const branchProblem = await workBranchProblem(cur);
    if (branchProblem) throw new Error(branchProblem);
    const merged = await run('git', ['merge', '--no-edit', branch], cur.dir);
    if (!merged.ok) {
      const files = (await run('git', ['diff', '--name-only', '--diff-filter=U'], cur.dir)).out.split('\n').filter(Boolean);
      if ((await run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cur.dir)).ok) await run('git', ['merge', '--abort'], cur.dir);
      const after = await repoState(cur.dir);
      const clean = after.head === before && !after.dirty.length;
      s.mergeNote = `Merging ${branch} into ${here} ${files.length ? `conflicts in: ${files.join(', ')}` : `failed: ${(merged.err || merged.out).split('\n').slice(-2).join(' ').slice(0, 200)}`}. ${clean ? `The merge was undone: ${cur.dir} is as it was (commit ${before}).` : `The folder is not clean after the undo (commit ${after.head}, ${after.dirty.length} changes). Look at it before you go on.`}`;
      say(s, s.mergeNote, cur.sessionId);
      return;
    }
    s.mergeNote = null;
    say(s, `Merged ${branch} into ${here} (commit ${before} → ${(await repoState(cur.dir)).head}).`, cur.sessionId);
    if (s.status !== 'paused' || s.current !== cur || !await finishPaused(s, cur)) return;
  } finally {
    busy.delete(s);
    save();
  }
  tick(s);
}

async function tick(s) {
  if (s.status !== 'running' || busy.has(s)) return;
  busy.add(s);
  try {
    const cur = s.current;
    if (!cur) return await startNext(s);
    const provider = sessionIdentity(cur.sessionId).provider;
    let status;
    if (provider === 'codex') {
      status = await queuedCodexTurn(cur);
      if (s.status !== 'running' || s.current !== cur) return;
      if (!['working', 'waiting', 'completed', 'unknown'].includes(status))
        return stop(s, 'paused', `Codex turn ${status} for "${cur.label}". Inspect the session before continuing.`, 'paused');
    } else if (provider === 'claude') {
      const list = await sessions();
      status = list ? (list.find(row => isOurs(row, cur.sessionId))?.status || 'gone') : 'unknown';
    } else return stop(s, 'paused', `Unsupported queue provider: ${provider}`, 'paused');
    const working = ['busy', 'working', 'waiting', 'unknown'].includes(status) || (status === 'gone' && Date.now() - cur.startedAt < 90_000);
    cur.unknownPolls = status === 'unknown' ? (cur.unknownPolls || 0) + 1 : 0;
    if (cur.unknownPolls >= 10) return stop(s, 'paused', provider === 'codex'
      ? `Unknown outcome for Codex turn on "${cur.label}". Inspect its session before continuing.`
      : `The tool cannot read the session list (claude agents --json fails), so it does not know if "${cur.label}" still runs. Look at it: claude attach ${cur.sessionId}`, 'paused');
    if (working) {
      cur.idlePolls = 0;
      const limit = workflow().queue?.maxMinutesPerItem || 120;
      if (Date.now() - cur.startedAt > limit * 60_000) stop(s, 'paused', `"${cur.label}" runs longer than ${limit} minutes. The session was left alone. Look at it: ${lookAt(cur.sessionId)}`, 'paused');
      return;
    }
    if (++cur.idlePolls < 2) return;
    const res = result(s, cur);
    if (res.blocked) {
      ended(cur.sessionId, 'blocked', res.blocked);
      say(s, `Blocked, skipped: ${cur.label} — ${res.blocked}`, cur.sessionId);
      s.skipped.push(cur.id);
      s.current = null;
      return await startNext(s);
    }
    if (!res.done) {
      const said = await lastMessage(cur.sessionId).catch(() => '');
      return stop(s, 'paused', `The session stopped, but "${cur.label}" is not done in the notes.${said ? ` Its last message: "${said.slice(0, 220)}"` : ' It may be waiting for you.'} Look at it: ${lookAt(cur.sessionId)}`, 'paused');
    }
    const problem = await gate(cur);
    if (s.status !== 'running' || s.current !== cur) return;
    if (problem) return stop(s, 'paused', problem.text, problem.kind);
    if (finish(s, cur, res)) await startNext(s);
  } finally {
    busy.delete(s);
    save();
  }
}
setInterval(() => { for (const s of runs) tick(s).catch((e) => stop(s, 'paused', `Runner error: ${e.message}`, 'stopped')); }, config.pollMs).unref();

// Where each open item of a running queue stands, in the order `startNext` takes them.
// `places[id]` = { code: 'now' | 'next' | 'line' | 'out', n, why }. 'line' carries its number (next = 1).
// `will` = items the run still takes (the running one counts), `past` = ready items beyond the count.
// A paused item normally uses no count: "Continue" skips it. A failed check must still be finished.
export function planOf(scope) {
  const s = runOf(scope);
  if (!s || !isActive(s)) return null;
  const { items } = itemsOf(s.scope);
  const cur = s.current;
  const counts = cur && (s.status === 'running' || s.pauseKind === 'check_failed');
  let slots = s.left - (counts ? 1 : 0);
  const places = {};
  if (cur) places[cur.id] = { code: 'now', paused: s.status === 'paused', research: cur.phase === 'research' };
  // Numbered in the order the run takes them: a ticket that waits for tickets of this run comes after them.
  let n = 0, past = 0;
  for (const i of runOrder(items, { skip: s.skipped, placed: cur ? [cur.id] : [] })) {
    if (slots > 0) { slots--; n++; places[i.id] = { code: n === 1 ? 'next' : 'line', n, research: i.phase === 'research' }; }
    else { past++; places[i.id] = { code: 'out', why: 'past the count' }; }
  }
  for (const i of items) {
    if (i.done || places[i.id]) continue;
    places[i.id] = { code: 'out', why: s.skipped.includes(i.id) ? 'skipped' : `not ready${i.why ? `: ${i.why}` : ''}` };
  }
  return { scope: s.scope, dir: s.dir, status: s.status, title: s.title, left: s.left, will: n + (counts ? 1 : 0), line: n, past, places };
}

// The plan of every queue that runs or is paused.
export const plansOf = () => runs.filter(isActive).map((s) => planOf(s.scope)).filter(Boolean);

// The plan, only when a run belongs to this feature: its work queue or one of its review queues.
// The scopes of one feature: its work queue and its two review queues.
export const scopesOf = (key) => [key, `fix:${key}`, `fixall:${key}`];
export const planFor = (key) => scopesOf(key).map(planOf).find(Boolean) || null;

// The pause check of `queueView` for the runs of one feature (`next` and `wait` of the MCP read `runInfo()`, which never calls it).
// It starts nothing: a paused run whose item is finished and merged stops, as on the Queue page.
export async function clearStalePauses(key) {
  for (const sc of scopesOf(key)) { const s = runOf(sc); if (s) await clearStalePause(s); }
}

const summary = (s) => ({ pausedAt: s.pausedAt || null, pauseKind: s.pauseKind || null, mcp: !!s.mcp, usagePause: !!s.usagePause, status: s.status, scope: s.scope, dir: s.dir, title: s.title, left: s.left, reason: s.reason, waiting: s.waiting, mergeNote: s.mergeNote || null, current: s.current && { id: s.current.id, label: s.current.label, done: s.status === 'paused' && result(s, s.current).done, sessionId: s.current.sessionId, run: s.current.run || null, mergeable: s.current.mergeable || [] } });

// Every run that is running or paused, for pages that are not the queue page itself.
export const runInfo = () => runs.filter(isActive).map(summary);
// One run by scope, also an idle one (its last reason says why it ended), or null.
export const runSummary = (scope) => { const s = runOf(scope); return s ? summary(s) : null; };

export async function queueView(scope) {
  const s = runOf(scope) || blank(scope);
  await clearStalePause(s);
  const { title, items } = itemsOf(scope, { build: true });
  const open = items.filter((i) => !i.done).map(forPage);
  const next = open.find((i) => i.ready);
  let safety = null, clash = null;
  if (next) {
    const repo = await repoState(next.dir);
    const checks = checksOf(next.dir, next.repo || path.basename(next.dir));
    safety = { dir: next.dir, git: repo.git, dirty: repo.dirty.length, busy: await busyIn(await sessions(), next.dir), check: checks.run.length > 0, checks: checks.run, checkFrom: checks.from === 'profile' ? profileSource(checks.profile, 'checks.run') : 'workflow.json' };
    if (!isActive(s)) { const h = holderOf(runs, next.dir, s); if (h) clash = summary(h); }
  }
  return {
    scope, title, items: open, safety, clash, plan: planOf(scope),
    // What "Run all" takes: the ready items and the tickets that wait only for them, in run order.
    order: runOrder(items, { skip: isActive(s) ? s.skipped : [], placed: s.current ? [s.current.id] : [] }).map((i) => i.id),
    run: { ...summary(s), canReply: !!s.current?.turnId && codexLive(s.current.sessionId).canReply, mergeNote: s.mergeNote || null, current: s.current, log: s.log.slice(0, 40) },
    others: runs.filter((r) => r !== s && isActive(r)).map(summary),
    pollSeconds: config.pollMs / 1000,
  };
}

// `mcp`: the call comes from the MCP tool `do` or `queue_op`, not from the page: the run carries the mark of the
// MCP-only usage rule (`startNext`). The page's "Continue" takes the mark off.
export async function queueOp({ op, count, scope, branch }, { mcp = false } = {}) {
  if (!scope || scope === 'all') throw new Error('A queue runs one project. Choose it on the AI tasks page.');
  if (op === 'start') {
    if (busy.has(runOf(scope))) throw new Error('The previous queue operation is finishing.');
    if (runOf(scope) && isActive(runOf(scope))) throw new Error('A queue is already running for this project. Stop it first.');
    const { title, items } = itemsOf(scope);
    const first = items.find((i) => i.ready);
    if (!first) throw new Error('No item is ready to start.');
    const n = Math.max(1, Math.min(50, Number(count) || 1));
    if (n > 1 && !(await repoState(first.dir)).git) throw new Error(`${first.dir} has no git. Without git the tool cannot save a checkpoint between items, so it runs one item per run: press "Run the next item".`);
    const s = begin(runs, scope, first.dir);
    Object.assign(s, { status: 'running', scope, dir: first.dir, title, left: n, current: null, skipped: [], ignored: [], reason: null, waiting: null, pausedAt: null, pauseKind: null, mergeNote: null, mcp, usagePause: false });
    say(s, `Queue started${mcp ? ' through MCP' : ''}: ${title}, ${n} item${n === 1 ? '' : 's'} in ${first.dir}.`);
    tick(s);
    return queueView(scope);
  }
  const s = runOf(scope);
  if (!s || !isActive(s)) throw new Error('The queue is not running.');
  if (op === 'resume') {
    if (s.status !== 'paused') throw new Error('The queue is not paused.');
    if (busy.has(s)) throw new Error('The queue is busy. Try again in a moment.');
    if (s.pauseKind === 'check_failed' && s.current) {
      busy.add(s);
      let next;
      try {
        next = await finishPaused(s, s.current);
      } finally {
        busy.delete(s);
        save();
      }
      if (next) tick(s);
      return queueView(scope);
    }
    // Other paused items stay as they are; the queue goes on with the next one.
    if (s.current) { s.skipped.push(s.current.id); ended(s.current.sessionId, 'skipped'); }
    // The user's "Continue" on a usage pause says: go on with paid credits. Any other "Continue" keeps the mark.
    Object.assign(s, { status: 'running', current: null, reason: null, pausedAt: null, pauseKind: null, mergeNote: null, mcp: !!s.mcp && (mcp || !s.usagePause), usagePause: false });
    say(s, 'Queue resumed with the next item.');
    tick(s);
  } else if (op === 'merge') {
    // A merge goes on and calls `tick`, which starts the next item. Through MCP the run gets the mark first, so that item
    // is not started on a spent limit (a run from the page has none and only warns).
    const marked = s.mcp;
    if (mcp) s.mcp = true;
    try { await mergeBranch(s, String(branch || '')); } catch (e) { s.mcp = marked; throw e; }
  } else if (op === 'force') {
    if (s.status !== 'running' || !s.waiting) throw new Error('The queue is not waiting for another session.');
    const item = itemsOf(s.scope).items.find((t) => t.ready && !s.skipped.includes(t.id));
    const names = item ? await busyIn(await sessions(), item.dir) : [];
    s.ignored.push(...names);
    say(s, `For this run the queue ignores: ${names.join(', ') || 'no session'}. Any other session in the folder still makes it wait.`);
    tick(s);
  } else if (op === 'stop') {
    // Never kills a session: it only stops starting new ones.
    s.mergeNote = null;
    stop(s, 'idle', 'Queue stopped by you. A session that is running was left alone.', 'stopped');
  } else throw new Error('Unknown queue action.');
  return queueView(scope);
}
