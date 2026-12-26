import { codexLive } from './codex-runtime.mjs';
import { allSessions, getRun, ingest } from './store.mjs';

// A note can be marked done before a turn ends. Only the exact queued turn can
// release the next writer. A restart loses the RPC channel, never the run ID.
export async function queuedCodexTurn({ sessionId, turnId }) {
  if (!turnId || getRun(sessionId)?.turn_id !== turnId) return 'unknown';
  const live = codexLive(sessionId);
  if (live.turnId && live.turnId !== turnId) return 'unknown';
  if (live.agent !== 'unknown') return live.outcome || live.agent;
  await ingest();
  const turn = allSessions().find(session => session.id === sessionId)?.codexTurn;
  return turn?.id === turnId ? turn.status : 'unknown';
}
