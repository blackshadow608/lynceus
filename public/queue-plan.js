// Display the server's admission decision. No provider or dependency rules live here.
export function queuePlan({ items, order = [] }) {
  const byId = new Map(items.map(item => [item.id, item]));
  const scheduled = new Set(order);
  const ready = items.filter(item => item.ready);
  const manual = items.filter(item => !item.ready && item.manualStart);
  const inRun = order.map(id => byId.get(id)).filter(Boolean);
  const notReady = items.filter(item => !item.ready && !item.manualStart && !scheduled.has(item.id));
  const num = id => (byId.get(id)?.label || '').split(' ')[0];
  return { ready, manual, inRun, notReady, num };
}

// Older queue snapshots predate the provider field. A live session ID is
// authoritative even if the note was edited after launch.
export function runLabel(run, sessionId) {
  const provider = sessionId?.includes(':') ? sessionId.split(':')[0] : sessionId ? 'claude' : run?.provider || 'claude';
  const name = provider === 'claude' ? 'Claude' : provider === 'codex' ? 'Codex' : provider;
  const settings = run?.source === 'picking' ? ['picking model…'] : [run?.model, run?.effort].filter(Boolean);
  return [name, ...settings].join(' · ');
}
