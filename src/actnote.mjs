import { act } from './write.mjs';
import { taskFacts, withReview } from './model.mjs';
import { plansOf } from './queue.mjs';
import { busyWhy } from './busy.mjs';
import { ingestForWrite } from './store.mjs';

// One edit of a note with every check of `POST /api/act`: the page route and the MCP tools both call this, never `act` alone.
// A text edit and a move also wait for the agent: the session and the queue are known here, not in the note write.
export function actOnNote(body, { fromMcp = false } = {}) {
  // Only Close and setting a workflow header need fresh session evidence.
  // The page and MCP Close await this before entering the atomic note edit.
  if (body?.action === 'close' || (body?.action === 'key' && ['Stage', 'Closed'].includes(body.key) && String(body.value ?? '').trim())) {
    return withReview(body.file || body.key, async () => { await ingestForWrite(); return act(body); });
  }
  if (body?.action === 'text' || body?.action === 'moveTask') {
    const facts = taskFacts(body.file, body.line);
    const why = facts && busyWhy({ ...facts, places: plansOf().map((p) => p.places), move: body.action === 'moveTask' });
    if (why) throw new Error(why);
  }
  return act(body, { fromMcp });
}
