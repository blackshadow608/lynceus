import { usageText } from './usage-text.mjs';
import path from 'node:path';
import { healthJob } from './health-job.mjs';
import { estimateFeature, estimateItems, revisionOf } from './estimate-steps.mjs';
import { notify } from './events.mjs';
import { config } from './config.mjs';
import { startSession, featureItems, feature } from './model.mjs';
import { queueOp, runSummary, folderUsers } from './queue.mjs';
import { worktreeOp, newFeatureOp } from './worktree.mjs';
import { readPrComments } from './prcomments.mjs';
import { planPrompt } from './brief.mjs';
import { actOnNote } from './actnote.mjs';
import { runNow } from './pick.mjs';
import { limitSpent, usageOp } from './usage.mjs';
import { listPlugins, getPlugin, runPlugin } from './plugins.mjs';
import { rebuild } from './summary.mjs';
import { featureWithSteps, STEPS } from './steps.mjs';
import { launchPrompt, swapFolder } from '../public/swapbase.js';
import { startRun } from '../public/provider.js';
import { Refusal, fit, asButton, keyOf, oneLine } from './mcp-tools.mjs';

// The MCP tools that act on features, jobs and repository guides. Each runs what the page button of the same step runs, with the
// folder, prompt, item, claim, model and effort of the step list (`src/steps.mjs`) and the refusals of that button.
// No new way to start a session: `startSession`, `queueOp`, `worktreeOp`, `readPrComments`, `actOnNote`. Docs: docs/mcp.md.

// The steps that start a session (a start form, or the queue). The MCP-only usage rule refuses them on a spent limit.
const SESSION_STEPS = ['plan', 'ticket_review', 'build', 'start_item', 'review', 'fix_all', 'open_pr', 'deliver', 'monitor', 'cleanup'];
// How long `do build` / `do fix_all` wait for the queue's first session (the model pick runs before it).
const QUEUE_WAIT_MS = 60_000;

const intOf = (v, name) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Refusal(`Argument "${name}" must be a whole number from 1.`);
  return n;
};

// The entry of the step list that the arguments name: a repo for a worktree step, an item for start_item, a round for fix_all.
function entryOf(f, step, args) {
  const all = f.steps.filter((s) => s.step === step);
  if (step === 'worktree_make' || step === 'worktree_remove') {
    const repo = args.repo || (step === 'worktree_remove' && all.length === 1 ? all[0].repo : f.repo);
    const hit = all.find((s) => s.repo === repo);
    if (!hit) throw new Refusal(`${step} has no entry for repo "${repo}". Repos: ${[...new Set(all.map((s) => s.repo))].join(', ') || 'none'}.`);
    return hit;
  }
  if (step === 'start_item') {
    const list = () => all.map((s) => `  ${s.id} · ${oneLine(s.item)}${s.offered ? '' : ` (not offered: ${s.why})`}`).join('\n');
    if (!all.length) throw new Refusal(`start_item: ${f.key} has no ticket or task.`);
    if (!args.item) throw new Refusal(`start_item needs "item": the ticket file or task id that "next" or "tickets" shows. Items:\n${list()}`);
    const want = args.item.trim();
    const exact = all.find((s) => s.id === want);
    const hits = exact ? [exact] : all.filter((s) => (s.task == null
      ? [path.basename(s.id), path.basename(s.id, '.md')].includes(want) || path.basename(s.id).startsWith(`${want}-`)
      : s.id.slice(s.id.indexOf('#') + 1) === want));
    if (hits.length !== 1) throw new Refusal(`${hits.length ? `"${want}" fits ${hits.length} items` : `No item "${want}"`}. Give one id of the list:\n${list()}`);
    return hits[0];
  }
  if (step === 'fix_all') {
    const n = intOf(args.round, 'round');
    const offered = all.filter((s) => s.offered);
    if (n == null) return offered[0] || all[0];
    const hit = all.find((s) => s.round === n);
    if (!hit) throw new Refusal(`No review round ${n}. Rounds: ${all.map((s) => s.round).filter(Boolean).join(', ') || 'none'}.`);
    // The fix queue takes the rounds in order: the first one it can take is the one it starts.
    if (hit.offered && offered[0] !== hit) throw new Refusal(`The fix queue takes round ${offered[0].round} first. Start that round, or fix or drop its comments first.`);
    return hit;
  }
  return all[0];
}

// The folder of the start form, and the prompt and item for it: `swapFolder` (public/swapbase.js) composes them, the
// same as the "change" handler of `start-dir` in public/app.js.
function formFor(st, folder, rules) {
  const { prompt, item } = st;
  if (!folder || folder === st.folder) return { folder: st.folder, prompt, item };
  if (!st.folders.includes(folder)) throw new Refusal(`${st.step} runs only in: ${st.folders.join(', ')}.`);
  const next = swapFolder({ prompt, base: st.bases?.[st.folder], rule: rules?.[st.folder], item }, folder, { bases: st.bases, rules, items: st.items });
  return { folder, prompt: next.prompt, item: next.item };
}

const runWords = (model, effort) => `model ${model || 'your setting'}, effort ${effort || 'your setting'}`;
const nextLine = (key, more = '') => `Next: next ${JSON.stringify({ key })}${more}.`;
const waitLine = (key) => `Next: wait ${JSON.stringify({ key })}: it answers when the work ends, pauses or asks something. "agents ${key}" shows it now.`;

// A start form: the session the page's "▶ Start in the background" starts (POST /api/start with the form's fields).
async function startForm(f, st, args) {
  // Plan: the resume brief is built at the start, as the page builds it on the click (GET /api/brief).
  const brief = st.step === 'plan' ? planPrompt(f.key) : null;
  const { folder, prompt, item } = formFor(brief ? { ...st, prompt: brief.prompt } : st, args.folder, brief ? brief.rules : st.rules);
  if (!prompt) throw new Refusal(`${st.step} has no prompt now. Read "next ${f.key}".`);
  let { provider, model, effort } = st;
  // Claude queue items get their model pick now. A Codex or external form already has its saved choice or the
  // settings of its note (`startRun` of public/provider.js gives no Claude recommendation to another provider).
  if (st.step === 'start_item' && (st.provider || 'claude') === 'claude') {
    const q = featureItems(f.key).items.find((i) => i.id === st.id && !i.done);
    if (q?.runInput) ({ provider, model, effort } = startRun(st.kind, await runNow(q.runInput), f.runDefault));
  }
  const text = launchPrompt(prompt, args.extra);
  const started = await asButton(() => startSession({
    key: f.key, item, claim: st.claim, taskContext: st.taskContext, provider, kind: st.kind, cwd: folder, name: `${f.title}: ${item}`.slice(0, 70), prompt: text, model, effort,
  }));
  return [
    `Started ${st.step} ("${st.label}") of ${f.key}.`,
    `- session: ${started.sessionId}${provider && provider !== 'claude' ? ` (${provider})` : ''}`,
    `- folder: ${started.cwd}`,
    `- item: ${item}`,
    `- ${runWords(started.model, started.effort)}`,
    ...(st.claim ? [`- the task line is marked in progress: ${st.claim.file}`] : []),
    waitLine(f.key),
  ].join('\n');
}

function checkUsage(step, provider) {
  if (provider === 'claude') {
    const spent = limitSpent();
    if (spent) throw new Refusal(`${step} starts a session, and a usage limit is spent: ${spent}. A new session would use paid usage credits. Wait until it resets, or ask the user (the page starts it with a warning).`);
  }
}

export async function startGuide(guide, { repo, provider, scope }) {
  checkUsage(`guide_${guide}`, provider);
  const started = await asButton(() => startSession({ kind: 'guide', guide, repo, provider, scope }));
  const selection = scope && scope !== '.' ? ` (check scope: ${scope})` : '';
  return `Started the ${guide} guide for ${repo}${selection}.\n- session: ${started.sessionId} (${provider})\n- folder: ${started.cwd}\nOpen it in Sessions.`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "Run all" / "Run the next item" of the Queue page: the queue starts its first session itself, after its checks and the
// model pick. The answer waits for that session (or a pause, a wait, the end).
async function startQueue(f, st, count) {
  await asButton(() => queueOp({ op: 'start', count, scope: st.scope }, { mcp: true }));
  const end = Date.now() + QUEUE_WAIT_MS;
  let r = runSummary(st.scope);
  while (r?.status === 'running' && !r.current?.sessionId && !r.waiting && Date.now() < end) {
    await sleep(200);
    r = runSummary(st.scope);
  }
  const head = `Started the queue ${st.scope} ("${st.label}") of ${f.key}: ${count} item${count === 1 ? '' : 's'}, in ${r?.dir || st.folder || 'its folder'}. It was started through MCP: it pauses before an item when a usage limit is spent.`;
  if (!r || r.status === 'idle') return [head, `It ended at once: ${oneLine(r?.reason) || 'no item was ready'}.`, nextLine(f.key)].join('\n');
  if (r.status === 'paused') return [head, `It paused at once: ${oneLine(r.reason)}`, nextLine(f.key, ' shows what to do')].join('\n');
  if (r.waiting) return [head, `It waits: ${oneLine(r.waiting)}`, waitLine(f.key)].join('\n');
  if (!r.current?.sessionId) return [head, 'Its first session is still starting (the model pick runs first).', waitLine(f.key)].join('\n');
  return [
    head,
    `- first item: ${oneLine(r.current.label)}`,
    `- session: ${r.current.sessionId}`,
    `- folder: ${r.dir}`,
    `- ${runWords(r.current.run?.model, r.current.run?.effort)}`,
    waitLine(f.key),
  ].join('\n');
}

// `do <key> <step>`: the button of the step, when the step list offers it now.
export async function doStep(args) {
  const key = keyOf(args.key);
  const step = String(args.step || '').trim();
  if (!STEPS.includes(step)) throw new Refusal(`Unknown step "${step}". Steps: ${STEPS.join(', ')}. "next ${key}" lists the ones offered now.`);
  const f = featureWithSteps(key, { visit: false });
  const st = entryOf(f, step, args);
  if (!st?.offered) throw new Refusal(`${step} is not offered now for ${key}: ${st?.why || 'not offered'}. Read "next ${key}".`);
  // The installer checked the previous board snapshot. Refuse a stale target
  // before either write, even though manual Close can keep unfinished items.
  if (args.cleanupBranch !== undefined) {
    if (!['close', 'worktree_remove'].includes(step) || key !== args.key ||
        !f.cleanupEligible || !f.allDone || f.needsMe || f.active || f.failedChecks ||
        !f.cleanupTree || f.cleanupTree.branch !== args.cleanupBranch || f.cleanupTree.dir !== args.folder ||
        (step === 'close' ? args.tasks !== 'keep' : !f.closed || args.repo !== f.repo)) {
      throw new Refusal('Release cleanup target changed or has unfinished work.');
    }
  }
  // The MCP-only usage rule: a driver cannot see the page's warning, so it never starts a session on paid credits.
  // The meters are Claude meters, so only a Claude session is refused (a step with no form of its own is the queue's,
  // which is Claude too). Codex and an external executor have their own accounts and are not counted here.
  if (SESSION_STEPS.includes(step)) checkUsage(step, st.provider || 'claude');
  switch (step) {
    case 'build': {
      const count = intOf(args.count, 'count') ?? st.count;
      return startQueue(f, st, count);
    }
    case 'fix_all': return startQueue(f, st, 1);
    case 'worktree_make': {
      const out = await asButton(() => worktreeOp({ op: 'make', key, repo: st.repo, base: args.base }, { users: folderUsers }));
      return [
        `Made the worktree of ${key} in ${out.repo}: ${out.folder}, branch ${out.branch} (from ${out.base}). The home note has its line under "## Worktrees".`,
        ...(out.fetchError ? [`- ${out.fetchError}`] : []),
        ...(out.linkError ? [`- link: ${out.linkError}`] : []),
        ...(out.setup ? [`- setup ${out.setup.ok ? 'ran' : 'FAILED'}: ${out.setup.cmd}${out.setup.ok ? '' : `\n${out.setup.output.split('\n').slice(-5).join('\n')}`}`] : []),
        nextLine(key),
      ].join('\n');
    }
    case 'worktree_remove': {
      const out = await asButton(() => worktreeOp({ op: 'remove', key, repo: st.repo }, { users: folderUsers }));
      return `Removed the worktree ${out.folder} of ${key} (repo ${out.repo}); the branch ${out.branch || ''} stays, and its line is out of the home note.\n${nextLine(key)}`;
    }
    case 'read_pr_comments': {
      const out = await asButton(() => readPrComments({ key, expect: st.expect }));
      return `${out.text}\n${nextLine(key, out.count ? ' (fix_all is offered for the new round)' : '')}`;
    }
    case 'close': {
      const tasks = args.tasks;
      if (!tasks && st.choices.length > 1) throw new Refusal(`close needs "tasks": what happens to the ${st.open.tasks.length} open tasks and ${st.open.tickets.length} open tickets: ${st.choices.join(', ')}. Ask the user.`);
      const how = tasks || 'keep';
      if (!st.choices.includes(how)) throw new Refusal(`"tasks" is one of: ${st.choices.join(', ')}.`);
      const keep = how === 'keep';
      await asButton(() => actOnNote({ action: 'close', file: f.home, tasks: how, items: keep ? [] : st.open.tasks, tickets: keep ? [] : st.open.tickets }));
      const left = st.open.tasks.length + st.open.tickets.length;
      return [
        `Closed ${key}: the line **Closed:** is in ${f.home}.`,
        left ? `- ${st.open.tasks.length} open tasks and ${st.open.tickets.length} open tickets: ${{ cancel: 'cancelled', delete: 'deleted', keep: 'kept as they were' }[how]}.` : '- nothing was open.',
        nextLine(key, ' (remove the worktree, clean up)'),
      ].join('\n');
    }
    default: return startForm(f, st, args);
  }
}

// `feature_new`: "Create the feature" of "New feature": the note, then the worktree when the repo has a git folder.
export async function featureNew({ repo, title, slug, problem, goal, base }) {
  const out = await asButton(() => newFeatureOp({ repo, title, slug, problem, goal, base }));
  return [
    `Made the feature ${out.key}: ${out.file}.`,
    '- Display name: ' + String(title).replace(/\s+/g, ' ').trim(),
    out.worktree ? `- worktree: ${out.worktree.folder}, branch ${out.worktree.branch}${out.worktree.setup && !out.worktree.setup.ok ? ` (setup FAILED: ${out.worktree.setup.cmd})` : ''}`
      : out.worktreeError ? `- no worktree: ${out.worktreeError} Call "do" with step worktree_make when the cause is fixed.` : `- no worktree: ${repo} has no git folder under ${config.projectsDir}, so the feature keeps only its note.`,
    nextLine(out.key),
  ].join('\n');
}

export const JOBS = ['plugin_run', 'summary_rebuild', 'usage_refresh', 'codex_estimate', 'health'];

// `job <name>`: what the button of the job runs.
export async function job({ name, key, plugin, id, model, effort, reset, revision }) {
  switch (name) {
    case 'plugin_run': {
      const names = listPlugins().map((p) => p.name);
      if (!plugin || !names.includes(plugin)) throw new Refusal(`plugin_run needs "plugin": the name of a plugin. Plugins: ${names.join(', ') || 'none'}.`);
      const { startedAt } = await asButton(() => runPlugin(plugin));
      const p = getPlugin(plugin);
      return `The ${p.title} run started at ${startedAt}. It runs in the background (at most ${Math.round(p.timeoutMs / 60_000)} minutes) and puts ${p.note} in place after a good run.`;
    }
    case 'codex_estimate': {
      if (!key) throw new Refusal('codex_estimate needs a feature key.');
      if (reset !== undefined && typeof reset !== 'boolean') throw new Refusal('Expected a boolean reset.');
      const override = model !== undefined || effort !== undefined;
      if (reset && override) throw new Refusal('Use reset or a model and effort, not both.');
      const body = { id, revision };
      if (reset) body.choice = null;
      else if (override) {
        if (![model, effort].every((v) => typeof v === "string" && v.trim())) throw new Refusal('Provide both model and effort.');
        body.choice = { model, effort };
      }
      const f = feature(keyOf(key), { visit: false });
      const { estimates } = await asButton(() => estimateFeature(f, body));
      notify();
      const revisions = new Map(estimateItems(f).map((i) => [i.id, revisionOf(i)]));
      return reset ? 'Cleared the saved choice.' : fit(estimates.map((e) =>
        [e.id, e.model, e.effort, e.complexity, 'revision=' + revisions.get(e.id), oneLine(e.why)].join(' · ')), 'Use codex_estimate with one item id.') || 'No open items.';
    }
    case 'summary_rebuild': {
      if (!key) throw new Refusal('summary_rebuild needs "key": the feature whose summary is built again.');
      const f = feature(keyOf(key), { visit: false });
      await asButton(() => rebuild({ doc: f.home }));
      return `The summary of ${f.key} (${f.home}) is being built again: one claude -p call. The feature page shows it when it is done.`;
    }
    case 'health': {
      const { checks } = await asButton(healthJob);
      return fit(checks.map(c => [c.status.toUpperCase(), c.name, c.message, c.fix].filter(Boolean).join(' · ')), 'Open the usage panel for details.');
    }
    case 'usage_refresh': {
      const u = await asButton(() => usageOp({ refresh: true }));
      const failed = u.sources.find((x) => x.name === 'Usage command')?.error;
      return `${usageText(u)}${failed ? `\nThe usage command failed: ${failed}` : ''}`;
    }
    default: throw new Refusal(`Unknown job "${name}". Jobs: ${JOBS.join(', ')}.`);
  }
}
