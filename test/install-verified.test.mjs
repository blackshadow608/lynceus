import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installVerified } from '../scripts/install-verified.mjs';

const repo = 'sample/lynceus', tag = 'v1.2.3', key = 'app/board', port = 4811;
const old = 'a'.repeat(40), sha = 'b'.repeat(40), main = 'c'.repeat(40);
const args = [repo, tag, sha, String(port), key];
const version = id => id === old ? '1.2.2' : '1.2.3';
const ok = (stdout = '') => ({ status: 0, stdout });
const absent = { status: 1, stdout: '', stderr: '' };
const idle = '0 working, 0 waiting (all features).';

// Only the settings, notes and lock are real. No Git, network, process listing,
// server or signal can escape the fixture.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'stable'), vault = path.join(dir, 'notes');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'Plans/app'), { recursive: true });
  const note = path.join(vault, 'Plans/app/board.md'), config = path.join(root, 'config.local.json');
  fs.writeFileSync(note, '# Board');
  fs.writeFileSync(path.join(vault, 'Other.MD'), '# Another');
  fs.writeFileSync(config, JSON.stringify({ port, vault }));
  fs.writeFileSync(path.join(root, 'config.default.json'), '{}');
  const pid = process.pid + 100;
  const s = {
    root, vault, note, config, pid, head: old, listener: pid, command: 'node src/server.mjs',
    parent: 1, cwd: root, started: 'Fri Dec 25 12:34:56 2026', origin: 'https://github.com/' + repo + '.git',
    remote: sha, previous: old, local: '', ci: 'passed', runs: [], agents: idle, pending: 0,
    actions: [], probes: [], fetches: [], ancestry: [], ciCalls: [], children: [],
    live: new Set([pid]), drains: [],
  };
  function git(a, env) {
    switch (a[0]) {
      case 'remote': return ok(s.origin);
      case 'rev-parse': {
        if (a[1] === 'HEAD') return ok(s.head);
        if (a[1] === '--abbrev-ref') return ok(s.branch || 'HEAD');
        if (a[1] === '--show-toplevel') return ok(root);
        if (a.at(-1) === 'objects') return ok(path.join(root, '.git/objects'));
        assert.equal(a[1], 'refs/tags/' + tag + '^{commit}');
        return ok(s.fetched || sha);
      }
      case 'status': return ok(s.dirty);
      case 'show': return ok(JSON.stringify({ name: 'lynceus', version: a[1].startsWith(sha) && s.badVersion ? '1.2.4' : version(a[1].split(':')[0]) }));
      case 'ls-remote':
        return ok([main + '\trefs/heads/main', s.previous + '\trefs/tags/v1.2.2',
          (s.annotated || s.remote) + '\trefs/tags/' + tag, ...(s.annotated ? [s.remote + '\trefs/tags/' + tag + '^{}'] : [])]
          .filter(line => a.includes(line.split('\t')[1])).join('\n'));
      case 'tag': return ok(s.local);
      case 'fetch':
        s.fetches.push({ args: a, objects: env.GIT_OBJECT_DIRECTORY });
        if (!env.GIT_OBJECT_DIRECTORY) s.local = s.annotated || s.remote;
        s.onFetch?.();
        return ok();
      case 'merge-base':
        assert.equal(a[1], '--is-ancestor');
        s.ancestry.push(a.slice(2));
        return s.unrelated === a[2] ? absent : ok();
      case 'ls-tree': return ok(a.includes('data') ? s.tracked : '100644 blob ' + sha + '\tsrc/server.mjs');
      case 'checkout':
        assert.deepEqual(a.slice(1, 3), ['--no-overwrite-ignore', '--detach']);
        assert.equal(s.listener, null);
        s.actions.push('checkout ' + a[3]);
        if (s.checkoutFails) return absent;
        s.head = a[3];
        return ok();
      case 'update-ref':
        assert.deepEqual(a.slice(1), ['refs/lynceus/previous', old]);
        s.actions.push('remember');
        return ok();
      default: assert.fail('Unexpected Git operation ' + a);
    }
  }
  const io = {
    verifyMac(root, id) {
      assert.equal(id, sha);
      return { sha:id, platform:'darwin', status:'passed', at:new Date().toISOString() };
    },
    env: {}, root, sleep: async () => {},
    run(tool, a, options) {
      assert.equal(options.cwd, root);
      if (tool === 'git') return git(a, options.env);
      if (tool === 'lsof') {
        assert.ok(a.includes('-Fpfn'));
        if (a.includes('cwd')) return ok('p' + a[3] + '\nfcwd\nn' + s.cwd);
        assert.ok(a.includes('-iTCP:' + port) && a.includes('-sTCP:LISTEN'));
        if (!s.listener) return absent;
        return ok('p' + s.listener + '\nf20\nn127.0.0.1:' + port + (s.extra || ''));
      }
      assert.equal(tool, 'ps');
      if (a[4] === 'pid=') return s.onPid?.(+a[2]) || (s.live.has(+a[2]) ? ok(a[2]) : absent);
      if (a[4] === 'comm=') return ok('node');
      if (a[4] === 'command=') return ok(s.command);
      if (a[4] === 'ppid=') return ok(s.parent + ' ' + process.getuid() + ' ' + s.started);
      assert.fail('Unexpected ps operation');
    },
    signal(id, signal) {
      assert.equal(signal, 'SIGTERM');
      assert.ok(id === s.pid || s.children.some(c => c.pid === id));
      assert.equal(s.drainOwner, id, 'Every signal requires an acquired drain on that server');
      s.actions.push('stop ' + id);
      if (!s.stuck) {
        s.live.delete(id);
        s.listener = null;
        delete s.drainOwner;
        delete s.drainToken;
      }
      s.onSignal?.(id);
    },
    launch(node, a, options) {
      assert.equal(node, process.execPath);
      assert.deepEqual(a, ['src/server.mjs']);
      assert.deepEqual(options, { cwd: root, env: io.env, detached: true, stdio: 'ignore' });
      s.actions.push('start ' + s.head);
      const child = Object.assign(new EventEmitter(), {
        pid: pid + s.children.length + 1, exitCode: null, signalCode: null, unref() { this.detached = true; },
      });
      s.children.push(child);
      s.parent = process.pid;
      s.listener = child.pid;
      s.live.add(child.pid);
      s.onLaunch?.(child);
      if (child.exitCode !== null) s.live.delete(child.pid);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    async verifyCI(input) {
      s.ciCalls.push(input);
      return { status: s.ci, reason: 'CI ' + s.ci, runs: ['main'].map((ref, i) => ({
        ref, id: i + 1, attempt: 1, url: 'https://github.com/' + repo + '/actions/runs/' + (i + 1),
      })) };
    },
    async fetch(url, opts) {
      assert.equal(opts.redirect, 'error');
      const u = new URL(url);
      assert.equal(u.origin, 'http://127.0.0.1:' + port);
      const route = u.pathname;
      s.probes.push(route);
      if (route === '/api/drain') {
        assert.equal(opts.method, 'POST');
        assert.deepEqual(opts.headers, { origin: u.origin, 'content-type': 'application/json' });
        const { op, token } = JSON.parse(opts.body);
        assert.match(token, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.ok(['begin', 'cancel'].includes(op));
        s.drains.push({ op, token, pid: s.listener });
        const special = s.response?.(route, op);
        if (special) return special;
        if (op === 'cancel') {
          if (token !== s.drainToken || s.listener !== s.drainOwner) return new Response('', { status: 409 });
          delete s.drainToken;
          delete s.drainOwner;
          return Response.json({});
        }
        if (s.drainToken || s.runs?.length || s.pending !== 0 || s.agents !== idle || s.sessions?.some(session =>
          session.active !== false || session.agent !== 'stopped')) return new Response('', { status: 409 });
        s.drainToken = token;
        s.drainOwner = s.listener;
        s.onDrain?.();
        return Response.json({ drained: true });
      }
      const special = s.response?.(route);
      if (special) return special;
      if (route === '/api/runtime') return Response.json({ root, vault, data: path.join(root, 'data'), commit: s.head });
      if (route === '/api/board') return Response.json({
        setup: { state: 'ok' }, totals: { active: 0 }, features: [{ key, title: 'Board' }],
      });
      if (route === '/api/tasks') return Response.json({ runs: s.runs });
      if (route === '/api/sessions') return Response.json(s.sessions || []);
      if (route === '/api/ai-queue') return Response.json({ pending: s.pending });
      assert.equal(route, '/mcp');
      const { id, method, params } = JSON.parse(opts.body);
      const rpc = result => Response.json({ jsonrpc: '2.0', id, result });
      if (method === 'initialize') return rpc({ serverInfo: { name: 'lynceus', version: version(s.head) } });
      assert.equal(method, 'tools/call');
      assert.ok(['agents', 'feature'].includes(params.name));
      if (params.name === 'feature') assert.equal(params.arguments.key, key);
      const text = params.name === 'agents' ? s.agents :
        '# Resume brief: Board\n\nBuilt from notes. Home note: `' + (s.wrongNote || note) + '`';
      return rpc({ content: [{ type: 'text', text }] });
    },
  };
  return Object.assign(s, { io, install: (argv = args) => installVerified(argv, io) });
}

test('installs only the exact published SHA, records proof and repeats without changing the rollback point', async t => {
  const f = fixture(t);
  f.annotated = 'd'.repeat(40);
  f.response = route => route === '/api/runtime' && f.head === old && new Response('', { status: 404 });
  const r = await f.install();
  assert.equal(r.status, 'passed', JSON.stringify(r));
  assert.deepEqual(f.ciCalls, [{ repo, tag, sha }, { repo, tag, sha }]);
  assert.deepEqual(f.ancestry, [[old, sha], [sha, main]]);
  assert.deepEqual(f.actions, ['stop ' + f.pid, 'checkout ' + sha, 'start ' + sha, 'remember']);
  assert.deepEqual(f.drains.map(d => [d.op, d.pid]), [['begin', f.pid]]);
  assert.equal(f.children[0].detached, true);
  assert.equal(r.installed, sha);
  assert.equal(r.previousSha, old);
  assert.equal(r.smoke, true);
  assert.deepEqual(r.checks, { board: true, mcp: true, key, version: '1.2.3', runtime: sha });
  assert.deepEqual(r.runs.map(run => run.ref), ['main']);
  assert.equal(r.before.markdownFiles, 2);
  assert.match(r.before.configSha256, /^[0-9a-f]{64}$/);
  assert.match(r.before.markdownSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(r.before, r.after);
  f.io.verifyMac = () => { throw Error('Must not create a post-install receipt'); };
  f.origin = 'ssh://git@github.com/' + repo + '.git';
  const again = await f.install(args.slice(0, 4));
  assert.equal(again.action, 'unchanged', JSON.stringify(again));
  assert.equal(again.key, key);
  assert.equal(again.smoke, true);
  assert.equal(f.actions.length, 4);
  assert.equal(f.drains.length, 1);
});

test('an installed revision cannot mint a missing pre-install receipt', async t => {
  const f = fixture(t);
  f.head = sha;
  const r = await f.install();
  assert.match(JSON.stringify(r), /Missing pre-install macOS verification/);
  assert.deepEqual(f.actions, []);
});

test('dry-run verifies ancestry in temporary objects and produces no installation evidence', async t => {
  const f = fixture(t);
  const r = await f.install([...args, '--dry-run']);
  assert.equal(r.status, 'dry-run', JSON.stringify(r));
  assert.equal(r.wouldRestart, true);
  assert.equal(r.smoke, false);
  assert.equal(r.installed, undefined);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.drains, []);
  assert.deepEqual(f.ancestry, [[old, sha], [sha, main]]);
  assert.ok(f.fetches[0].objects && !fs.existsSync(f.fetches[0].objects));
  assert.ok(f.fetches[0].args.includes('--no-write-fetch-head'));
  assert.equal(f.fetches[0].args.at(-1), 'refs/tags/' + tag);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.git')), []);
});

test('rejects ambiguous targets and options before probing anything', async t => {
  const f = fixture(t);
  for (const argv of [[], args.slice(0, 3), ...['host/owner/repo', 'v1.2.3-beta', sha.slice(0, 12), '0', ''].map((v, i) =>
    args.with(i, v)), args.with(3, '65536'), args.with(3, '4811x'), [...args, '--pid', '23']]) {
    assert.equal((await f.install(argv)).status, 'failed');
  }
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.actions, []);
});

test('fails closed before any shutdown, even on a late change', async t => {
  for (const [name, setup, reason] of [
    ['wrong origin', { origin: 'https://github.com.evil/' + repo }, /Origin/],
    ['another branch', { branch: 'main' }, /detached/],
    ['untracked files', { dirty: '?? draft' }, /dirty/],
    ['tag', { remote: main }, /release tag/],
    ['local tag', { local: main }, /Conflicting/],
    ['rollback target', { previous: main }, /Previous/],
    ['fetch race', { fetched: main }, /Fetched/],
    ['package', { badVersion: true }, /version/],
    ['non-fast-forward', { unrelated: old }, /merge-base/],
    ['not on main', { unrelated: sha }, /merge-base/],
    ['tracked settings', { tracked: 'config.local.json' }, /local settings/],
    ...['failed', 'waiting', 'unknown'].map(ci => ['CI ' + ci, { ci }, /CI/]),
    ['failed local tests', f => { f.io.verifyMac = () => { throw Error('macOS suite failed'); }; }, /macOS suite failed/],
    ['wrong local revision', f => { f.io.verifyMac = () => ({ status:'passed', platform:'darwin', sha:old, at:new Date().toISOString() }); }, /macOS verification/],
    ['incomplete CI', f => { f.io.verifyCI = async () => ({ status: 'passed', runs: [{ ref: 'main' }, { ref: tag }] }); }, /CI evidence/],
    ['waiting agent', { agents: '0 working, 1 waiting (all features).' }, /Agents/],
    ['unknown agents', { agents: '' }, /Agents/],
    ['paused queue', { runs: [{ status: 'paused' }] }, /Queue/],
    ['missing queue', { runs: null }, /Queue/],
    ['AI call', { pending: 1 }, /AI queue/],
    ['wrong feature vault', { wrongNote: '/elsewhere/Plans/app/board.md' }, /feature or vault/],
    ['watch flag', { command: 'node --watch src/server.mjs' }, /command/],
    ['watch parent', { parent: process.pid + 200 }, /watcher/],
    ['different program', { command: 'node other/server.mjs' }, /command/],
    ['different clone', { cwd: '/other' }, /checkout/],
    ['missing listener', { listener: null }, /listener/],
    ['multiple listeners', { extra: '\np999\nn127.0.0.1:4811' }, /listener/],
    ['unsafe PID', { listener: -1 }, /listener/],
    ['queue started', f => { f.onFetch = () => { f.runs = [{ status: 'running' }]; }; }, /Queue/],
    ['agent started', f => { f.onFetch = () => { f.agents = '1 working, 0 waiting (all features).'; }; }, /Agents/],
    ['PID reused', f => { f.onFetch = () => { f.started = 'later'; }; }, /process changed/],
    ['port changed hands', f => { f.onFetch = () => { f.listener++; }; }, /listener changed/],
    ['tag moved', f => { f.onFetch = () => { f.remote = main; }; }, /release tag/],
    ['note renamed', f => { f.onFetch = () => fs.renameSync(f.note, f.note + '.md'); }, /Markdown/],
    ['config changed', f => { f.onFetch = () => fs.appendFileSync(f.config, ' '); }, /settings changed/],
    ['port override', f => { f.io.env.LYNCEUS_PORT = '1234'; }, /port mismatch/],
  ]) await t.test(name, async t => {
    const f = fixture(t);
    if (typeof setup === 'function') setup(f);
    else Object.assign(f, setup);
    const r = await f.install();
    assert.equal(r.status, 'failed');
    assert.match(r.reason, reason);
    assert.deepEqual(f.actions, []);
    assert.equal(r.smoke, false);
  });
});

test('a failed switch, startup or smoke check restores and verifies the pinned previous checkout', async t => {
  for (const [name, setup, reason] of [
    ['checkout refused', f => { f.checkoutFails = true; }, /checkout failed/],
    ['early exit', f => { f.onLaunch = child => {
      if (f.head === sha) { child.exitCode = 1; f.listener = null; }
    }; }, /exited/],
    ['startup timeout with exited process', f => { f.onLaunch = child => {
      if (f.head === sha) { f.listener = null; f.live.delete(child.pid); }
    }; }, /listening/],
    ['wrong installed SHA', f => { f.response = route =>
      f.head === sha && route === '/api/runtime' && Response.json({ commit: old }); }, /Wrong running/],
    ['missing runtime proof', f => { f.response = route =>
      f.head === sha && route === '/api/runtime' && new Response('', { status: 404 }); }, /404/],
    ['board down', f => { f.response = route =>
      f.head === sha && route === '/api/board' && new Response('', { status: 500 }); }, /500/],
    ['missing feature', f => { f.response = route =>
      f.head === sha && route === '/api/board' && Response.json({ setup: { state: 'ok' }, totals: { active: 0 }, features: [] }); }, /feature/],
    ['MCP failure', f => { f.response = route =>
      f.head === sha && route === '/mcp' && Response.json({ jsonrpc: '2.0', id: 1, result: { isError: true } }); }, /MCP/],
  ]) await t.test(name, async t => {
    const f = fixture(t);
    setup(f);
    const r = await f.install();
    assert.equal(r.status, 'failed');
    assert.match(r.reason, reason);
    assert.equal(r.smoke, false);
    assert.equal(r.installed, undefined);
    assert.equal(f.head, old);
    assert.equal(f.actions.at(-1), 'start ' + old);
    assert.ok(!f.actions.includes('remember'));
    assert.equal(r.rollback.status, 'passed', JSON.stringify(r));
    assert.equal(r.rollback.checks.runtime, old);
    assert.deepEqual(r.rollback.after, r.before);
    const stopped = f.actions.filter(a => a.startsWith('stop '));
    assert.deepEqual(f.drains.map(d => 'stop ' + d.pid), stopped);
    assert.equal(new Set(f.drains.map(d => d.token)).size, stopped.length);
  });
});

test('reports Markdown drift without overwriting user edits or certifying recovery', async t => {
  const f = fixture(t);
  f.onLaunch = () => { if (f.head === sha) fs.writeFileSync(f.note, 'Edited'); };
  const r = await f.install();
  assert.equal(r.status, 'failed');
  assert.match(r.reason, /Markdown/);
  assert.equal(f.head, old);
  assert.equal(r.rollback.status, 'failed');
  assert.match(r.rollback.reason, /Markdown/);
  assert.equal(fs.readFileSync(f.note, 'utf8'), 'Edited');
});

test('never escalates a stop or switches code under a live process', async t => {
  const f = fixture(t);
  f.stuck = true;
  const r = await f.install();
  assert.match(r.reason, /did not exit/);
  assert.deepEqual(f.actions, ['stop ' + f.pid]);
  assert.equal(f.head, old);
  assert.equal(r.rollback.status, 'failed');
  assert.match(r.rollback.reason, /still present/);
  assert.deepEqual(f.drains.map(d => d.op), ['begin', 'cancel']);
  assert.equal(f.drains[0].token, f.drains[1].token);
  assert.equal(f.drainToken, undefined);
});

test('requires a fresh affirmative drain before any shutdown', async t => {
  for (const [name, setup, reason, cancel] of [
    ['legacy server', f => { f.response = route => route === '/api/drain' && new Response('', { status: 404 }); }, /manual upgrade/],
    ['unknown session missed by preflight', f => { f.sessions = [{ active: false, agent: 'unknown' }]; }, /HTTP 409/],
    ['work starts after the last idle read', f => {
      f.response = route => {
        if (route === '/api/drain') f.runs = [{ status: 'running' }];
      };
    }, /HTTP 409/],
    ['negative acknowledgement', f => {
      f.response = (route, op) => route === '/api/drain' && op === 'begin' && Response.json({ drained: false });
    }, /did not confirm/, true],
    ['lost acknowledgement', f => { f.onDrain = () => { throw Error('drain reply lost'); }; }, /reply lost/, true],
  ]) await t.test(name, async t => {
    const f = fixture(t);
    setup(f);
    const r = await f.install();
    assert.equal(r.status, 'failed');
    assert.match(r.reason, reason);
    assert.equal(r.rollback, undefined);
    assert.deepEqual(f.actions, []);
    assert.equal(f.head, old);
    assert.deepEqual(f.drains.map(d => d.op), cancel ? ['begin', 'cancel'] : ['begin']);
    if (cancel) assert.equal(f.drains[0].token, f.drains[1].token);
    assert.equal(f.drainToken, undefined);
  });
});

test('rechecks the process and port after an error waiting for original shutdown', async t => {
  for (const state of ['gone', 'live', 'foreign listener', 'unknown']) await t.test(state, async t => {
    const f = fixture(t);
    f.stuck = state === 'live';
    f.onSignal = () => {
      let first = true;
      f.onPid = id => {
        if (id === f.pid && (first || state === 'unknown')) {
          first = false;
          return { status: 2, stderr: 'ps failed' };
        }
      };
      if (state === 'foreign listener') f.listener = f.pid + 55;
    };
    const r = await f.install();
    assert.equal(r.status, 'failed');
    assert.match(r.reason, /ps -ww failed/);
    assert.equal(f.head, old);
    assert.equal(r.smoke, false);
    if (state === 'gone') {
      assert.equal(r.rollback.status, 'passed', JSON.stringify(r));
      assert.equal(r.rollback.checks.runtime, old);
      assert.deepEqual(f.actions, ['stop ' + f.pid, 'start ' + old]);
    } else {
      assert.equal(r.rollback.status, 'failed');
      assert.deepEqual(f.actions, ['stop ' + f.pid]);
    }
    if (state === 'live') {
      assert.deepEqual(f.drains.map(d => d.op), ['begin', 'cancel']);
      assert.equal(f.drainToken, undefined);
    }
  });
});

test('reconfirms identity after acquiring a drain', async t => {
  const f = fixture(t);
  f.onDrain = () => { f.listener = f.pid + 55; };
  const r = await f.install();
  assert.match(r.reason, /listener changed/);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.drains.map(d => [d.op, d.pid]), [['begin', f.pid]]);
});

test('a live unbound child or legacy replacement requires manual recovery', async t => {
  for (const bound of [false, true]) await t.test(bound ? 'legacy' : 'unbound', async t => {
    const f = fixture(t);
    if (bound) {
      f.response = route => f.head === sha && (route === '/api/board' || route === '/api/drain') &&
        new Response('', { status: route === '/api/drain' ? 404 : 500 });
    } else {
      f.onLaunch = () => { f.listener = null; };
    }
    const r = await f.install();
    assert.equal(r.status, 'failed');
    assert.equal(r.rollback.status, 'failed');
    assert.match(r.rollback.reason, /manual (upgrade|recovery)/i);
    assert.deepEqual(f.actions, ['stop ' + f.pid, 'checkout ' + sha, 'start ' + sha]);
    assert.equal(f.head, sha);
  });
});

test('a failed recovery stop cancels the replacement drain with its own token', async t => {
  const f = fixture(t);
  f.onLaunch = () => { f.stuck = true; };
  f.response = route => f.head === sha && route === '/api/board' && new Response('', { status: 500 });
  const r = await f.install();
  assert.equal(r.rollback.status, 'failed');
  assert.match(r.rollback.reason, /did not exit/);
  assert.deepEqual(f.drains.map(d => [d.op, d.pid]), [
    ['begin', f.pid], ['begin', f.children[0].pid], ['cancel', f.children[0].pid],
  ]);
  assert.notEqual(f.drains[0].token, f.drains[1].token);
  assert.equal(f.drains[1].token, f.drains[2].token);
  assert.equal(f.drainToken, undefined);
  assert.equal(f.head, sha);
});

test('a foreign listener during recovery is never signalled', async t => {
  const f = fixture(t);
  f.onLaunch = () => { f.listener = f.pid + 55; };
  const r = await f.install();
  assert.equal(r.status, 'failed');
  assert.equal(r.rollback.status, 'failed');
  assert.deepEqual(f.actions, ['stop ' + f.pid, 'checkout ' + sha, 'start ' + sha]);
});

test('waiting and unknown sessions during smoke prevent a second shutdown', async t => {
  for (const agent of ['waiting', 'unknown']) await t.test(agent, async t => {
    const f = fixture(t);
    f.onLaunch = () => { f.sessions = [{ active: false, agent }]; };
    f.response = route => f.head === sha && route === '/api/board' && new Response('', { status: 500 });
    const r = await f.install();
    assert.equal(r.status, 'failed');
    assert.match(r.rollback.reason, /drain begin returned HTTP 409/);
    assert.deepEqual(f.actions, ['stop ' + f.pid, 'checkout ' + sha, 'start ' + sha]);
  });
});

test('a second installer cannot take or remove an existing lock', async t => {
  const f = fixture(t);
  const lock = path.join(f.root, '.git/lynceus-install.lock');
  fs.mkdirSync(lock);
  const r = await f.install();
  assert.equal(r.status, 'failed');
  assert.ok(fs.existsSync(lock));
  assert.deepEqual(f.actions, []);
});

test('cleanup is explicitly scoped, post-smoke and outside rollback', async t => {
  const batch = [...args, '--cleanup', 'lynceus/feature=ec-feature'];
  const f = fixture(t);
  for (const bad of ['other/feature=ec-feature', 'lynceus/feature=main', 'lynceus/../feature=ec-feature']) {
    assert.equal((await f.install([...args, '--cleanup', bad])).status, 'failed');
  }
  assert.equal((await f.install([...batch, '--cleanup', batch.at(-1)])).status, 'failed');
  const dry = await f.install([...batch, '--dry-run']);
  assert.equal(dry.status, 'dry-run');
  assert.equal(dry.cleanup, undefined);
  const failed = fixture(t);
  failed.ci = 'failed';
  assert.equal((await failed.install(batch)).cleanup, undefined);
  const installed = await f.install(batch);
  assert.equal(installed.status, 'cleanup-blocked');
  assert.equal(installed.cleanup[0].status, 'blocked');
  assert.equal(installed.installed, sha);
  assert.equal(installed.rollback, undefined);
});
