import builtin from '../workflow.json' with { type: 'json' };

// Older feature snapshots carry only built-in ids. A resolved fact always wins.
const legacyFacts = new Map(builtin.stages.map((s) => [s.id, s.done]));
export const stageFact = (s) => s.done ?? legacyFacts.get(s.id);

// Configured workflows count both kinds of work. Built-in stages retain
// ticket-first selection, even when every ticket was cancelled.
export function activeWork(f, source = f.workflowSource) {
  const configured = source === 'repo' || source === 'default';
  const tickets = f.tickets.filter(t => t.state !== 'cancelled');
  if (!configured && f.tickets.length) return { items: tickets, unit: 'tickets' };
  const rows = configured && f.kind === 'project' ? f.tasks.concat(f.noteTasks ?? []) : f.tasks;
  const tasks = rows.filter(t => t.state !== 'cancelled');
  if (!tickets.length) return { items: tasks, unit: 'tasks' };
  return { items: tickets.concat(tasks), unit: tasks.length ? 'items' : 'tickets' };
}

// Explain progress inside the stage that needs a clean review.
export function workState(f, agents) {
  if (f.reviewBlock && f.reviewState === 'stale') return 'Review outdated';
  if (f.manualPr) return 'PR link needed';
  if (f.prBlock) return 'Check PR head';
  if (f.externalPr) return 'PR approval pending';
  if (!f.stages.some((s) => s.state === 'current' && stageFact(s) === 'reviewed')) return f.current;
  if (agents.working) return 'Agent working';
  if (agents.waiting) return 'Needs input';
  const { items } = activeWork(f);
  if (!items.length) return 'Planned';
  const has = (state) => items.some((t) => t.state === state);
  if (has('doing')) return 'In progress';
  if (has('needs-me')) return 'Needs input';
  if (has('review')) return 'In review';
  if (items.every((t) => t.state === 'done')) {
    const round = f.rounds.find((r) => r.kind === 'code');
    if (!round) return 'Ready for review';
    if (f.rounds.some(r => r.kind === 'code' && r.comments.some(c => c.state !== 'done'))) return 'Changes requested';
    if (round.status === 'open') return 'Ready for review';
    if (f.unverified) return 'Release unverified';
    if (f.reviewBlock) return 'Review unverified';
    return f.kv.some((k) => /^pr$/i.test(k.key) && k.value) ? 'PR review' : 'Review complete';
  }
  if (has('blocked') && !has('ready') && !has('todo')) return 'Blocked';
  if (has('done')) return 'Partly done';
  return has('ready') ? 'Ready to start' : 'Planned';
}
