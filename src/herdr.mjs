import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { allSessions, allRuns } from './store.mjs';

// Open a session in Herdr, the terminal workspace manager.
//   - the session already sits in a Herdr pane  → focus that pane
//   - it is a live background session           → new tab running `claude attach <short id>`
//   - anything else                             → new tab running `claude --resume <session id>`
// The new tab goes into the workspace that already works in the session's folder, if there is one.

const cli = (bin, args) => new Promise((resolve, reject) => execFile(bin, args, { timeout: 20_000, maxBuffer: 8e6 }, (err, out, errOut) => {
  if (err) return reject(new Error(err.code === 'ENOENT' ? `${bin} is not installed.` : (errOut || err.message).trim().slice(0, 300)));
  try { resolve(JSON.parse(out)); } catch { resolve(null); }
}));
const listOf = (json, key) => { const r = json?.result ?? json; return Array.isArray(r) ? r : r?.[key] || []; };

export async function openInHerdr({ id, dryRun }) {
  if (String(id).startsWith('codex:')) throw new Error('Open this Codex session in Lynceus.');
  const s = allSessions().find((x) => x.id === id) || (String(id).length >= 6 && allSessions().find((x) => x.id.startsWith(id)));
  if (!s) throw new Error('This session is not in the index yet. Try again in a few seconds.');
  const panes = listOf(await cli('herdr', ['agent', 'list']), 'agents');
  const here = panes.find((p) => p.agent_session?.value === s.id);
  if (here) {
    if (!dryRun) await cli('herdr', ['agent', 'focus', here.pane_id]);
    return { how: 'focus', pane: here.pane_id, text: 'It is already open in Herdr. Herdr now shows that pane.' };
  }
  if (!s.cwd || !fs.existsSync(s.cwd)) throw new Error(`The folder of this session is gone: ${s.cwd}`);
  const live = (await cli(config.claudeBin, ['agents', '--json', '--all']).catch(() => [])) || [];
  const background = live.find((x) => x.kind === 'background' && x.sessionId === s.id);
  const command = background ? `claude attach ${background.id}` : `claude --resume ${s.id}`;
  const workspace = panes.find((p) => p.cwd === s.cwd)?.workspace_id;
  // A session started from the tool is named after its task, as in the UI.
  const run = Object.values(allRuns()).find((r) => s.id.startsWith(r.session_id));
  const label = (run?.item || s.title || s.firstPrompt || 'session').replace(/\s+/g, ' ').slice(0, 40);
  const args = ['tab', 'create', ...(workspace ? ['--workspace', workspace] : []), '--cwd', s.cwd, '--label', label, '--focus'];
  if (dryRun) return { how: 'tab', dryRun: true, herdr: args, command };
  const tab = await cli('herdr', args);
  const pane = tab?.result?.root_pane?.pane_id;
  if (!pane) throw new Error('Herdr made a tab but did not say which pane it has.');
  await cli('herdr', ['pane', 'run', pane, command]);
  return { how: 'tab', pane, command, text: background ? 'Opened in a new Herdr tab (attached to the background session).' : 'Opened in a new Herdr tab (the session is resumed there).' };
}
