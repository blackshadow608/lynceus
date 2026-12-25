import crypto from 'node:crypto';
import { workflow } from './config.mjs';
import { askJson } from './claude.mjs';
import { getPick, savePick } from './store.mjs';
import { notify } from './events.mjs';

// The model and effort level of a session that does one task or ticket, strongest first:
//   1. the note: `model:` / `effort:` sub-lines under a task, `**Model:**` / `**Effort:**` in a ticket
//   2. a pick: a cheap model (workflow.json run.picker, haiku) reads the task text once and
//      chooses; SQLite keeps the answer by the hash of the text, so it is asked again only
//      when the text changes
//   3. the default in workflow.json run.default
// On 2026-11-30 every background session ran on the user's own setting (Opus, xhigh) and the
// 5-hour spend limit was hit. Most tasks need much less.

const PROMPT_VERSION = 4; // bump when the prompt or the schema changes: every task is picked again
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_RE = /^[a-z][\w.[\]-]{1,60}$/i;

const CLAUDE_ALIASES = ['haiku', 'sonnet', 'opus'];

export function runConf(r = workflow().run || {}) {
  // Automatic picks use subscription aliases only; explicit note/default settings stay intact.
  const models = (Array.isArray(r.models) ? r.models : CLAUDE_ALIASES).filter((m) => CLAUDE_ALIASES.includes(m));
  return {
    picker: models.length ? (r.picker === undefined ? 'haiku' : r.picker || null) : null,
    models,
    model: r.default?.model || 'sonnet',
    effort: r.default?.effort || 'medium',
  };
}

// A stage default is a local lookup, never a paid pick. The driver applies it only after
// explicit choices, and only when its available model/effort options contain the pair.
export function claudeStageChoice(step, { models = runConf().models, efforts = EFFORTS } = {}) {
  const defaults = {
    plan: ['opus', 'high'], ticket_review: ['opus', 'high'], review: ['opus', 'high'],
    monitor: ['sonnet', 'medium'], deliver: ['sonnet', 'high'], cleanup: ['sonnet', 'medium'],
  };
  if (!Object.hasOwn(defaults, step)) return null;
  const [model, effort] = defaults[step];
  return models.includes(model) && efforts.includes(effort) ? { model, effort } : null;
}

const SYSTEM = (models) => `You choose the model and the effort level for a Claude Code session. The session does one task alone in a code repo, with no person watching. You see only the task text. You do not use tools.
A budget you may see limits only this pick, not the session. Never choose a cheaper model because of it.

Models, cheapest first: ${models.join(', ')}. Effort levels, lowest first: low, medium, high, xhigh.
Cost grows fast with both. Choose the cheapest pair that will very likely finish the task right the first time. A failed run costs more than a bigger model.

Guide:
- sonnet, medium is the default for normal scoped work with clear acceptance criteria, including several files, reading unfamiliar code, and adding tests. A new module or a design choice alone does not require opus.
- sonnet, high: complex but bounded work, such as a difficult local bug, a multi-file refactor, or substantial implementation and test reasoning within one subsystem.
- opus, high: cross-cutting changes with concurrency or coordination hazards, data migration/integrity risks, or release, deployment and rollback risks spanning subsystems. Prefer it when an error could corrupt data or break a release.
- haiku, low: only a trivial mechanical edit with an exact target and enough supplied context to verify it: a typo, one literal value, or a supported rename. Never haiku for ambiguous work, behavior changes, concurrency, data or release risks.
- Do not escalate merely because tests are needed, code must be located, or the task is long. For vague work choose sonnet, high unless concrete cross-cutting risks justify opus, high. Do not routinely choose xhigh.
- A research session only reads code and notes and writes findings and questions; it changes no code. Prefer sonnet, medium; sonnet, high for complex scoped investigation. Use opus, high only for cross-cutting concurrency, data or release risk analysis. Haiku is only for a trivial supported lookup.
- Choose only from the allowed models above. Use Claude Code aliases (haiku, sonnet, opus), never fable or a dated API model ID. If a guide model is unavailable, choose an allowed model that can safely complete the work.

why: one plain sentence, at most 15 words: what in the task led to this choice.`;

const schemaOf = (models) => ({
  type: 'object', additionalProperties: false, required: ['model', 'effort', 'why'],
  properties: { model: { type: 'string', enum: models }, effort: { type: 'string', enum: EFFORTS.slice(0, 4) }, why: { type: 'string' } },
});

const hashOf = (text, conf) => crypto.createHash('sha1').update(`${PROMPT_VERSION}\n${conf.picker}\n${conf.models.join(',')}\n${text}`).digest('hex');

// `busy` holds the running or waiting picks (askJson runs them one at a time); `failed` keeps an
// error for FAIL_TTL_MS, so a page view tries again after that. `runNow` tries at once.
const FAIL_TTL_MS = 5 * 60_000;
const busy = new Map(), failed = new Map();

function failedWhy(hash) {
  const f = failed.get(hash);
  if (f && Date.now() - f.at > FAIL_TTL_MS) failed.delete(hash);
  return failed.get(hash)?.message;
}

function pick(hash, text, conf) {
  if (busy.has(hash)) return busy.get(hash);
  const p = (async () => {
    try {
      const out = await askJson(text, { model: conf.picker, schema: schemaOf(conf.models), system: SYSTEM(conf.models), budgetUsd: 0.1, timeoutMs: 90_000 });
      if (!conf.models.includes(out.model) || !EFFORTS.slice(0, 4).includes(out.effort)) throw new Error(`answer out of range: ${out.model} / ${out.effort}`);
      savePick(hash, { model: out.model, effort: out.effort, why: String(out.why || '').replace(/\s+/g, ' ').trim().slice(0, 160), picker: conf.picker });
      failed.delete(hash);
    } catch (e) {
      console.error(`pick failed: ${text.split('\n')[0].slice(0, 80)}: ${e.message}`);
      failed.set(hash, { message: e.message, at: Date.now() });
    } finally {
      busy.delete(hash);
      notify();
    }
  })();
  busy.set(hash, p);
  return p;
}

// What the note says, if it is a value the CLI takes.
function fromNote(note = {}) {
  const model = String(note.model || '').trim(), effort = String(note.effort || '').trim().toLowerCase();
  const bad = [model && !MODEL_RE.test(model) && `model "${model}"`, effort && !EFFORTS.includes(effort) && `effort "${effort}"`].filter(Boolean);
  return { model: MODEL_RE.test(model) ? model : null, effort: EFFORTS.includes(effort) ? effort : null, bad };
}

// The model and effort an item would start with now. `text` is what the picker reads; `note`
// holds the values written in the note. With `build`, a missing pick starts in the background.
// source: note · picked · picking · default. `how` says it in words for the page and the log.
export function runOf({ text, note }, { build = false } = {}) {
  if (note?.provider && note.provider !== 'claude') {
    const { provider, model = '', effort = '' } = note;
    return { provider, model, effort, source: 'note', how: model || effort ? 'set in the note' : 'uses your provider settings' };
  }
  const conf = runConf();
  const n = fromNote(note);
  const ignored = n.bad.length ? ` (${n.bad.join(', ')} in the note is not known)` : '';
  if (n.model && n.effort) return { model: n.model, effort: n.effort, source: 'note', how: 'set in the note' };
  const hash = conf.picker ? hashOf(text, conf) : null;
  const got = hash && getPick(hash);
  if (hash && !got && build && !failedWhy(hash)) pick(hash, text, conf);
  const base = got || conf;
  const model = n.model || base.model;
  // Claude Code does not advertise effort control for Haiku 4.5. Never infer
  // a flag for it from the picker's shared schema. Keep explicit note choices.
  const effort = n.effort || (model === 'haiku' ? '' : base.effort);
  const part = n.model ? 'model set in the note, effort ' : n.effort ? 'effort set in the note, model ' : '';
  if (got) return { model, effort, source: part ? 'note' : 'picked', how: `${part}picked by ${got.picker}${got.why ? `: ${got.why}` : ''}${ignored}`, why: got.why };
  const reason = !conf.picker ? 'the picker is off (workflow.json run.picker)' : busy.has(hash) ? `${conf.picker} is still picking`
    : failedWhy(hash) ? `${conf.picker} could not pick: ${failedWhy(hash)}` : `${conf.picker} has not picked yet`;
  return { model, effort, source: busy.has(hash) ? 'picking' : part ? 'note' : 'default', how: `${part}default, because ${reason}${ignored}` };
}

// For the queue, just before a start: wait for the pick if there is none yet.
export async function runNow(item) {
  if (item.note?.provider && item.note.provider !== 'claude') return runOf(item);
  const conf = runConf();
  const n = fromNote(item.note);
  if (conf.picker && !(n.model && n.effort)) {
    const hash = hashOf(item.text, conf);
    if (!getPick(hash)) await pick(hash, item.text, conf);
  }
  return runOf(item);
}
