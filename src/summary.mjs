import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { askJson } from './claude.mjs';
import { config } from './config.mjs';
import { readDoc } from './vault.mjs';
import { getSummary, saveSummary, saveSummaryError } from './store.mjs';

// A 5-line summary and a plan map of a feature's main plan file (its spec or home note).
// Claude writes them from the file alone: `claude -p` with no tools and no saved session.
// SQLite keeps them by the hash of the file, so a changed file gets a new summary, and the
// whole table can be deleted and built again. Every line names the section it comes from.

const PROMPT_VERSION = 1; // bump when the prompt or the schema changes: every summary is built again
const QUIET_MS = 20_000; // an agent may still be writing a file that changed just now
const MIN_CHARS = 300; // a shorter file is its own summary

const SYSTEM = `You read one plan file of a software feature. You return JSON for a dashboard. You do not use tools.

The reader owns the plan. English is not their first language. Write short, plain sentences with common words. No idioms, no markdown, no backticks. Keep names of files, tables, tools and tickets as they are written.

summary: exactly 5 lines. Together they tell what this plan is about and where it stands.
Cover, in this order, as far as the file has it: 1. the problem or goal, 2. the approach, 3. the main parts or decisions, 4. the order of the work or what is done now, 5. how we know it is finished.
- text: one sentence, at most 18 words. Only facts from the file. Do not guess.
- section: the heading this line comes from, copied exactly from the list "Headings". Use "" for text above the first heading.

plan: the steps of the work in order, for a small diagram. 0 to 10 steps.
- id: "s1", "s2", ...
- label: at most 6 words.
- after: ids of the steps that must be finished first. Empty for a step that can start at once.
- tickets: the ticket numbers the file gives for this step, like "01". Empty when it gives none.
- done: true only when the file says this step is finished.
- section: as for summary.
Return an empty plan when the file has no steps, phases, batches or tickets.`;

const str = { type: 'string' };
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'plan'],
  properties: {
    summary: { type: 'array', minItems: 5, maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['text', 'section'], properties: { text: str, section: str } } },
    plan: {
      type: 'array', maxItems: 10,
      items: {
        type: 'object', additionalProperties: false, required: ['id', 'label', 'after', 'tickets', 'done', 'section'],
        properties: { id: str, label: str, after: { type: 'array', items: str }, tickets: { type: 'array', items: str }, done: { type: 'boolean' }, section: str },
      },
    },
  },
};

// ---- the file ----------------------------------------------------------------

// What the plan says. The `## Tasks` list and the Now / Next / Stage lines change with every
// step of the work; the page shows them live, and they would rebuild the summary all the time.
function planText(md) {
  const out = [];
  let skip = 0, fence = false;
  for (const line of md.split('\n')) {
    if (line.trimStart().startsWith('```')) fence = !fence;
    const h = !fence && line.match(/^(#{1,6}) +(.+)$/);
    if (h && skip && h[1].length <= skip) skip = 0;
    if (h && !skip && /^tasks$/i.test(h[2].trim())) skip = h[1].length;
    if (skip || /^\*\*(now|next|stage)\b[^*]*\*\*/i.test(line)) continue;
    out.push(line);
  }
  return out.join('\n');
}

// A heading as the page shows it: the text that inline() in public/app.js makes of it.
const shown = (s) => String(s || '')
  .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (m, p, t) => t || p.split('/').pop())
  .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1')
  .replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/~~([^~]+)~~/g, '$1')
  .replace(/\s+/g, ' ').trim();

// Headings outside code blocks, as the page's reader finds them.
function headingsOf(md) {
  const out = [];
  let fence = false;
  for (const line of md.split('\n')) {
    if (line.trimStart().startsWith('```')) { fence = !fence; continue; }
    const h = !fence && line.match(/^#{1,6} (.+)$/);
    if (h) out.push(shown(h[1]));
  }
  return out;
}

const key = (s) => shown(s).replace(/^#+\s*/, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// The heading Claude named, as it is in the file. A name it changed a little still finds it;
// a name that is not there links to the top of the file.
function sectionOf(given, heads) {
  const k = key(given);
  if (!k) return '';
  const close = (h) => key(h).length > 3 && k.length > 3 && (key(h).startsWith(k) || k.startsWith(key(h)));
  return heads.find((h) => key(h) === k) ?? heads.find(close) ?? '';
}

const oneLine = (s) => String(s || '').replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();

function clean(out, heads) {
  const summary = (out.summary || []).slice(0, 5).map((l) => ({ text: oneLine(l.text), heading: sectionOf(l.section, heads) })).filter((l) => l.text);
  if (!summary.length) throw new Error('Claude returned no summary lines.');
  const seen = new Set();
  const steps = (out.plan || []).filter((s) => s.id && oneLine(s.label) && !seen.has(s.id) && seen.add(s.id)).slice(0, 10);
  const plan = steps.map((s) => ({
    id: s.id, label: oneLine(s.label), heading: sectionOf(s.section, heads), done: !!s.done,
    after: (s.after || []).filter((a) => a !== s.id && seen.has(a)), tickets: (s.tickets || []).map(oneLine).filter(Boolean),
  }));
  return { summary, plan };
}

// ---- builds (askJson runs them one at a time) --------------------------------------

const hashOf = (text, model) => crypto.createHash('sha1').update(`${PROMPT_VERSION}\n${model}\n${text}`).digest('hex');
const busy = new Set(), timers = new Map(); // busy: building, or waiting in the askJson queue
let onBuilt = () => {};

// The server passes a function that tells open pages to reload.
export const whenBuilt = (fn) => { onBuilt = fn; };

async function build(doc) {
  const md = readDoc(doc);
  const model = config.summaryModel;
  if (!md || !model) return;
  const text = planText(md);
  const hash = hashOf(text, model);
  const heads = headingsOf(md);
  const prompt = `Headings:\n${heads.map((h) => `- ${h}`).join('\n')}\n\nFile ${path.basename(doc)}:\n\n${text}`;
  try {
    saveSummary(doc, { hash, model, body: clean(await askJson(prompt, { model, schema: SCHEMA, system: SYSTEM }), heads) });
  } catch (e) {
    console.error(`summary failed: ${doc}: ${e.message}`);
    saveSummaryError(doc, hash, e.message);
  }
}

async function start(doc) {
  if (busy.has(doc)) return;
  busy.add(doc);
  try { await build(doc); } finally {
    busy.delete(doc);
    onBuilt();
  }
}

function startSoon(doc) {
  if (busy.has(doc) || timers.has(doc)) return;
  let age = QUIET_MS;
  try { age = Date.now() - fs.statSync(path.join(config.vault, doc)).mtimeMs; } catch { /* gone: build says so */ }
  if (age >= QUIET_MS) return start(doc);
  timers.set(doc, setTimeout(() => { timers.delete(doc); start(doc); }, QUIET_MS - age));
}

// "Build again" on the page: only for a file the tool has summed up, or tried to, before.
export function rebuild({ doc }) {
  if (!config.summaryModel) throw new Error('Summaries are off: "summaryModel" in config.local.json is empty.');
  if (!getSummary(String(doc || ''))) throw new Error('This file has no summary.');
  start(doc);
  return { ok: true };
}

// ---- for the page ------------------------------------------------------------------

const num = (n) => String(Number(String(n).replace(/\D/g, '')) || n);

// A step's state comes from its tickets when the file names them, else from the file's words.
function withState(step, tickets) {
  const mine = tickets.filter((t) => step.tickets.some((n) => num(n) === num(t.num)));
  if (!mine.length) return { ...step, state: step.done ? 'done' : null, ticketsDone: 0, ticketsTotal: 0 };
  const s = mine.map((t) => t.state);
  const state = s.every((x) => x === 'done') ? 'done' : s.includes('needs-me') ? 'needs-me' : s.some((x) => ['doing', 'review', 'done'].includes(x)) ? 'doing' : 'todo';
  return { ...step, state, ticketsDone: s.filter((x) => x === 'done').length, ticketsTotal: mine.length };
}

// The summary of a feature's main file, as the page shows it. With `build`, a missing or old
// summary starts building; the page reloads when it is done.
// state: ready · building (lines may be the old ones) · failed (error says why).
export function summaryOf(f, { build = false } = {}) {
  const doc = f.home;
  const model = config.summaryModel;
  const md = doc && model ? readDoc(doc) : null;
  if (!md) return null;
  const text = planText(md);
  if (text.trim().length < MIN_CHARS) return null;
  const hash = hashOf(text, model);
  const row = getSummary(doc);
  const fresh = row?.hash === hash;
  const running = busy.has(doc) || timers.has(doc);
  const failed = !fresh && !running && row?.failed_hash === hash ? row.error : null;
  if (build && !fresh && !failed) startSoon(doc);
  const body = row?.body ? JSON.parse(row.body) : { summary: [], plan: [] };
  return {
    doc, model: row?.model || model, builtAt: row?.built_at || null, error: failed,
    // "Build again" runs on a file that did not change: it is building, not ready.
    state: running || (!fresh && !failed) ? 'building' : fresh ? 'ready' : 'failed',
    lines: body.summary, plan: body.plan.map((s) => withState(s, f.tickets)),
  };
}
