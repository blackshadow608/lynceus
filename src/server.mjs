import { assertIdleRuns } from './drain.mjs';
import { codexModels } from './codex-runtime.mjs';
import fs from 'node:fs';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { config, ROOT, localSettingsFile } from './config.mjs';
import { setBootCommit } from './stable-monitor.mjs';
import { codexLives } from './codex-runtime.mjs';
import { claudeIdle, agentByPrefix } from './live.mjs';
import { listPlugins, runningNow } from './plugins.mjs';
import { ingest, ingestForWrite, archive, allRuns, allSessions } from './store.mjs';
import { withReview, board, feature, agents, steps, session, sessions, openPath, startSession, taskGroups, writeMovedStages, skillsFor, tasksPage, taskStart } from './model.mjs';
import { readDoc } from './vault.mjs';
import { Conflict } from './write.mjs';
import { actOnNote } from './actnote.mjs';
import { queueView, queueOp, queueBusy, runInfo, plansOf, planFor, folderUsers } from './queue.mjs';
import { subscribe, takeStale, notify, onNotesChanged } from './events.mjs';
import { onFacts } from './stagegit.mjs';
import { planPrompt } from './brief.mjs';
import { openInHerdr } from './herdr.mjs';
import { screenFor, replyFor, stopFor, providerChoices } from './executors.mjs';
import { launchFolder, preflightFor } from './preflight.mjs';
import { rebuild, whenBuilt } from './summary.mjs';
import { whatDoing } from './doing.mjs';
import { healthJob } from './health-job.mjs';
import { usageView, usageOp, startUsagePolling } from './usage.mjs';
import { worktreeOp, newFeatureOp, gitRepos, treeFolders } from './worktree.mjs';
import { warmProfiles, onProfile } from './profile.mjs';
import { checkWithAi } from './wording.mjs';
import { pendingCalls } from './claude.mjs';
import { pluginsView, pluginView, pluginFile, runPlugin, markSeen, startSchedule } from './plugins.mjs';
import { managerView, previewCandidate, install, enable, disable, remove } from './plugin-manager.mjs';
import { rulesView, setupPreview } from './rules.mjs';
import { readPrComments } from './prcomments.mjs';
import { serveMcp } from './mcp.mjs';
import { featureSteps } from './steps.mjs';
import { estimateFeature } from './estimate-steps.mjs';

const PUBLIC = path.join(ROOT, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

// Capture at boot: changing the checkout cannot make an old process look upgraded.
let commit = null;
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', timeout: 2000 }).trim(); } catch { /* source archive */ }
setBootCommit(commit);
const routes = {
  '/api/runtime': () => ({ pid: process.pid, commit, root: ROOT, vault: config.vault, data: config.dataDir }),
  '/api/board': () => board(),
  '/api/settings': () => ({ branchPrefix: config.branchPrefix, ticketKey: config.ticketKey, ticketKeyExample: config.ticketKeyExample }),
  // `steps`: what the feature offers now (`src/steps.mjs`); the page draws its step buttons and start form from it.
  '/api/feature': (q) => { const f = feature(q.get('key')); return f && { ...f, plan: planFor(f.key || q.get('key')), steps: featureSteps(f) }; },
  '/api/sessions': () => sessions(),
  '/api/steps': () => steps(),
  '/api/agents': (q) => agents(q.get('key'), q.get('state')),
  '/api/queue': (q) => queueView(q.get('scope')),
  '/api/usage': () => usageView(),
  '/api/tasks': () => ({ ...taskGroups(), runs: runInfo(), plans: plansOf() }),
  '/api/board-tasks': () => tasksPage(),
  '/api/rules': () => rulesView(),
  '/api/plugins': () => pluginsView(),
  '/api/plugin': (q) => pluginView(q.get('name')),
  // Manage local plugins on the board (docs/plugins.md "Manage plugins on the board"): staged candidates, installed
  // plugins (enabled or disabled) and the active plugins the manager did not install. Read-only; starts no command.
  '/api/plugin-manager': () => managerView(),
  '/api/plugin-manager-preview': (q) => previewCandidate(q.get('name')),
  '/api/ai-queue': () => ({ pending: pendingCalls() }),
  '/api/codex-models': () => codexModels(),
  '/api/skills': (q) => skillsFor(q.get('dir')),
  '/api/session': (q) => session(q.get('id')),
  '/api/brief': (q) => planPrompt(q.get('key')),
  '/api/screen': (q) => screenFor({ id: q.get('id') }),
  '/api/doc': (q) => {
    const text = readDoc(q.get('path') || '');
    return text === null ? null : { path: q.get('path'), text, vault: config.vaultName };
  },
};

// Requests that change something: edit a note, open a file, start a session.
const posts = {
  '/api/act': async (body) => ({ ok: true, ...await actOnNote(body) }),
  '/api/open': openPath,
  '/api/setup-preview': setupPreview,
  '/api/start': startSession,
  '/api/queue': queueOp,
  '/api/herdr': openInHerdr,
  '/api/reply': replyFor,
  '/api/stop': stopFor,
  '/api/summary': rebuild,
  '/api/doing': whatDoing,
  '/api/health': () => healthJob(),
  '/api/usage': usageOp,
  '/api/worktree': (body) => worktreeOp(body, { users: folderUsers }),
  '/api/newfeature': newFeatureOp,
  // Readiness before a session starts (changes nothing but runs commands, like /api/health): only a provider this
  // install offers, and only a folder `launch()` would accept (no `key` here, so only the folder-root checks it runs).
  '/api/preflight': (body) => {
    const provider = String(body?.provider || '');
    if (!providerChoices().some((p) => p.id === provider)) throw new Error(`Unknown agent "${provider}".`);
    return preflightFor({ provider, ...launchFolder(body?.dir) });
  },
  // "Check with AI": one `claude -p` call, so a POST (it costs money); it writes nothing.
  '/api/check': checkWithAi,
  // Codex estimation is explicit: the evaluator runs only on this POST.
  '/api/estimate': async (body) => {
    if (typeof body?.key !== 'string' || !body.key.trim()) throw new Error('A feature key is required.');
    const f = feature(body.key, { visit: false });
    if (!f) throw new Error('Unknown feature key.');
    const result = await estimateFeature(f, body);
    notify();
    return result;
  },
  // "Start ›" of a Tasks page row: the model pick is one `claude -p` call, so a POST from the tool's own page, like
  // /api/check (as a GET any open web page could make the tool pay for it). Read the logs first, as the GET routes do.
  '/api/task-start': async (body) => {
    await ingest({ maxAgeMs: takeStale() ? 0 : 5000 });
    return taskStart(body?.file, body?.line);
  },
  // "Read PR comments ›": `gh api graphql` reads the open review comments of the feature's PRs; new ones become the next round.
  '/api/pr-comments': (body) => readPrComments(body),
  // "Run again" of a plugin: starts its command in the background and returns at once; a good run puts the new note in place.
  '/api/plugin-run': (body) => { const { started, startedAt } = runPlugin(body?.name); return { started, startedAt }; },
  // The page of a plugin was opened: its change counts as seen (`seenAt` in the state file). Writes no note.
  '/api/plugin-seen': (body) => markSeen(body?.name),
  // The plugin manager's own buttons (docs/plugins.md "Manage plugins on the board"): install copies a staged candidate
  // into the managed store, disabled; enable and disable move its files into and out of the active plugins folder;
  // remove forgets it. Each needs `{ name, confirm: true }`; install also `signature` (from the preview), enable also
  // `trustAck: true`. `src/plugin-manager.mjs` keeps every refusal (stale source, unsafe path, running, unmanaged).
  '/api/plugin-install': (body) => install(body?.name, body),
  '/api/plugin-enable': (body) => enable(body?.name, body),
  '/api/plugin-disable': (body) => disable(body?.name, body),
  '/api/plugin-remove': (body) => remove(body?.name, body),
};
const HOSTS = [`localhost:${config.port}`, `127.0.0.1:${config.port}`];

// A summary that is built tells the open pages to reload.
whenBuilt(notify);

async function readJson(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 200_000) throw new Error('Request too large.');
  }
  return JSON.parse(text || '{}');
}

// The updater claims a brief, exclusive window. Count handlers, not sockets:
// a disconnected client may still have a launch in progress.
let drain = null;
let handling = 0;
async function drainForUpdate({ op, token } = {}) {
  if (typeof token !== 'string' || !/^[a-zA-Z0-9-]{24,128}$/.test(token)) throw new Error('Invalid drain token');
  if (op === 'cancel') {
    if (drain?.token !== token || drain.checking) throw new Error('No matching drain');
    clearTimeout(drain.timer);
    drain = null;
    return { drained: false };
  }
  if (op !== 'begin' || drain || handling) throw new Error('Another request is still in progress');
  drain = { token, checking:true };
  try {
    await ingest({ maxAgeMs: 0 });
    if (!await claudeIdle()) throw new Error('Claude is busy or its state is unknown');
    const history = new Map(allSessions().map(s => [s.id, s.codexTurn]));
    const owners = new Map(codexLives().map(s => [s.id, s]));
    assertIdleRuns(Object.values(allRuns()), owners, history, agentByPrefix);
    if (queueBusy() || runInfo().length || pendingCalls() || listPlugins().some(p => runningNow(p.name)) ||
        [...owners.values()].some(s => s.agent === 'working' || s.agent === 'waiting'))
      throw new Error('Work is still active');
    drain.checking = false;
    drain.timer = setTimeout(() => { drain = null; }, 120_000).unref();
    return { drained:true };
  } catch (error) {
    drain = null;
    throw error;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, body) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  // Only this machine's own page may talk to the tool: no other site, no rebound host name.
  if (!HOSTS.includes(req.headers.host)) return json(403, { error: 'forbidden' });
  // The MCP endpoint has its own request check (no Origin header), see src/mcp.mjs.
  if (req.method === 'POST' && url.pathname === '/api/drain') {
    if (!HOSTS.some(h => req.headers.origin === 'http://' + h) || !req.headers['content-type']?.startsWith('application/json'))
      return json(403, {error:'forbidden'});
    try { return json(200, await drainForUpdate(await readJson(req))); }
    catch (error) { return json(409, {error:error.message}); }
  }
  if (drain) return json(503, { error: 'Stable update in progress. Retry after restart.' });
  handling++;
  try {
    await handle(req, res, url, json);
  } finally { handling--; }
});
async function handle(req, res, url, json) {
  if (url.pathname === '/mcp') return serveMcp(req, res);
  if (req.method === 'POST') {
    const fn = posts[url.pathname];
    const own = HOSTS.some((h) => req.headers.origin === `http://${h}`) && (req.headers['content-type'] || '').startsWith('application/json');
    if (!own) return json(403, { error: 'forbidden' });
    if (!fn) return json(404, { error: 'not found' });
    try {
      const body = await readJson(req);
      const run = () => fn(body);
      return json(200, await (url.pathname === '/api/act' && body?.action === 'round'
        ? withReview(body.folder, run) : run()));
    } catch (e) {
      return json(e instanceof Conflict ? 409 : 400, { error: e.message });
    }
  }
  if (url.pathname === '/api/events') return subscribe(req, res);
  // The page module and the css of a plugin: only .js and .css of its own folder (`pluginFile`). Every refusal is "not found".
  if (url.pathname.startsWith('/plugin-files/')) {
    let hit = null;
    try {
      const [name, ...rest] = url.pathname.slice('/plugin-files/'.length).split('/').map(decodeURIComponent);
      hit = pluginFile(name, rest.join('/'));
    } catch { /* a bad %-escape is a refusal */ }
    if (!hit) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'content-type': hit.type, 'cache-control': 'no-store' });
    fs.createReadStream(hit.file).on('error', () => res.destroy()).pipe(res);
    return;
  }
  try {
    const route = routes[url.pathname];
    if (route) {
      // After a file change the logs are read again at once; otherwise at most every 5 s.
      await ingest({ maxAgeMs: takeStale() ? 0 : 5000 });
      const run = () => route(url.searchParams);
      const body = await (['/api/feature', '/api/brief', '/api/board'].includes(url.pathname)
        ? withReview(url.pathname === '/api/board' ? null : url.searchParams.get('key'), run) : run());
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body || { error: 'not found' }));
      return;
    }
    const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message }));
  }
}

// Session folders can determine review policy even on the first automatic scan.
const t0 = Date.now();
const { parsed } = await ingest();
console.log(`indexed ${parsed} changed session logs in ${Date.now() - t0} ms`);

// Profile and PR reads can finish together. Re-scan current notes and evidence
// once, including pins that the cold scan could not safely advance.
let stageRetry;
async function moveAfterIngest() {
  await ingestForWrite();
  writeMovedStages();
}
function refreshStages() {
  // A checkout observation can outlast the event that initiated the scan.
  // Refresh late session evidence immediately before the synchronous write.
  withReview(null, moveAfterIngest, true).catch(e => console.error(`automatic stages: ${e.message}`));
}
function evidenceChanged() {
  notify();
  clearTimeout(stageRetry);
  stageRetry = setTimeout(refreshStages, 100);
}
onFacts(evidenceChanged);
onProfile(evidenceChanged);
// Editors can replace the file by rename, or create it after startup.
fs.watchFile(localSettingsFile(), { interval: 500, persistent: false }, evidenceChanged);
onNotesChanged(refreshStages);
await withReview(null, moveAfterIngest, true);

// Local only: the transcripts hold private work.
// The background work starts only once the port is ours: a second start whose port is taken dies (EADDRINUSE) and must not
// start a plugin run first (it would end as "lost").
server.listen(config.port, '127.0.0.1', () => {
  console.log(`Lynceus → http://localhost:${config.port}`);
  startUsagePolling();
  // Plugins run on their schedule inside the server: a look now (a catch-up) and on every poll tick (`docs/plugins.md`).
  startSchedule(() => !!drain);
  // Read each repo's profile once in the background, so the first page runs no loader.
  // The worktree folders of the features too: a start form or a queue item in one must not find "reading" after a restart.
  warmProfiles([...gitRepos().map((r) => path.join(config.projectsDir, r)), ...treeFolders()]).catch((e) => console.error(`profiles: ${e.message}`));
  const runArchive = () => archive().then((r) => r.archived && console.log(`archived ${r.archived} session logs`));
  runArchive();
  setInterval(runArchive, 3_600_000);
});
