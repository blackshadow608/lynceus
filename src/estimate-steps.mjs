import { createHash } from 'node:crypto';
import { readDoc, taskRunInput } from './vault.mjs';
import { estimateRuns, savedEstimate, saveChoice } from './codex-estimates.mjs';
import { TASK } from './markers.mjs';
import { startRun } from '../public/provider.js';

export const revisionOf = (item) => createHash('sha256').update(item.text).digest('hex');

// Stage objectives are independent of whether the start form has a prompt yet.
const OBJECTIVES = {
  plan: 'Plan the feature, resolve open questions, make design decisions and prepare the implementation tickets.',
  ticket_review: 'Review the tickets against the feature scope, repository rules and acceptance criteria before implementation.',
  review: 'Review the implemented changes against the feature goals and tickets, run checks and record findings.',
  open_pr: 'Prepare and open the pull request using the repository rules and record its URL in the home note.',
  deliver: 'Deliver the reviewed feature following the repository deployment, validation and merge rules.',
  monitor: 'Verify the delivered feature in production against the success criteria and record the evidence.',
  cleanup: 'Finish the delivered feature by closing completed tickets and running the repository cleanup steps.',
};

const completed = (item) => ['done', 'cancelled', 'closed'].includes(item.state);
const taskLabel = (t) => t.label || t.text || t.line || '';
function taskText(t) {
  const sub = t.sub || [];
  const text = taskRunInput({ ...t, label: taskLabel(t), sub }).text;
  return t.doneWhen && !sub.some((s) => s.key === 'done when') ? `${text}\ndone when: ${t.doneWhen}` : text;
}

const withoutDoneDate = (text) => text.replace(/\s+✅\uFE0F?\s*\d{4}-\d{2}-\d{2}(?=\s*$)/u, '').trimEnd();

function ticketScopeText(t, sections) {
  const requirements = sections.filter((s) => /^(acceptance|done when|requirements|scope|goal|description)\b/i.test(s));
  return [`Ticket: ${t.num || ''} ${t.title || t.rel}`, ...requirements].join('\n');
}

function ticketScope(text) {
  return text.split('\n').map((line) => {
    const box = line.match(TASK);
    return box && /^[ xX/]$/.test(box[2]) ? `${box[1]}] ${withoutDoneDate(box[4])}` : line;
  }).join('\n');
}

// Review covers the entire feature, including completed work. Status, dates, session
// activity and ticket-review rounds are not evidence of a change to the implemented code.
function reviewEvidence(f, tickets, tasks, documents) {
  const results = tickets.flatMap((t) => {
    const sections = documents.get(t).filter((s) => /^result\b/i.test(s));
    return sections.length ? [`Ticket ${t.num || t.title || t.rel}: ${sections.join('\n')}`] : [];
  });
  for (const t of tasks) {
    for (const s of t.sub || []) if (s.key === 'result') results.push(`Task ${taskLabel(t)}: ${s.value}`);
  }
  const rounds = (f.review?.rounds || f.rounds || []).filter((r) => r.kind !== 'tickets').map((r) => ({
    round: r.n, repo: r.repo || f.repo,
    findings: [...(r.comments || []), ...(r.dropped || [])].map((c) => ({
      finding: withoutDoneDate(c.text || c.line?.match(TASK)?.[4] || c.label || ''),
      resolution: c.state === 'done' ? 'fixed' : c.state === 'cancelled' ? 'dropped' : 'open',
      result: c.result ?? c.sub?.find((s) => s.key === 'result')?.value ?? null,
      dropReason: c.state === 'cancelled' ? c.blockedWhy || null : null,
    })),
  }));
  return [
    results.length && `Implementation results:\n${results.join('\n')}`,
    rounds.length && `Code review findings and fix evidence:\n${JSON.stringify(rounds)}`,
  ].filter(Boolean).join('\n\n');
}

// Entries describe both the item sent to the estimator and its matching start form.
// The same text is used on reads and writes, regardless of folder, queue readiness or offer status.
function entriesOf(f) {
  if (f.closed) return [];
  const tickets = f.tickets || [];
  const tasks = f.tasks || [];
  const documents = new Map(tickets.map((t) => [t, (t.rel && readDoc(t.rel) || '').split(/^## +/m)]));
  const featureText = [
    `Feature: ${f.title || f.key || 'Untitled feature'}`,
    f.repo && `Repository: ${f.repo}`,
    f.intro,
    ...(f.kv || []).filter((v) => /^(problem|goal|approach|scope|objective)$/i.test(v.key)).map((v) => `${v.key}: ${v.value}`),
  ].filter(Boolean).join('\n');
  const entries = [];
  for (const t of tickets) {
    if (completed(t) || t.state === 'review') continue;
    const text = [featureText, `Ticket: ${t.num || ''} ${t.title || t.rel}`, t.rel && readDoc(t.rel)].filter(Boolean).join('\n\n');
    entries.push({ step: 'start_item', ticket: t.rel, note: t.note, item: { id: `ticket:${t.rel}`, text } });
  }
  // Two tasks can have the same label in one file. Count occurrences including completed
  // tasks so that completing one of them does not change the other's ID.
  const occurrences = new Map();
  tasks.forEach((t, task) => {
    const identity = JSON.stringify([t.file, taskLabel(t)]);
    const occurrence = occurrences.get(identity) || 0;
    occurrences.set(identity, occurrence + 1);
    if (completed(t)) return;
    const note = Object.fromEntries((t.sub || []).map((s) => [s.key, s.value]));
    if (note.provider) note.provider = note.provider.trim().toLowerCase();
    entries.push({
      step: 'start_item', task, note,
      item: { id: `task:${JSON.stringify([t.file, taskLabel(t), occurrence])}`, text: `${featureText}\n\n${taskText(t)}` },
    });
  });
  const reviewTickets = tickets.filter((t) => t.state !== 'cancelled');
  const reviewTasks = tasks.filter((t) => t.state !== 'cancelled');
  const rawRequirements = reviewTickets.map((t) => ticketScopeText(t, documents.get(t)));
  const ticketRequirements = rawRequirements.map(ticketScope);
  const openTasks = tasks.filter((t) => !completed(t)).map(taskText);
  const scope = [
    ...ticketRequirements,
    ...openTasks,
  ].join('\n');
  for (const [step, objective] of Object.entries(OBJECTIVES)) {
    if (f.kind && f.kind !== 'feature' && ['ticket_review', 'cleanup'].includes(step)) continue;
    const stageScope = step === 'review' ? [...ticketRequirements, ...reviewTasks.map(taskText)].join('\n') : scope;
    const text = [featureText, `Objective: ${objective}`, stageScope].filter(Boolean).join('\n\n');
    const item = { id: `stage:${step}`, text };
    if (step === 'review') {
      const evidence = reviewEvidence(f, reviewTickets, reviewTasks, documents);
      item.choiceText = text;
      // v0.3.2 excluded completed tasks and normalized checkboxes differently.
      // Reconstruct its exact input to recognize saved choices from that release.
      const legacyScope = [...rawRequirements.map((s) => s.replace(/\[[ xX]\]/g, '[]')), ...openTasks].join('\n');
      item.legacyChoiceText = [featureText, `Objective: ${objective}`, legacyScope].filter(Boolean).join('\n\n');
      if (evidence) item.text += `\n\n${evidence}`;
    }
    entries.push({ step, item });
  }
  return entries;
}

export function estimateItems(f) {
  return entriesOf(f).map(({ item, note }) => note?.provider === 'codex'
    ? { ...item, pin: { model: note.model, effort: note.effort } } : item);
}

// Reads only the saved choices; a model call is made exclusively by estimateFeature.
export function attachEstimates(f, steps) {
  for (const { step, task, ticket, note, item } of entriesOf(f)) {
    const st = steps.find((s) => s.step === step && (step !== 'start_item' ||
      (task != null ? s.task === task : s.task == null && s.id === ticket)));
    if (!st) continue;
    const estimate = f.key ? savedEstimate(f.key, item) : null;
    st.estimateId = item.id;
    st.estimateRevision = revisionOf(item);
    st.estimate = estimate;
    if (!estimate || (!estimate.manual && (note?.provider ? note.provider !== 'codex' : note?.model || note?.effort))) continue;
    const preset = estimate.manual ? {} : note;
    st.run = {
      provider: 'codex', model: preset?.model || estimate.model, effort: preset?.effort || estimate.effort,
      source: 'estimate', how: estimate.why,
    };
    Object.assign(st, startRun(st.kind, st.run, f.runDefault));
  }
  return steps;
}

export async function estimateFeature(f, body) {
  const items = estimateItems(f);
  const hasChoice = Object.hasOwn(body, 'choice');
  if (body.id === undefined && !hasChoice) return { estimates: await estimateRuns(f.key, items) };
  if (typeof body.id !== 'string' || !body.id) throw new Error('An estimate item ID is required.');
  const item = items.find((i) => i.id === body.id);
  if (!item) throw new Error('Unknown estimate item ID for this feature.');
  if (body.revision !== undefined && body.revision !== revisionOf(item)) throw new Error('Work changed. Reload before editing this choice.');
  if (!hasChoice) return { estimates: await estimateRuns(f.key, [item]) };
  await saveChoice(f.key, item, body.choice);
  const estimate = savedEstimate(f.key, item);
  return { estimates: estimate ? [estimate] : [] };
}
