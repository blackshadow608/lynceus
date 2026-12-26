// From the detached stable clone, using the same environment as its server:
// node scripts/install-verified.mjs owner/repo vX.Y.Z <full-sha> <port> [feature-key] [--cleanup project/slug=branch] [--dry-run]
// The script itself can live outside that clone, e.g. for the first upgrade.
import { cleanupTargets, finishFeature } from './release-cleanup.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyMac, macFile } from '../src/mac-verification.mjs';
import { verifyCI, matchesOrigin } from '../src/release-ci.mjs';

const check = (ok, message) => { if (!ok) throw Error(message); };
const full = /^[0-9a-f]{40}$/;
const stable = /^v\d+\.\d+\.\d+$/;
const previous = 'refs/lynceus/previous';
const system = {
  root: process.cwd(), env: process.env, run: spawnSync, launch: spawn,
  signal: process.kill, fetch: globalThis.fetch, verifyCI, verifyMac, sleep,
};

function argumentsOf(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { cleanup: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' } } });
  const [repo, tag, sha, port, key, ...extra] = positionals;
  check(!extra.length && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo || '') && !/\/\.{1,2}$/.test(repo) &&
    stable.test(tag) && full.test(sha) && /^[1-9]\d{0,4}$/.test(port) && +port <= 65535 &&
    (key === undefined || (key.trim() && !/[\r\n]/.test(key))),
  'Expected owner/repo vX.Y.Z full-sha port [feature-key] [--cleanup project/slug=branch] [--dry-run]');
  const targets = cleanupTargets(values.cleanup || [], repo);
  return { repo, tag, sha, port: +port, key, ...(targets.length && { targets }), dryRun: !!values['dry-run'] };
}

// Keep subprocess output (possibly local paths or credentials) out of the receipt.
function command(io, tool, args, { env = io.env, absent = false } = {}) {
  const r = io.run(tool, args, {
    cwd: io.root, env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (absent && r.status === 1 && !r.error && !r.stderr && !r.stdout) return null;
  check(!r.error && r.status === 0, tool + ' ' + args[0] + ' failed');
  return r.stdout.replace(/\n$/, '');
}

function checkout(io, { repo, tag, sha, dryRun }) {
  const { root } = io;
  const env = { ...io.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => command(io, 'git', args, { env });
  const head = () => git('rev-parse', 'HEAD');
  const version = (commit) => {
    const pkg = JSON.parse(git('show', commit + ':package.json'));
    check(pkg.name === 'lynceus' && stable.test('v' + pkg.version), 'Expected a stable Lynceus release');
    check(!git('ls-tree', '--name-only', commit, '--', 'config.local.json', 'data'), 'Release tracks local settings or data');
    check(/^100(644|755) blob /.test(git('ls-tree', commit, '--', 'src/server.mjs')), 'Release lacks a regular server file');
    return 'v' + pkg.version;
  };
  function clean(expected) {
    check(git('rev-parse', '--show-toplevel') === root && git('rev-parse', '--abbrev-ref', 'HEAD') === 'HEAD',
      'Run from the root of a detached stable checkout');
    check(!git('status', '--porcelain', '--untracked-files=all'), 'Stable checkout is dirty');
    check(full.test(expected) && head() === expected, 'Unexpected checkout SHA');
  }
  function origin() {
    const url = git('remote', 'get-url', '--all', 'origin');
    check(matchesOrigin(url, repo), 'Origin does not match the requested GitHub repository');
  }
  origin();
  const original = head();
  clean(original);
  const oldTag = version(original);
  const ref = 'refs/tags/' + tag;
  const oldRef = 'refs/tags/' + oldTag;
  const main = 'refs/heads/main';
  function remote() {
    origin();
    const refs = new Map();
    const names = new Set([main, ref, ref + '^{}', oldRef, oldRef + '^{}']);
    for (const line of git('ls-remote', 'origin', ...names).split('\n')) {
      const [id, name] = line.split('\t');
      check(full.test(id) && names.has(name) && !refs.has(name), 'Invalid remote refs');
      refs.set(name, id);
    }
    const tagged = (name) => refs.has(name) && (refs.get(name + '^{}') || refs.get(name));
    check(refs.has(main) && tagged(ref) === sha, 'Wrong or missing release tag on origin');
    check(tagged(oldRef) === original, 'Previous checkout is not the published release');
    const local = git('tag', '--list', tag, '--format=%(objectname)');
    check(!local || local === refs.get(ref), 'Conflicting local release tag');
    return refs.get(main);
  }
  function prepare() {
    const tip = remote();
    // A rehearsal may need new objects to prove ancestry. Keep them out of the
    // clone, including FETCH_HEAD, tags and remote-tracking refs.
    let temp;
    try {
      if (dryRun) {
        env.GIT_ALTERNATE_OBJECT_DIRECTORIES = git('rev-parse', '--path-format=absolute', '--git-path', 'objects');
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-objects-'));
        env.GIT_OBJECT_DIRECTORY = temp;
      }
      git('fetch', '--no-write-fetch-head', '--no-tags', '--no-auto-maintenance', '--no-recurse-submodules',
        '--refmap=', 'origin', main, dryRun ? ref : ref + ':' + ref);
      if (!dryRun) check(git('rev-parse', ref + '^{commit}') === sha, 'Fetched release differs from requested SHA');
      git('merge-base', '--is-ancestor', original, sha);
      git('merge-base', '--is-ancestor', sha, tip);
      check(version(sha) === tag, 'Release tag and package version disagree');
    } finally {
      if (temp) {
        delete env.GIT_OBJECT_DIRECTORY;
        delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
    return tip;
  }
  return {
    original, oldTag, clean, head, prepare, remote,
    switchTo: (commit) => git('checkout', '--no-overwrite-ignore', '--detach', commit),
    remember: () => git('update-ref', previous, original),
  };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function settings({ root, env }, port) {
  const file = path.join(root, 'config.local.json');
  check(fs.lstatSync(file).isFile(), 'Expected local settings in the stable checkout');
  const bytes = fs.readFileSync(file);
  let local;
  try { local = JSON.parse(bytes); } catch { throw Error('Invalid local settings'); }
  const defaults = JSON.parse(fs.readFileSync(path.join(root, 'config.default.json')));
  const expand = p => p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
  const vault = expand(local.vault);
  check(typeof vault === 'string' && path.isAbsolute(vault), 'Expected an absolute vault path');
  const resolved = fs.realpathSync(vault);
  check(!resolved.startsWith(root + path.sep) && resolved !== root, 'Expected an external notes folder');
  check((local.port ?? defaults.port) === port && (!env.LYNCEUS_PORT || +env.LYNCEUS_PORT === port) &&
    (!env.LYNCEUS_VAULT || expand(env.LYNCEUS_VAULT) === vault) &&
    (!env.LYNCEUS_CONFIG_LOCAL || env.LYNCEUS_CONFIG_LOCAL === file), 'Stable configuration or port mismatch');
  return { vault, projects: expand(env.LYNCEUS_PROJECTS || local.projectsDir || defaults.projectsDir), configSha256: digest(bytes), data: env.LYNCEUS_DATA || path.join(root, 'data') };
}

function snapshot({ configSha256, vault }) {
  const files = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === '.git') continue;
      const file = path.join(dir, name);
      const entry = fs.lstatSync(file);
      if (entry.isDirectory()) walk(file);
      else if (/\.md$/i.test(name)) {
        check(entry.isFile(), 'Cannot verify a non-regular Markdown file');
        files.push([path.relative(vault, file), digest(fs.readFileSync(file))]);
      }
    }
  }
  walk(vault);
  check(files.length, 'No Markdown files to verify');
  return { configSha256, markdownSha256: digest(JSON.stringify(files)), markdownFiles: files.length };
}

function boardClient(io, port) {
  const origin = 'http://127.0.0.1:' + port;
  async function get(route, body, legacy = false) {
    const response = await io.fetch(origin + route, {
      redirect: 'error', signal: AbortSignal.timeout(15_000),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (legacy && response.status === 404) return null; // Earlier releases predate /api/runtime.
    check(response.ok, route + ' returned HTTP ' + response.status);
    const result = await response.json();
    check(result && typeof result === 'object', 'Invalid reply from ' + route);
    return result;
  }
  async function rpc(method, params = {}) {
    const r = await get('/mcp', { jsonrpc: '2.0', id: 1, method, params });
    check(r?.jsonrpc === '2.0' && r.id === 1 && !r.error && r.result && !r.result.isError, 'MCP probe failed');
    return r.result;
  }
  async function read(name, args = {}) {
    const { content } = await rpc('tools/call', { name, arguments: args });
    check(content?.length === 1 && content[0].type === 'text' && typeof content[0].text === 'string', 'Invalid MCP reply');
    return content[0].text;
  }
  async function idle() {
    const tasks = await get('/api/tasks');
    check(Array.isArray(tasks?.runs) && !tasks.runs.length, 'Queue is running, paused or unknown');
    check((await get('/api/ai-queue'))?.pending === 0, 'AI queue is busy or unknown');
    check(await read('agents') === '0 working, 0 waiting (all features).', 'Agents are busy or unknown');
  }
  async function drain(op, token) {
    return io.fetch(origin + '/api/drain', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ op, token }),
    });
  }
  async function smoke(commit, tag, key, config, legacy = false) {
    const runtime = await get('/api/runtime', undefined, legacy);
    if (runtime !== null) check(runtime?.commit === commit && runtime.root === io.root &&
      runtime.vault === config.vault && runtime.data === config.data, 'Wrong running checkout or settings');
    const { serverInfo } = await rpc('initialize');
    check(serverInfo?.name === 'lynceus' && 'v' + serverInfo.version === tag, 'Wrong MCP server or version');
    const board = await get('/api/board');
    check(board?.setup?.state === 'ok' && board.totals?.active === 0 && Array.isArray(board.features), 'Board unavailable or active');
    const feature = board.features.find(f => f.key && (!key || f.key === key));
    check(feature?.key && feature.title, 'Known feature is missing');
    // Unlike a feature page visit, the MCP brief starts no summaries or model picks.
    const brief = await read('feature', { key: feature.key });
    check(brief.startsWith('# Resume brief: ' + feature.title + '\n') &&
      brief.split('\n')[2]?.includes('Home note: `' + path.join(config.vault, 'Plans') + '/'), 'Wrong feature or vault');
    return { board: true, key: feature.key, mcp: true, version: serverInfo.version, runtime: runtime?.commit ?? null };
  }
  return { idle, drain, smoke, get, read };
}

function service(io, port) {
  const ps = (pid, field, absent = false) => command(io, 'ps',
    ['-ww', '-p', String(pid), ...field.split(',').flatMap(name => ['-o', name])], { absent })?.trim();
  function listener() {
    const out = command(io, 'lsof', ['-nP', '-a', '-iTCP:' + port, '-sTCP:LISTEN', '-Fpfn'], { absent: true });
    if (out === null) return null;
    const match = /^p(\d+)\nf\d+\nn127\.0\.0\.1:(\d+)$/.exec(out);
    const pid = Number(match?.[1]);
    check(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && +match[2] === port, 'Expected one loopback listener');
    return pid;
  }
  function identify(pid) {
    check(pid > 1 && pid !== process.pid, 'No stable listener');
    const cwd = command(io, 'lsof', ['-nP', '-a', '-p', String(pid), '-d', 'cwd', '-Fpfn']);
    check(cwd === 'p' + pid + '\nfcwd\nn' + io.root, 'Listener runs in another checkout');
    const comm = ps(pid, 'comm=');
    const args = ps(pid, 'command=');
    const identity = ps(pid, 'ppid=,uid=,lstart=');
    const [, parent, uid, started] = /^(\d+)\s+(\d+)\s+(.+)$/.exec(identity) || [];
    check(started && +uid === process.getuid() && path.basename(comm) === 'node' &&
      ['node', process.execPath, comm].some(node =>
        [node + ' src/server.mjs', node + ' ' + path.join(io.root, 'src/server.mjs')].includes(args)),
    'Expected the stable node src/server.mjs command');
    // node --watch can leave the child with an ordinary server command line.
    check(+parent === 1 || +parent === process.pid || (+parent > 1 &&
      /^(?:sh|bash|zsh|fish|dash)$/.test(path.basename(ps(parent, 'comm=')))),
    'Refusing a watcher or supervised server');
    return { pid, started, parent };
  }
  async function until(ready, message) {
    for (let i = 0; i < 100; i++) {
      if (ready()) return;
      await io.sleep(200);
    }
    throw Error(message);
  }
  function confirm(server) {
    check(listener() === server.pid, 'Stable listener changed');
    const now = identify(server.pid);
    check(now.started === server.started && now.parent === server.parent, 'Stable process changed');
  }
  const gone = pid => ps(pid, 'pid=', true) === undefined;
  function confirmAbsent(server) {
    check(gone(server.pid), 'Server process is still present during recovery');
    check(!listener(), 'Port is still occupied during recovery');
  }
  async function stop(server, api, onSignal = () => {}) {
    confirm(server);
    const token = randomUUID();
    let mayHoldDrain = true;
    try {
      const response = await api.drain('begin', token);
      if ([403, 404, 405, 409].includes(response.status)) mayHoldDrain = false;
      check(response.status !== 404 && response.status !== 405,
        'Server does not support drain. Automatic shutdown refused; arrange a manual upgrade or recovery after verifying work is idle.');
      check(response.ok, 'Server drain begin returned HTTP ' + response.status);
      check((await response.json())?.drained === true, 'Server did not confirm idle drain');
      confirm(server);
      onSignal();
      io.signal(server.pid, 'SIGTERM');
      await until(() => gone(server.pid), 'Server did not exit');
      check(!listener(), 'Port is still occupied');
    } catch (error) {
      // Even if the begin reply was lost, cancel only our token on the same
      // identified server. A replacement listener must never be touched.
      try {
        if (mayHoldDrain && listener() === server.pid) {
          confirm(server);
          const response = await api.drain('cancel', token);
          check(response.ok, 'Server drain cancel returned HTTP ' + response.status);
        }
      } catch (cancel) {
        throw Error(error.message + '; drain cancellation failed: ' + cancel.message);
      }
      throw error;
    }
  }
  let child;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  async function start() {
    check(!listener(), 'Port is occupied');
    child = io.launch(process.execPath, ['src/server.mjs'], {
      cwd: io.root, env: io.env, detached: true, stdio: 'ignore',
    });
    await once(child, 'spawn');
    child.unref();
    await until(() => {
      check(!exited(), 'Server exited during startup');
      const pid = listener();
      check(!pid || pid === child.pid, 'Another process took the port');
      return pid;
    }, 'Server did not start listening');
    return identify(child.pid);
  }
  async function undoStart(api) {
    if (child?.pid && !exited()) {
      const bound = listener();
      if (!bound) {
        check(gone(child.pid), 'Restarted server is still present without a listener. Manual recovery required to verify idle work and stop it.');
      } else {
        check(bound === child.pid, 'Another process took the port');
        const server = identify(child.pid);
        check(server.parent === String(process.pid), 'Cannot identify the restarted server');
        if (!exited()) await stop(server, api);
      }
    }
    check(!listener(), 'Port is occupied during recovery');
  }
  return { current: () => identify(listener()), confirm, confirmAbsent, stop, start, undoStart };
}

async function install(io, report) {
  const { port, repo, tag, sha, dryRun } = report;
  const config = settings(io, port);
  const git = checkout(io, report);
  const { original, oldTag } = git;
  report.previousSha = original;
  const server = service(io, port);
  const api = boardClient(io, port);
  const running = server.current();
  await api.idle();
  report.preflight = await api.smoke(original, oldTag, report.key, config, original !== sha);
  report.key = report.preflight.key;
  report.before = snapshot(config);
  const ci = await io.verifyCI({ repo, tag, sha });
  report.ci = ci.status;
  report.runs = ci.runs;
  check(ci.status === 'passed', ci.reason || 'CI did not pass');
  check(Array.isArray(ci.runs) && ci.runs.length === 1 &&
    ci.runs.every(run => run?.ref === 'main' && Number.isSafeInteger(run.id) && run.id > 0 &&
      Number.isSafeInteger(run.attempt) && run.attempt > 0 && run.url === 'https://github.com/' + repo + '/actions/runs/' + run.id),
  'Missing CI evidence');
  const tip = git.prepare();
  if (!dryRun) {
    const proof = macFile(config.data, sha);
    if (original === sha) {
      check(fs.existsSync(proof), 'Missing pre-install macOS verification');
      report.mac = JSON.parse(fs.readFileSync(proof, 'utf8'));
      check(report.mac?.repo === repo && report.mac.tag === tag, 'Wrong pre-install macOS verification');
    } else {
      report.mac = await io.verifyMac(io.root, sha);
    }
    check(report.mac?.sha === sha && report.mac.platform === 'darwin' && report.mac.status === 'passed' &&
      Date.parse(report.mac.at) <= Date.now(), 'Missing macOS verification for this SHA');
    if (original !== sha) {
      fs.mkdirSync(path.dirname(proof), { recursive:true });
      const temp = proof + '.' + process.pid;
      fs.writeFileSync(temp, JSON.stringify({ ...report.mac, repo, tag }), { mode:0o600, flag:'wx' });
      fs.renameSync(temp, proof);
    }
    const latest = await io.verifyCI({repo, tag, sha});
    check(latest.status === 'passed' && latest.runs?.[0]?.id === ci.runs[0].id &&
      latest.runs[0].attempt === ci.runs[0].attempt, 'CI changed during local verification');
  }

  function unchanged(evidence) {
    const current = settings(io, port);
    const hashes = snapshot(current);
    evidence.after = hashes;
    check(hashes.configSha256 === report.before.configSha256, 'Local settings changed');
    check(hashes.markdownSha256 === report.before.markdownSha256, 'Markdown files changed');
  }
  // CI and object transfer can take time. Check again immediately before stopping.
  check(git.remote() === tip, 'Origin changed during verification');
  unchanged(report);
  git.clean(original);
  await api.idle();
  server.confirm(running);
  report.main = tip;
  if (dryRun) {
    report.status = 'dry-run';
    report.wouldRestart = original !== sha;
    return;
  }
  if (original === sha) {
    report.action = 'unchanged';
    report.checks = report.preflight;
    return;
  }

  async function restart(commit, version, evidence) {
    git.clean(commit);
    const current = settings(io, port);
    check(current.configSha256 === report.before.configSha256, 'Local settings changed');
    const started = await server.start();
    evidence.checks = await api.smoke(commit, version, report.key, current, commit === original && !report.preflight.runtime);
    server.confirm(started);
    git.clean(commit);
    unchanged(evidence);
  }
  let stopping = false;
  let stopped = false;
  try {
    await server.stop(running, api, () => { stopping = true; });
    stopped = true;
    git.clean(original);
    git.switchTo(sha);
    await restart(sha, tag, report);
    git.remember();
    report.action = 'installed';
  } catch (error) {
    if (!stopping) throw error;
    // Pin recovery to the preflight SHA. Never consult a movable tag or run
    // the failed release's updater. Leave the old rollback ref alone on failure.
    const rollback = report.rollback = { sha: original, status: 'failed' };
    try {
      if (!stopped) server.confirmAbsent(running);
      await server.undoStart(api);
      const current = git.head();
      check(current === original || current === sha, 'Checkout changed during installation');
      git.clean(current);
      if (current !== original) git.switchTo(original);
      await restart(original, oldTag, rollback);
      rollback.status = 'passed';
    } catch (recovery) {
      rollback.reason = recovery.message;
    }
    throw error;
  }
}

export async function installVerified(argv, io = system) {
  const report = { status: 'failed', smoke: false };
  let lock;
  try {
    Object.assign(report, argumentsOf(argv));
    check(!['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'].some(k => io.env[k]),
      'Use the stable checkout without Git path overrides');
    check(fs.lstatSync(path.join(io.root, '.git')).isDirectory(), 'Expected a separate stable clone');
    if (!report.dryRun) {
      const dir = path.join(io.root, '.git', 'lynceus-install.lock');
      fs.mkdirSync(dir);
      lock = dir;
    }
    await install(io, report);
    if (!report.dryRun) {
      Object.assign(report, { status: 'passed', installed: report.sha, smoke: true });
      // Cleanup runs only after the rollback boundary and after the snapshot
      // comparison. Intentional MCP note writes must not roll back a good boot.
      if (report.targets) {
        report.cleanup = [];
        const api = boardClient(io, report.port);
        for (const target of report.targets) {
          try {
            const config = settings(io, report.port);
            check(config.configSha256 === report.before.configSha256, 'Local settings changed');
            const runtime = await api.get('/api/runtime');
            check(runtime.commit === report.sha && runtime.root === io.root && runtime.vault === config.vault &&
              runtime.data === config.data, 'Stable runtime changed');
            const status = await finishFeature(target, report, api, config.projects);
            report.cleanup.push({ key: target.key, status });
          } catch (error) {
            report.cleanup.push({ key: target.key, status: 'blocked', reason: error.message });
            report.status = 'cleanup-blocked';
          }
        }
      }
    }
  } catch (error) {
    report.reason = error.message;
  } finally {
    if (lock) fs.rmdirSync(lock);
  }
  return { ...report, at: new Date().toISOString() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await installVerified(process.argv.slice(2));
  console.log(JSON.stringify(report));
  if (['failed', 'cleanup-blocked'].includes(report.status)) process.exitCode = 1;
}
