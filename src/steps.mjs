import fs from 'node:fs';
import path from 'node:path';
import { fillPrompt } from '../public/swapbase.js';
import { startRun } from '../public/provider.js';
import { runOrder } from './runs.mjs';
import { feature, fixRounds } from './model.mjs';
import { STAGE_STEPS } from './workflow-config.mjs';
import { stageFact } from './work-state.mjs';
import { runInfo } from './queue.mjs';
import { attachEstimates } from './estimate-steps.mjs';
import { taskLaunchContext } from './write.mjs';

// The steps a feature offers now: one list for the feature page (its step buttons and start form) and for the MCP
// (`next` and `do`). The fields of an entry: docs/mcp.md ("Step list").

export const STEPS = ['worktree_make', 'worktree_remove', 'plan', 'ticket_review', 'build', 'start_item', 'review', 'fix_all',
  'open_pr', 'read_pr_comments', 'deliver', 'monitor', 'cleanup', 'close'];

// The choices of the Close form for the open tasks and tickets (`close` of src/write.mjs).
export const CLOSE_CHOICES = ['cancel', 'delete', 'keep'];

// What is still open when a feature is closed: task lines and tickets; `close` of src/write.mjs gets these lists.
export function openWorkOf(f) {
  return {
    tasks: f.tasks.filter((t) => ['todo', 'doing', 'blocked'].includes(t.state)).map((t) => ({ file: t.file, line: t.line })),
    tickets: f.tickets.filter((t) => !['done', 'cancelled'].includes(t.state)).map((t) => ({ file: t.rel, was: t.status })),
  };
}

const step = (name, offered, why, rest = {}) => ({ step: name, offered: !!offered, why: offered ? null : why || 'not offered now', ...rest });

// `rounds`: the items of `fixRounds(key)` (src/model.mjs). `runs`: `runInfo()` of src/queue.mjs (running or paused runs).
// `hasGit(dir)`: a queue runs more than one item only in a git folder (`queueOp` of src/queue.mjs).
export function stepsOf(f, { rounds = [], runs = [], hasGit = () => true } = {}) {
  const closed = !!f.closed;
  const dirs = f.startDirs || [];
  const abs = (rel) => `${f.vaultPath}/${rel}`;
  const stageWord = (fact) => {
    const want = f.stages?.find((s) => stageFact(s) === fact);
    return want ? `the stage is ${f.stage}, not ${want.label}` : `this workflow has no stage for "${fact}"`;
  };
  const queue = f.queue || [];
  // Why a queue of `scope` cannot start in `dir`: one of the scope runs, or another queue holds the folder (`begin` of
  // src/runs.mjs refuses both). Null when it can.
  const queueBusy = (scope, dir, what) => {
    const same = runs.find((r) => r.scope === scope);
    if (same) return `${what} is ${same.status} already`;
    const other = dir && runs.find((r) => r.scope !== scope && r.dir === dir);
    return other ? `another queue works in ${dir}: ${other.title || other.scope}` : null;
  };
  const form = (kind, { item, prompt, run = null, claim = null, folders = dirs, ...more }) => {
    const r = startRun(kind, run, f.runDefault);
    return { kind, item, folder: folders[0] || null, folders, prompt, claim, run, provider: r.provider, model: r.model, effort: r.effort, ...more };
  };
  const out = [];

  // Make and remove a worktree: one entry per repo.
  const w = f.worktree;
  if (!w) {
    const why = 'only a feature with a home note gets its own worktree';
    out.push(step('worktree_make', false, why, { repo: f.repo, label: 'Make worktree' }), step('worktree_remove', false, why, { repo: f.repo, label: 'Remove worktree' }));
  } else {
    for (const t of w.list) out.push(step('worktree_make', false, `this feature already has a worktree of ${t.repo}`, { repo: t.repo, own: t.repo === f.repo, label: `Make worktree in ${t.repo}` }));
    for (const c of w.choices) out.push(step('worktree_make', !c.why, c.why, { repo: c.repo, own: c.repo === f.repo, folder: c.folder, branch: c.branch, label: `Make worktree in ${c.repo}` }));
    if (!w.list.length) out.push(step('worktree_remove', false, 'this feature has no worktree', { repo: f.repo, label: 'Remove worktree' }));
    for (const t of w.list) out.push(step('worktree_remove', w.canRemove, 'only a done or closed feature can have its worktree removed', { repo: t.repo, folder: t.folder, label: 'Remove worktree' }));
  }

  // Planning: the prompt is the resume brief, built at the start (`planPrompt` of src/brief.mjs, GET /api/brief).
  out.push(step('plan', !closed && !!f.home, closed ? 'the feature is closed' : 'this feature has no home note', { label: 'New planning session', ...form('plan', { item: 'planning', prompt: null }), brief: true }));

  const review = f.ticketReview;
  out.push(!review ? step('ticket_review', false, 'only a feature has a ticket review', { label: 'Review tickets ›' })
    : step('ticket_review', review.open, review.why || (closed ? 'the feature is closed' : 'no ticket is open'), {
      label: 'Review tickets ›', primary: !!review.primary, ...form('ticketReview', { item: review.item, prompt: review.prompt, rules: review.rules }),
    }));

  // The queue of the feature ("Run all" on the Queue page): every ready item, in run order; one item in a folder with no git.
  const first = queue.find((i) => i.ready);
  const git = !!first && hasGit(first.dir);
  const notReady = queue.find((i) => i.why)?.why;
  const buildBusy = first && queueBusy(f.key, first.dir, 'a queue of this feature');
  out.push(step('build', !closed && first && !buildBusy,
    closed ? 'the feature is closed' : !first ? `no item is ready${notReady ? ` (${notReady})` : ''}` : buildBusy,
    { label: 'Run all', scope: f.key, count: git ? runOrder(queue).length : 1, git, ready: queue.filter((i) => i.ready).length, folder: first?.dir || null }));

  // One start per ticket and per task, as the ticket and task panels offer it.
  for (const t of f.tickets) {
    const q = queue.find((x) => x.id === t.rel);
    const answers = t.research?.phase === 'answers';
    out.push(step('start_item', !answers && !t.humanHold, t.humanHold || 'it waits for your answers to its research questions', {
      id: t.rel, label: 'Start session', ready: !!q?.ready, readyWhy: q?.why || null, state: t.state,
      ...form('ticket', {
        item: `${q?.phase === 'research' ? 'Research: ' : ''}${t.num} ${t.title}`,
        run: q?.run || (t.note?.provider ? t.note : null),
        // The queue item knows the research phase; with none, the server's own fill for the first folder.
        prompt: q?.prompt || t.startPrompt, rules: q ? null : f.startRules,
      }),
    }));
  }
  f.tasks.forEach((t, i) => {
    const id = `${t.file}#${t.label}`;
    const q = queue.find((x) => x.id === id);
    const research = q?.phase === 'research';
    const done = t.state === 'done';
    out.push(step('start_item', !done && t.research?.phase !== 'answers', done ? 'the task is done' : 'it waits for your answers to its research questions', {
      id, task: i, label: 'Start session', ready: !!q?.ready, readyWhy: q?.why || null, state: t.state,
      ...form('task', {
        item: `${research ? 'Research: ' : ''}${t.label}`, run: q?.run || null,
        // A research session leaves the task line open: the build takes it later.
        claim: t.state === 'todo' && !research ? { file: t.file, line: t.line } : null,
        taskContext: taskLaunchContext(t),
        prompt: q?.prompt || t.startPrompt, rules: q ? null : f.startRules,
      }),
    }));
  });

  // An agent review: a session writes the next round. `stage`: the stage strip names this session (`start` of the stage).
  const r = f.review;
  const tpl = f.prompts?.review;
  const dir = dirs[0];
  const reviewOk = !!tpl && r.canWrite;
  out.push(step('review', reviewOk, !tpl ? 'workflow.json has no review prompt' : 'this feature has no folder for review rounds', {
    label: 'Start an agent review', stage: false,
    ...form('stage', {
      item: r.items?.[dir] || r.item,
      prompt: reviewOk ? fillPrompt(tpl, {
        vault: f.vaultPath, title: f.title, path: abs(f.home), round: r.nextRound, roundPath: abs(`${r.folder}/reviews/round-${r.nextRound}.md`),
        reviewsDir: abs(`${r.folder}/reviews`), base: (r.bases?.[dir] || { base: r.base }).base, folder: abs(r.folder), ...(r.rules?.[dir] || r.rulesMain),
      }) + (r.stateToken ? '\n\nFor the assigned round only, copy this header above Comments after checking the actual HEAD, staged and unstaged changes and new files. If the code changes, stop and request a new review.\n**Code state:** ' + r.stateToken : '') : null,
      rules: r.rules, items: r.items, bases: Object.fromEntries(Object.entries(r.bases || {}).map(([dir, b]) => [dir, b.base])),
    }),
  }));

  // One session per review round fixes all its open comments (the queue of scope `fixall:<key>`).
  const batches = rounds.filter((i) => i.kind === 'batch');
  const fixScope = `fixall:${f.key}`;
  if (!batches.length) out.push(step('fix_all', false, 'no review round yet', { label: 'Fix them in one session ›', scope: fixScope }));
  for (const b of batches) {
    const busy = queueBusy(fixScope, b.dir, 'a fix queue of this feature');
    out.push(step('fix_all', !b.done && b.ready && !busy, b.done ? 'every comment of the round is fixed, blocked or dropped' : b.why || busy, {
      round: b.round, id: b.id, label: 'Fix them in one session ›', scope: fixScope,
      ...form('fixall', { item: b.label, prompt: b.prompt, run: b.run || null, folders: b.dir ? [b.dir] : [] }),
    }));
  }

  const p = r.pr;
  out.push(step('open_pr', p.open, p.why || (!p.step ? (p.reading ? 'the repo profile is still being read' : 'the repo profile has no [review] pr step')
    : p.urls.length ? `the PR exists already: ${p.urls.join(' ')}` : 'the feature is closed'), {
    label: 'Open PR ›', ...form('pr', { item: p.item, prompt: p.prompt }),
  }));
  out.push(step('read_pr_comments', !p.open && p.urls.length > 0, 'the home note has no **PR:** link', { label: 'Read PR comments ›', expect: r.nextRound, urls: p.urls }));

  const d = f.deliver;
  out.push(step('deliver', d.open, d.why || (closed ? 'the feature is closed' : stageWord('delivered')), {
    label: 'Deliver ›', merge: d.merge, ...form('deliver', { item: d.item, prompt: d.prompt }),
  }));
  const m = f.monitor;
  out.push(step('monitor', m.open, m.why || (closed ? 'the feature is closed' : stageWord('monitored')), { label: 'Monitor ›', ...form('monitor', { item: m.item, prompt: m.prompt }) }));

  const c = f.cleanup;
  out.push(!c ? step('cleanup', false, closed ? 'the feature is closed' : f.kind !== 'feature' ? 'only a feature has a cleanup list' : stageWord('closed'), { label: 'Clean up ›' })
    : step('cleanup', c.open, c.why || (closed ? 'the feature is closed' : 'nothing is left to clean up'), {
      label: 'Clean up ›', ...form('cleanup', { item: c.item, prompt: c.prompt, folders: c.dir ? [c.dir] : [] }),
    }));

  // Close: one choice for the open tasks and tickets (`tasks`: cancel, delete or keep), as the Close form asks.
  const open = openWorkOf(f);
  const left = open.tasks.length + open.tickets.length;
  out.push(step('close', !!f.home && !closed && !f.closeBlock, closed ? 'the feature is closed already' : f.closeBlock || 'this feature has no home note', {
    label: 'Close feature', open, choices: left ? CLOSE_CHOICES : ['keep'],
  }));
  const current = f.stages?.find(s => s.state === 'current');
  const selected = STAGE_STEPS.get(current?.start);
  const action = out.find(s => s.step === selected);
  if (action) {
    action.stage = true;
    if (current.startLabel) action.label = current.startLabel;
  }
  return out;
}

// The step list of a loaded feature, with the queue state of the server.
export const featureSteps = (f) => attachEstimates(f, stepsOf(f, { rounds: fixRounds(f.key)?.items || [], runs: runInfo(), hasGit: (dir) => fs.existsSync(path.join(dir, '.git')) }));

// The feature with its step list, for the page (GET /api/feature) and the MCP.
export function featureWithSteps(key, opts) {
  const f = feature(key, opts);
  return f && { ...f, steps: featureSteps(f) };
}
