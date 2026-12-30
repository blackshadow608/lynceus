import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The loader of the repo (profile-loader/delivery_config.py), run for real. It needs Python 3.11 or newer; the test
// picks one (`pickPython`) and is skipped with a message when there is none. The Python tests of the loader itself
// (pytest) are not part of `npm test`: docs/profiles.md has the command.

function version(file, env) {
  try {
    const out = execFileSync(file, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return out.trim().split(/\s+/).map(Number);
  } catch { return null; }
}
const newEnough = (v) => !!v && !isOld(v);

// `LYNCEUS_TEST_PYTHON` if set, else the first candidate on the PATH that is 3.11 or newer; `{ file, onPath }` or null.
export function pickPython(env = process.env) {
  if (env.LYNCEUS_TEST_PYTHON) return { file: env.LYNCEUS_TEST_PYTHON, onPath: false };
  const name = PYTHON_CANDIDATES.find((c) => newEnough(version(c, env)));
  return name ? { file: name, onPath: true } : null;
}
export const SKIP = 'real loader test skipped: no Python 3.11 or newer (set LYNCEUS_TEST_PYTHON)';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-real-loader-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const projects = path.join(tmp, 'projects');
Object.assign(process.env, { LYNCEUS_PROJECTS: projects, LYNCEUS_VAULT: path.join(tmp, 'vault'), LYNCEUS_DATA: path.join(tmp, 'data'), LYNCEUS_CONFIG_LOCAL: path.join(tmp, 'none.json'), LYNCEUS_PROFILES: path.join(tmp, 'profiles') });
delete process.env.LYNCEUS_PROFILE_CMD;
// The profile of this repo has no `branch_prefix`: the loader derives it from `git config user.name`, which a CI runner lacks.
process.env.WORKTREE_BRANCH_PREFIX = 'zz';
const { config, ROOT } = await import('../src/config.mjs');
const { profileNow, isOld, PYTHON_CANDIDATES } = await import('../src/profile.mjs');
const { profilesList } = await import('../src/rules.mjs');

test('pickPython: the variable wins; else the first new enough Python on the PATH; none = null (the skip)', () => {
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const stub = (name, minor) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "3 ${minor}"\n`, { mode: 0o755 });
  const env = { PATH: bin };
  stub('python3', 9);
  assert.equal(pickPython(env), null);
  stub('python3.13', 13);
  stub('python3.11', 11);
  assert.deepEqual(pickPython(env), { file: 'python3.13', onPath: true });
  assert.deepEqual(pickPython({ ...env, LYNCEUS_TEST_PYTHON: '/x/py' }), { file: '/x/py', onPath: false });
  assert.match(SKIP, /^real loader test skipped: no Python 3\.11 or newer \(set LYNCEUS_TEST_PYTHON\)$/);
});

const py = pickPython();
if (!py) console.log(SKIP);

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
function repo(name, files) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

test('the default loader is the one in the repo, and the default profiles folder is `profiles/`', () => {
  assert.equal(config.profile.loader, path.join(ROOT, 'profile-loader', 'delivery_config.py'));
  assert.equal(fs.existsSync(config.profile.loader), true);
  assert.match(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), /^profiles\/$/m);
});

test('real loader: the repo\'s own docs/agents/delivery.toml comes back as JSON', { skip: py ? false : SKIP }, async () => {
  config.profile.python = py.file;
  const dir = repo('shop', { 'docs/agents/delivery.toml': '[git]\nbase = "develop"\nbranch_prefix = "zz"\n\n[checks]\nrun = ["make test"]\n\n[deliver]\nmerge = "agent"\nmethod = "squash"\n' });
  const p = await profileNow(dir);
  assert.equal(p.error, null);
  assert.deepEqual(p.warnings, []);
  assert.equal(fs.realpathSync(p.source), fs.realpathSync(path.join(dir, 'docs', 'agents', 'delivery.toml')));
  assert.equal(p.config.git.base, 'develop');
  assert.equal(p.config.git.branch_prefix, 'zz');
  assert.deepEqual(p.config.checks.run, ['make test']);
  assert.equal(p.config.deliver.merge, 'agent');
  assert.equal(p.config.deliver.method, 'squash');
});

test('real loader: a profile in the profiles folder fills in for a repo with no file; a bad key is an error shown, not a block', { skip: py ? false : SKIP }, async () => {
  config.profile.python = py.file;
  fs.mkdirSync(config.profile.dir, { recursive: true });
  fs.writeFileSync(path.join(config.profile.dir, 'plain.toml'), '[git]\nbase = "trunk"\nbranch_prefix = "zz"\n');
  const plain = repo('plain', { 'README.md': 'x\n' });
  const p = await profileNow(plain);
  assert.equal(p.error, null);
  assert.equal(path.basename(p.source), 'plain.toml');
  assert.equal(p.config.git.base, 'trunk');
  const bad = repo('bad', { 'docs/agents/delivery.toml': '[git]\nbogus = 1\n' });
  const b = await profileNow(bad);
  assert.equal(b.source, null);
  assert.match(b.error, /unknown key 'git\.bogus'/);
});

test('real loader: a repo with no profile on a machine with no git user.name gets the defaults, not "the profile loader failed"', { skip: py ? false : SKIP }, async () => {
  config.profile.python = py.file;
  const dir = repo('noname', { 'README.md': 'x\n' });
  const emptyGitConfig = path.join(tmp, 'empty.gitconfig');
  fs.writeFileSync(emptyGitConfig, '');
  const saved = { WORKTREE_BRANCH_PREFIX: process.env.WORKTREE_BRANCH_PREFIX, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  delete process.env.WORKTREE_BRANCH_PREFIX;
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: '1' });
  try {
    const p = await profileNow(dir);
    assert.equal(p.error, null);
    assert.equal(p.source, null);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('real loader: no `profile.python` set, the tool picks a Python 3.11 or newer from the PATH', { skip: py?.onPath ? false : (py ? 'LYNCEUS_TEST_PYTHON is set: the PATH pick is not tested' : SKIP) }, async () => {
  config.profile.python = null;
  const dir = repo('autopick', { 'docs/agents/delivery.toml': '[git]\nbase = "main"\nbranch_prefix = "zz"\n' });
  const p = await profileNow(dir);
  assert.equal(p.error, null);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.config.git.base, 'main');
});

test('a fresh clone with no config.local.json: the Rules page lists the tool\'s own profile from its own file, no warning', { skip: py ? false : SKIP }, async () => {
  config.profile.python = py.file;
  // A clone of this repo has these two files: the profile and the file it cites.
  const dir = repo('webshop', {
    'docs/agents/delivery.toml': fs.readFileSync(path.join(ROOT, 'docs/agents/delivery.toml'), 'utf8'),
    'CLAUDE.md': fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8'),
  });
  await profileNow(dir);
  const row = profilesList(projects).repos.find((r) => r.repo === 'webshop');
  assert.equal(row.error, null);
  assert.equal(row.warnings, 0);
  assert.deepEqual(row.warningList, []);
  assert.match(row.source, /docs\/agents\/delivery\.toml$/);
  assert.match(row.text, /^profile .*docs\/agents\/delivery\.toml$/);
});

test('repo keys win individually, local values reach consumers and Rules, and changes invalidate both layers', { skip: py ? false : SKIP }, async () => {
  const { treeSettings, checksOf, profileReference, profileSource } = await import('../src/profile.mjs');
  config.profile.python = py.file;
  const dir = repo('layered', { 'docs/agents/delivery.toml': '[git]\nbase = "main"\n[deliver]\nmerge = "me"\n', 'README.md': 'check here\n' });
  const own = path.join(dir, 'docs/agents/delivery.toml');
  const local = path.join(config.profile.dir, 'layered.toml');
  fs.mkdirSync(config.profile.dir, { recursive: true });
  assert.equal((await profileNow(dir)).origins['git.branch_prefix'], 'default');
  fs.writeFileSync(local, '# source: README.md:1 "check here"\n[git]\nbase = "old"\nbranch_prefix = "ec"\n[checks]\nrun = ["npm test"]\n[deliver]\nmerge = "agent"\nmethod = "squash"\n');
  const p = await profileNow(dir);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.files.local, local);
  assert.equal(p.origins['git.base'], 'repo');
  assert.equal(p.origins['git.branch_prefix'], 'local');
  assert.equal(p.origins['deliver.merge'], 'repo');
  assert.equal(p.origins['monitor.success'], 'default');
  assert.equal(p.config.deliver.merge, 'me');
  assert.equal(p.config.deliver.method, 'squash');
  const tree = treeSettings({ projects, repo: 'layered', slug: 'task', profile: p });
  assert.equal(tree.base, 'main');
  assert.equal(tree.branch, 'ec-task');
  assert.deepEqual(checksOf(dir, 'layered', p).run, ['npm test']);
  assert.equal(profileSource(p, 'checks.run'), local);
  assert.match(profileReference(p), /layered\.toml only for git\.branch_prefix, checks\.run, deliver\.method/);
  const row = profilesList(projects).repos.find((r) => r.repo === 'layered');
  assert.deepEqual(row.values.find((f) => f.key === 'checks.run'), { key: 'checks.run', value: ['npm test'], origin: 'local' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'gone\n');
  assert.match((await profileNow(dir)).warnings[0], /layered.toml/);
  fs.appendFileSync(own, '[checks]\nrun = []\n');
  const overridden = await profileNow(dir);
  assert.deepEqual(checksOf(dir, 'layered', overridden).run, []);
  assert.equal(profileSource(overridden, 'checks.run'), p.files.repo);
  fs.writeFileSync(local, '[git]\nbranch_prefix = ""\n');
  assert.equal((await profileNow(dir)).config.git.branch_prefix, '');
  fs.unlinkSync(local);
  assert.equal((await profileNow(dir)).origins['git.branch_prefix'], 'default');
});

test('a local-only profile works without writing any files to the managed repo', { skip: py ? false : SKIP }, async () => {
  config.profile.python = py.file;
  const dir = repo('vendor', { 'README.md': 'External project' });
  fs.mkdirSync(config.profile.dir, { recursive: true });
  fs.writeFileSync(path.join(config.profile.dir, 'vendor.toml'), '[checks]\nrun = ["make check"]\n');
  const p = await profileNow(dir);
  assert.equal(p.origins['checks.run'], 'local');
  assert.deepEqual(p.config.checks.run, ['make check']);
  assert.equal(fs.existsSync(path.join(dir, 'docs')), false);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

const { basePreview, planOf, worktreeOp, newFeatureOp } = await import('../src/worktree.mjs');

function divergent(name, base = '') {
  config.profile.python = py.file;
  const dir = repo(name, { 'docs/agents/delivery.toml': '[git]\nbranch_prefix = "dev"\n' + base });
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(dir, 'checkout', '-qb', 'side');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'Side work');
  return dir;
}

test('real loader: a prefix alone leaves both creation paths waiting for a choice', { skip: py ? false : SKIP }, async () => {
  const name = 'prefix', dir = divergent(name);
  const existing = path.join(config.vault, 'Plans', name, 'existing.md');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  const note = '# Existing\n\n**Kind:** feature\n';
  fs.writeFileSync(existing, note);
  const preview = await basePreview({ repo: name });
  assert.equal(preview.from, 'defaults');
  assert.equal(preview.base, 'side');
  assert.equal(preview.ahead, 1);
  assert.equal(planOf({ repo: name, slug: 'existing' }).base, 'side');
  const make = base => worktreeOp({ op: 'make', key: 'prefix/existing', base });
  const create = base => newFeatureOp({ repo: name, title: 'Next', base });
  const refs = git(dir, 'show-ref');
  for (const action of [make, create]) await assert.rejects(action(), /Choose the branch/);
  assert.equal(git(dir, 'show-ref'), refs);
  assert.equal(fs.readFileSync(existing, 'utf8'), note);
  assert.equal(fs.existsSync(path.join(path.dirname(existing), 'next.md')), false);
  assert.equal((await make('side')).branch, 'dev-existing');
  assert.equal((await create('origin/main')).worktree.branch, 'dev-next');
  assert.equal(git(dir, 'rev-parse', 'dev-existing'), git(dir, 'rev-parse', 'side'));
  assert.equal(git(dir, 'rev-parse', 'dev-next'), git(dir, 'rev-parse', 'origin/main'));
  assert.equal(git(dir, 'branch', '--show-current'), 'side');
});

for (const base of ['main', 'origin/main']) {
  test('real loader: configured branch wins over a same-name tag for ' + base, { skip: py ? false : SKIP }, async () => {
    const name = base === 'main' ? 'local-tag' : 'remote-tag';
    const dir = divergent(name, `base = "${base}"\n`);
    git(dir, 'tag', base);
    const preview = await basePreview({ repo: name });
    assert.equal(preview.from, 'profile');
    assert.equal(preview.base, base);
    assert.equal(preview.same, true);
    assert.equal(preview.ahead, 0);
    const out = await newFeatureOp({ repo: name, title: 'Next' });
    assert.equal(git(dir, 'rev-parse', out.worktree.branch), git(dir, 'rev-parse', 'refs/heads/main'));
    assert.equal(git(dir, 'branch', '--show-current'), 'side');
  });
}
