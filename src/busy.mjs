// Is an agent on this task? A text edit or a move is refused then: the agent reads the words of the line and the note,
// and a changed line or note would lose its mark, its session and its place in the queue.
// `move`: the check is for a move: "in progress" alone does not refuse.
// `mark`: the run map entry of the task (`markOf`), `places`: the `places` of every running queue (`planOf`).
const PLACES = ['now', 'next', 'line'];

export function busyWhy({ state, mark, places = [], id, move = false }) {
  const what = move ? 'move it' : 'change its text';
  if (state === 'doing' && !move) return 'The task is in progress: change its text after it stops.';
  if (mark && (mark.agent === 'working' || mark.agent === 'waiting')) return `An agent session works on this task (${mark.agent === 'working' ? 'working' : 'waiting for you'}): ${what} after it stops.`;
  if (places.some((p) => PLACES.includes(p?.[id]?.code))) return `The task has a place in a running queue: ${what} after the queue passes it or stops.`;
  return null;
}
