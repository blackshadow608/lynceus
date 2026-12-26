// Pure MCP output. Importing it must not open the session database.
export function usageText(u) {
  const values = Object.entries(u.providers).map(([id, p]) => {
    const prefix = id === 'claude' ? '' : p.label + ': ';
    const status = p.state === 'ready' ? '' : ' (' + p.state + ')';
    return prefix + (p.meters.map(meterText).join(' · ') || 'no data') + status;
  });
  return 'Usage: ' + values.join(' · ') + (u.full.length ? ' — FULL: ' + u.full.join(', ') : '');
}

const meterText = (m) => (m.none ? `${m.label}: no data` : `${m.label} ${m.pct}%${m.stale || m.aged ? ' (old)' : ''}${m.resetsAt && !m.stale ? `, resets ${new Date(m.resetsAt).toISOString().slice(0, 16).replace('T', ' ') + 'Z'}` : ''}`);
