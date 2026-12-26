import builtin from '../workflow.json' with { type: 'json' };

// Older feature snapshots carry only built-in ids. A resolved fact always wins.
const legacyFacts = new Map(builtin.stages.map((s) => [s.id, s.done]));
export const stageFact = (s) => s.done ?? legacyFacts.get(s.id);

// Explain progress inside the stage that needs a clean review.
export function workState(f, agents) {
  if (!f.stages.some((s) => s.state === 'current' && stageFact(s) === 'reviewed')) return f.current;
  if (agents.working) return 'Agent working';
  if (agents.waiting) return 'Needs input';
  const items = (f.tickets.length ? f.tickets : f.tasks).filter((t) => t.state !== 'cancelled');
  if (!items.length) return 'Planned';
  const has = (state) => items.some((t) => t.state === state);
  if (has('doing')) return 'In progress';
  if (has('needs-me')) return 'Needs input';
  if (has('review')) return 'In review';
  if (items.every((t) => t.state === 'done')) {
    const round = f.rounds.find((r) => r.kind === 'code');
    if (!round) return 'Ready for review';
    if (round.comments.some((c) => c.state !== 'done')) return 'Changes requested';
    if (f.unverified) return 'Release unverified';
    return f.kv.some((k) => /^pr$/i.test(k.key) && k.value) ? 'PR review' : 'Review complete';
  }
  if (has('blocked') && !has('ready') && !has('todo')) return 'Blocked';
  if (has('done')) return 'Partly done';
  return has('ready') ? 'Ready to start' : 'Planned';
}
