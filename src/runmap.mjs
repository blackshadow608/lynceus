import { taskState } from './vault.mjs';
import { config } from './config.mjs';

// One map over all runs (sessions started from the tool), by note and task words: the agent mark
// of every row of the Tasks page, also for tasks outside features.

const RESEARCH = 'Research: ';
const ROUND = /^Review round \d+:/;

// The vault note a run works on: the first note its prompt names. Every queue prompt names one
// ("Do this task from the note <path>", "Ticket file: <path>", "Round file: <path>", "Note: <path>").
export function noteOf(prompt, vault = config.vault) {
  const text = String(prompt || '');
  const i = text.indexOf(vault + '/');
  if (i < 0) return null;
  return text.slice(i + vault.length + 1).match(/^(.+?\.md)(?![\w-])/)?.[1] || null;
}

// The words a run's item stands for: a research run is the agent on its item; a round run
// ("Review round N: K comments") is the agent on every comment of its round file.
function wordsOf(item) {
  if (ROUND.test(item)) return { words: '#round', research: false };
  if (item.startsWith(RESEARCH)) return { words: item.slice(RESEARCH.length), research: true };
  return { words: item, research: false };
}

// Sessions are the ones of `load()` in `src/model.mjs` (with `run`, `agent`, `doing`).
// The newest start wins: a build that starts after its research is then the agent.
export function runMap(sessions, vault = config.vault) {
  const map = new Map();
  const list = sessions.filter((s) => s.agent && s.run?.item)
    .sort((a, b) => String(a.run.started_at || '').localeCompare(String(b.run.started_at || '')));
  for (const s of list) {
    const note = noteOf(s.run.prompt, vault);
    if (!note) continue;
    const { words, research } = wordsOf(s.run.item);
    map.set(`${note}\n${words}`, { id: s.id, agent: s.agent, since: s.startTs || null, doing: s.agent === 'working' ? s.doing || null : null, research });
  }
  return map;
}

// The agent mark of one row, or null. A comment also takes the run of its whole round.
export const markOf = (map, row) => map.get(`${row.file}\n${row.label}`) || (row.kind === 'comment' ? map.get(`${row.file}\n#round`) : null) || null;

// The item of a run is done (or dropped) in the note its prompt names. A research run is done
// when its item left the research phase. For runs of tasks outside features too.
export function noteItemDone(run, vault = config.vault) {
  const note = noteOf(run?.prompt, vault);
  if (!note || !run.item || ROUND.test(run.item)) return false;
  const { words, research } = wordsOf(run.item);
  const t = taskState(note, words);
  return t.state === 'done' || t.state === 'cancelled' || (research && !!t.research?.phase && t.research.phase !== 'research');
}
