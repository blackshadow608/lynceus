export function assertIdleRuns(runs, owners, history, agentByPrefix) {
  for (const run of runs) {
    if (run.provider !== 'codex') {
      if (Date.now() - Date.parse(run.started_at) < 120_000 && !agentByPrefix(run.session_id))
        throw new Error('Waiting for a recent Claude launch to appear');
      continue;
    }
    const live = owners.get(run.session_id);
    if (live?.agent === 'stopped') continue;
    const last = history.get(run.session_id);
    if ((live && live.agent !== 'unknown') || !run.turn_id || last?.id !== run.turn_id ||
        !['completed', 'failed', 'interrupted'].includes(last.status)) throw new Error('Codex is busy or its state is unknown');
  }
}
