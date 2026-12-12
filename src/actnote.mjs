import { act } from './write.mjs';
import { taskFacts } from './model.mjs';
import { plansOf } from './queue.mjs';
import { busyWhy } from './busy.mjs';

// One edit of a note with every check of `POST /api/act`: the page route and the MCP tools both call this, never `act` alone.
// A text edit and a move also wait for the agent: the session and the queue are known here, not in the note write.
export function actOnNote(body) {
  if (body?.action === 'text' || body?.action === 'moveTask') {
    const facts = taskFacts(body.file, body.line);
    const why = facts && busyWhy({ ...facts, places: plansOf().map((p) => p.places), move: body.action === 'moveTask' });
    if (why) throw new Error(why);
  }
  return act(body);
}
