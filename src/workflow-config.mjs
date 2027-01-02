// The workflow contract: the closed vocabulary a stage's `done` may name,
// the stage key table, the two checks every caller shares — whether a
// workflow is well formed, and whether one stage may move to another — and
// `workflowFor`, which resolves one repo's workflow from the settings.
// `src/vault.mjs` reads `FACTS` for its own `RULES` prose instead of holding
// a second copy. Docs: `docs/stages.md`.
import { placeOf } from './place.mjs';
import path from 'node:path';
import { TABS } from '../public/stage-controls.js';
import { config, readSettings, workflow, ROOT } from './config.mjs';
import { profileOf, profileReading } from './profile.mjs';

// The prose `stagesOf` in `src/vault.mjs` shows for each named fact.
export const FACTS = {
  planted: 'the home note lists a worktree under ## Worktrees, or the repo has no git folder, or the feature is monitored or closed, or it already has tickets, tasks, a spec or a plan file',
  hasPlan: 'any one of these is present — a spec or plan inside the feature folder, another supporting file outside review rounds, a nonempty **Approach:** header, a decision, or an active ticket or task',
  hasTickets: 'tickets or tasks exist',
  allTicketsDone: 'every ticket and task is done',
  reviewed: 'every ticket and task is done and the last review round has no open comment; a repo with a remote also needs a **PR:** line and an approved PR',
  delivered: 'the feature branch is in the branch of the main checkout; a repo with a remote: the PR is merged',
  monitored: 'the home note has a **Monitored:** line with a date and ok',
  closed: 'the home note has a **Closed:** line',
  end: 'this is the last stage',
};

// `file:<glob>[|<glob>…]` and `checks:<glob>[|<glob>…]` are also facts, with
// their globs taking the place of fixed prose: a `file:` fact holds when a
// doc of the feature matches one of its globs, a `checks:` fact holds when
// every checkbox of such a doc is ticked. A glob list with an empty entry
// (including none at all) is outside the vocabulary.
const GLOB_FACT_RE = /^(file|checks):(.*)$/;

function globsOf(fact) {
  const m = typeof fact === 'string' ? GLOB_FACT_RE.exec(fact) : null;
  if (!m) return null;
  const parts = m[2].split('|');
  return parts.length > 0 && parts.every(Boolean) ? parts : null;
}

// Whether `fact` is in the published vocabulary: a key of `FACTS`, or a
// `file:`/`checks:` fact with at least one non-empty glob.
export function isFact(fact) {
  return typeof fact === 'string' && (Object.hasOwn(FACTS, fact) || globsOf(fact) !== null);
}

// The one-sentence prose of a fact, or null when it is outside the vocabulary.
export function factProse(fact) {
  if (Object.hasOwn(FACTS, fact)) return FACTS[fact];
  const globs = globsOf(fact);
  if (!globs) return null;
  return fact.startsWith('checks:') ? `every check in ${globs.join(' or ')} is ticked` : `a file exists: ${globs.join(' or ')}`;
}

// The keys a stage of the spec may hold (table of `docs/stages.md`). Any
// other key makes the workflow invalid: a typo is an error, never silence.
export const STAGE_KEYS = ['id', 'label', 'done', 'aliases', 'auto', 'final', 'next', 'start', 'startLabel', 'tab', 'view'];

// Only complete, feature-level session forms can be selected without an item or round.
export const STAGE_STEPS = new Map([
  ['plan', 'plan'], ['review', 'review'], ['ticketReview', 'ticket_review'], ['openPr', 'open_pr'],
  ['deliver', 'deliver'], ['monitor', 'monitor'], ['cleanup', 'cleanup'],
]);
const ID_RE = /^[a-z][a-z0-9_-]*$/;
const plain = (value) => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const word = (value) => typeof value === 'string' && !!value && value === value.trim().replace(/\s+/g, ' ');

// Names a stage in an error sentence: by its id when it has a usable one, else by its position (1-based).
function nameOf(stage, i) {
  return stage && typeof stage.id === 'string' && stage.id ? `stage "${stage.id}"` : `stage ${i + 1}`;
}

// Validates a workflow (a plain list of stage objects, the shape of `stages`
// in `workflow.json`). Returns `{ stages, errors }`: `errors` is a list of
// plain sentences, each naming the stage id or its position; `stages` is the
// list itself when it is valid, else `[]`. `pr` is the repo's own
// `[review] pr` setting: a workflow for such a repo must also bind a stage
// to `reviewed`.
export function validateWorkflow(def, { pr = false, monitor = false } = {}) {
  const errors = [];
  if (plain(def) && Object.hasOwn(def, 'stages')) {
    for (const key of Object.keys(def)) if (key !== 'stages') errors.push(`unknown workflow key "${key}"`);
    def = def.stages;
  }
  if (!Array.isArray(def) || def.length === 0) return { stages: [], errors: [...errors, 'the workflow has no stages'] };

  const seenIds = new Set();
  const names = new Map();
  const ids = new Set();
  def.forEach((stage) => { if (stage && typeof stage === 'object' && typeof stage.id === 'string' && stage.id) ids.add(stage.id); });

  def.forEach((stage, i) => {
    if (!plain(stage)) { errors.push(`stage ${i + 1} is not an object`); return; }
    const n = nameOf(stage, i);
    if (typeof stage.id !== 'string' || !stage.id) errors.push(`${n} has no id`);
    else if (!ID_RE.test(stage.id)) errors.push(`${n} has an id that is not lowercase letters, digits, "-" or "_" starting with a letter`);
    else if (seenIds.has(stage.id)) errors.push(`${n} has an id used by another stage`);
    if (typeof stage.id === 'string') seenIds.add(stage.id);

    if (!word(stage.label)) errors.push(`${n} has no label or an invalid single-line label (use single spaces between words)`);
    else if (stage.label.length > 24) errors.push(`${n} has a label longer than 24 characters`);

    if (!isFact(stage.done)) errors.push(`${n} has a "done" fact outside the vocabulary`);

    for (const key of ['auto', 'final']) {
      if (Object.hasOwn(stage, key) && typeof stage[key] !== 'boolean') errors.push(`${n} needs a boolean for "${key}"`);
    }
    for (const key of ['start', 'startLabel', 'tab', 'view']) {
      if (Object.hasOwn(stage, key) && !word(stage[key])) errors.push(`${n} needs a nonempty single line of text for "${key}"`);
    }
    if (stage.start && !STAGE_STEPS.has(stage.start)) errors.push(`${n} has an unsupported start prompt`);
    if (stage.startLabel && !stage.start) errors.push(`${n} needs a start prompt for startLabel`);
    if (stage.tab && !TABS.some(([id]) => stage.tab === id)) errors.push(`${n} has an unknown tab`);
    if (stage.view && (!['open', 'all', 'map'].includes(stage.view) || (stage.tab && stage.tab !== 'work'))) {
      errors.push(`${n} needs a work view of open, all or map on the work tab`);
    }
    if (Object.hasOwn(stage, 'aliases') && (!Array.isArray(stage.aliases) || !stage.aliases.every(word))) {
      errors.push(`${n} needs a list of nonempty single-line names with single spaces for "aliases"`);
    }
    // Buttons write labels, and old notes may contain an id or alias. Each must round-trip.
    for (const name of [stage.id, stage.label, ...(Array.isArray(stage.aliases) ? stage.aliases : [])].filter(word)) {
      const key = name.toLowerCase();
      if (names.has(key) && names.get(key) !== i) errors.push(`${n} shares the stage name "${name}" with another stage`);
      names.set(key, i);
    }
    if (Object.hasOwn(stage, 'next')) {
      if (!Array.isArray(stage.next)) errors.push(`${n} has a "next" that is not a list`);
      else for (const to of stage.next) {
        if (to === stage.id) errors.push(`${n} has "next" naming itself`);
        else if (!ids.has(to)) errors.push(`${n} has "next" naming an id this workflow does not have`);
      }
    }

    for (const key of Object.keys(stage)) {
      if (!STAGE_KEYS.includes(key)) errors.push(`${n} has a key "${key}" the contract does not name`);
    }
  });

  const finals = def.map((s, i) => (s?.final === true ? i : -1)).filter((i) => i >= 0);
  if (finals.length === 0) errors.push('no stage is marked final');
  else if (finals.length > 1) errors.push('more than one stage is marked final');
  else if (finals[0] !== def.length - 1) errors.push('the final stage is not the last entry');
  else if (def[finals[0]].done !== 'closed') errors.push('the final stage is not bound to the fact "closed"');

  const facts = def.map(s => s?.done);
  if (!facts.includes('delivered')) errors.push('no stage is bound to the fact "delivered"');
  if (pr && !facts.includes('reviewed')) {
    errors.push('no stage is bound to the fact "reviewed", required because this repo reviews by pull request');
  }
  const ship = facts.indexOf('delivered');
  if (ship >= 0 && facts.lastIndexOf('reviewed') > ship) errors.push('reviewed must come before delivered');
  if (facts.includes('monitored') && facts.indexOf('monitored') < facts.lastIndexOf('delivered')) {
    errors.push('delivered must come before monitored');
  }
  if (monitor && !facts.includes('monitored')) errors.push('the stable monitoring policy requires a monitored stage');

  return { stages: errors.length ? [] : def, errors };
}

// Whether a stage `from` may move to a stage `to`, both named by id, in a
// validated `stages` list: the stage after it, back to any earlier stage, or
// an id of its own `next`. An unknown `from` or `to` is refused by name.
export function canMove(stages, from, to) {
  if (!Array.isArray(stages)) return { ok: false, why: 'the workflow has no stages' };
  const i = stages.findIndex((s) => s && s.id === from);
  if (i < 0) return { ok: false, why: `"${from}" is not a stage of this workflow` };
  const j = stages.findIndex((s) => s && s.id === to);
  if (j < 0) return { ok: false, why: `"${to}" is not a stage of this workflow` };
  const extra = Array.isArray(stages[i].next) && stages[i].next.includes(to);
  if (j >= i && j !== i + 1 && !extra) {
    return { ok: false, why: `"${from}" may not move to "${to}"` };
  }
  const why = stages[j].blockedBy;
  return why ? { ok: false, why } : { ok: true };
}

// The key of `workflows` that is the fallback for every repo without its own entry: a repo folder of this name
// cannot hold its own entry (the key would mean two things at once), so it always gets the fallback too.
const DEFAULT_KEY = 'default';
const reserved = 'the repository "default" cannot have its own workflow: the key "default" always means the fallback';
const reading = 'the repo profile is still being read';

export const workflowError = (errors) => errors.find(e => e !== reserved && e !== reading);

// The feature's PR step and delivery use the same place, including the
// strongest existing session folder when there are no listed worktrees.
export function workflowProfileDirs(repo, worktrees = [], sessionsFor) {
  const main = path.join(config.projectsDir, repo);
  const sessions = worktrees.length ? [] : sessionsFor?.() ?? [];
  const { dir } = placeOf({ repo, worktrees, sessions });
  return dir && dir !== main ? [main, dir] : [main];
}

// One repo's workflow from the settings: `{ stages, source, errors }`, `source` one of `repo`, `default`, `builtin`.
// `repo` is the repository folder name directly under the projects folder (a feature key `<repo>/<slug>` gives it).
// Reads the settings fresh on every call, like `workflow()` does for `workflow.json`. Resolution order:
// `workflows[<repo>]`, `workflows.default`, then `stages` of `workflow.json` — the next one is tried whenever an
// entry is missing or does not validate, and an invalid entry's errors are kept. An unreadable settings
// file also falls back to the built-in list with a blocking error until the next successful read.
export function workflowFor(repo, { monitor = false, worktrees, sessionsFor, snapshot } = {}) {
  let raw;
  try {
    raw = readSettings(ROOT, process.env);
  } catch (error) {
    // JSON parser messages can include fragments of private settings.
    const why = error instanceof SyntaxError ? 'invalid JSON' : error.code || 'read error';
    return { stages: workflow().stages, source: 'builtin', errors: [`Cannot reload workflow settings (${why})`] };
  }
  const workflows = Object.hasOwn(raw, 'workflows') && raw.workflows;
  const hasWorkflows = !!workflows && typeof workflows === 'object' && !Array.isArray(workflows);

  const errors = [];
  if (repo === DEFAULT_KEY) errors.push(reserved);
  if (!hasWorkflows || (!Object.hasOwn(workflows, repo) && !Object.hasOwn(workflows, DEFAULT_KEY))) {
    if (!snapshot && profileReading(path.join(config.projectsDir, repo))) errors.push(reading);
    return { stages: workflow().stages, source: 'builtin', errors };
  }

  // A pending profile must count as requiring review, including during refresh.
  const profiles = snapshot ? [snapshot] : workflowProfileDirs(repo, worktrees, sessionsFor).map(profileOf);
  const pr = profiles.some(p => p.reading || !p.config || p.config.review?.pr);
  if (profiles.some(p => p.reading)) errors.push(reading);

  // Tries one entry of `workflows`: null when there is none, else its validation (kept on failure).
  const tryEntry = (key) => {
    if (!Object.hasOwn(workflows, key)) return null;
    return validateWorkflow(workflows[key], { pr, monitor });
  };

  if (repo !== DEFAULT_KEY) {
    const own = tryEntry(repo);
    if (own) {
      if (!own.errors.length) return { stages: own.stages, source: 'repo', errors };
      errors.push(...own.errors);
    }
  }

  const def = tryEntry(DEFAULT_KEY);
  if (def) {
    if (!def.errors.length) return { stages: def.stages, source: 'default', errors };
    errors.push(...def.errors);
  }

  return { stages: workflow().stages, source: 'builtin', errors };
}
