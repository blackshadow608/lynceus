// Usage adapters report observations. They never grant permission to execute a turn.
const HALF_HOUR = 30 * 60_000;

const validReset = value => value == null || (Number.isFinite(value) && Math.abs(value) <= 8.64e15);

export function meter(key, label, candidates, now, short = label) {
  const reading = candidates.filter(c => c && Number.isFinite(c.pct) && c.pct >= 0 && c.pct <= 100 &&
    Number.isFinite(c.at) && c.at <= now + 60_000 && validReset(c.resetsAt))
    .sort((a, b) => b.at - a.at)[0];
  const base = { key, label, short, remainingPct: null, estimatedTokensRemaining: null };
  if (!reading) return { ...base, none: true };
  const { pct, at, source, resetsAt } = reading;
  const stale = resetsAt != null && resetsAt <= now;
  const ageMs = Math.max(0, now - at);
  return { ...base, pct, at, source, resetsAt, stale, ageMs, aged: ageMs > HALF_HOUR,
    remainingPct: stale ? null : Math.round((100 - pct) * 10) / 10 };
}

export function createUsageRegistry(adapters) {
  const ids = new Set();
  const failed = new Set();
  for (const { id, label, snapshot, refresh } of adapters) {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || ids.has(id) || !label ||
        typeof snapshot !== 'function' || typeof refresh !== 'function') throw new Error('Invalid usage adapter: ' + id);
    ids.add(id);
  }
  return {
    async refresh(options) {
      await Promise.all(adapters.map(async adapter => {
        try {
          await adapter.refresh(options);
          failed.delete(adapter.id);
        } catch { failed.add(adapter.id); }
      }));
    },
    view(context) {
      return Object.fromEntries(adapters.map(({ id, label, snapshot }) => {
        let data;
        try {
          data = snapshot(context);
          if (!Array.isArray(data?.meters) || !Array.isArray(data?.sources) ||
              data.meters.some(m => !m?.key || !m.label || !validReset(m.resetsAt)) || data.sources.some(s => !s?.name))
            throw new Error('Invalid usage snapshot');
        }
        catch { data = { meters: [], sources: [{ name: label, note: '', error: 'Unavailable' }] }; }
        const { meters, sources, refreshing = false } = data;
        const full = meters.filter(m => !m.none && !m.stale && m.pct === 100).map(m => m.label);
        const error = sources.find(s => s.error)?.error;
        const state = failed.has(id) ? 'unavailable' : data.state || (error ? 'unavailable' : meters.some(m => !m.none) ? 'ready' : refreshing ? 'loading' : 'unknown');
        return [id, { label, meters, sources, state, full, refreshing,
          stats: context.indexed.stats?.[id] ?? null, estimateNote: context.estimateNote }];
      }));
    },
  };
}

export function retryDelay(interval, failures) {
  return Math.min(interval * 2 ** Math.max(0, failures - 1), 30 * 60_000);
}
