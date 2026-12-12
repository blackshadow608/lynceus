import crypto from 'node:crypto';
import fs from 'node:fs';
import { askJson } from './claude.mjs';
import { config } from './config.mjs';
import { allSessions, sessionSource, getSummary, saveSummary } from './store.mjs';
import { parseSession } from './sessions.mjs';
import { findSessionById } from './session-id.mjs';

// "What is it doing?": 2 to 3 plain lines about one session, written by a cheap model from the
// session's own log (the prompt, the last tool calls, the last words). Same rules as the plan
// summary: `claude -p`, no tools, one call at a time. It runs only from a click.
// The answer is kept in the `summaries` table as `session:<id>`, by the size of the log: an
// agent that has done more since gets a new one, an unchanged log keeps the old one.

const PROMPT_VERSION = 1; // bump when the prompt or the schema changes
const CALLS = 40; // how many of the last tool calls the model reads

const SYSTEM = `You read the log of one coding agent session. You return JSON for a dashboard. You do not use tools.

The reader is the owner of the work. English is not their first language. Write short, plain sentences with common words. No idioms, no markdown, no backticks. Keep names of files and commands as they are written.

lines: 2 or 3 lines.
- Line 1: what the agent was asked to do, in one sentence.
- Line 2: what it did so far.
- Line 3 (only if it works now): what it does now and what seems to come next.
Only facts from the log. Do not guess. At most 22 words per line.`;

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['lines'],
  properties: { lines: { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string' } } },
};

const busy = new Set();
const oneLine = (s) => String(s || '').replace(/[`*]/g, '').replace(/\s+/g, ' ').trim();

// What the model reads: the task, the last tool calls in plain words, the last message.
async function digest(src, provider) {
  const { summary, steps } = await parseSession(src, { provider, withSteps: true });
  const acts = steps.flatMap((st) => st.actions).slice(-CALLS);
  const last = steps.at(-1)?.reply || '';
  return [
    `Task: ${summary.firstPrompt || '(none)'}`,
    `Tool calls so far: ${summary.toolCalls}. Files written: ${summary.filesWritten.length}.`,
    `Last ${acts.length} tool calls, oldest first:`,
    ...acts.map((a) => `- ${a.text || a.label}${a.error ? ' (failed)' : ''}`),
    last ? `Last message of the agent: ${last.slice(0, 600)}` : 'The agent has not written a message since its last tool call.',
  ].join('\n');
}

// Build the answer for one session now, or return the one kept for the same log.
export async function whatDoing({ id }) {
  if (!config.summaryModel) throw new Error('Summaries are off: "summaryModel" in config.local.json is empty.');
  const s = findSessionById(allSessions(), id);
  const src = s && sessionSource(s.id);
  if (!src) throw new Error('This session has no log yet.');
  const doc = `session:${s.id}`;
  const size = fs.statSync(src).size;
  const hash = crypto.createHash('sha1').update(`${PROMPT_VERSION}\n${config.summaryModel}\n${size}`).digest('hex');
  const row = getSummary(doc);
  if (row?.hash === hash && row.body) return { lines: JSON.parse(row.body).lines, builtAt: row.built_at };
  if (busy.has(doc)) throw new Error('The summary is being built. Wait a moment.');
  busy.add(doc);
  try {
    const out = await askJson(await digest(src, s.provider), { model: config.summaryModel, schema: SCHEMA, system: SYSTEM });
    const lines = (out.lines || []).map(oneLine).filter(Boolean).slice(0, 3);
    if (!lines.length) throw new Error('Claude returned no lines.');
    saveSummary(doc, { hash, model: config.summaryModel, body: { lines } });
    return { lines, builtAt: new Date().toISOString() };
  } finally { busy.delete(doc); }
}
