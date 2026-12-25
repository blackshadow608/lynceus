// Keep the pipeline id and its transition rules stable. The visible label explains
// what is happening within Build and review, including when no agent is running.
export function workState(f, agents) {
  if (!f.stages.some((s) => s.id === 'build' && s.state === 'current')) return f.current;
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
