import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// The two commands around the profile detector, through the Python the app picks: `profile:detect` (its proposal must load
// through the real loader with no warning) and `profile:agree`. The rules of the detector: profile-loader/tests/test_detect.py.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-detect-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
Object.assign(process.env, {
  LYNCEUS_CONFIG_LOCAL: path.join(tmp, 'none.json'), LYNCEUS_PROJECTS: path.join(tmp, 'projects'), LYNCEUS_PROFILES: path.join(tmp, 'profiles'),
  LYNCEUS_VAULT: path.join(tmp, 'vault'), LYNCEUS_DATA: path.join(tmp, 'data'), WORKTREE_BRANCH_PREFIX: 'zz',
});
delete process.env.LYNCEUS_PROFILE_CMD;
delete process.env.INIT_CWD;
const { detectForGuide, profileNow, pythonFile, isOld } = await import('../src/profile.mjs');
const interpreter = await pythonFile();
const version = interpreter && spawnSync(interpreter, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], { encoding: 'utf8' });
const skip = !version || version.status !== 0 || isOld(version.stdout.trim().split(' ').map(Number)) ? 'requires Python 3.11+' : false;

const dir = path.join(tmp, 'projects/shop');
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.join(tmp, 'profiles'));
fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Shop\n\nBefore you push, run `ruff check .`.\n\n`main` accepts squash merges only.\n');
git('init', '-q', '-b', 'main');
git('add', '-A');
git('commit', '-q', '-m', 'first');
const run = (script, ...args) => spawnSync(process.execPath, [path.resolve('scripts', script), ...args], { cwd: tmp, encoding: 'utf8' });

test('profile:detect prints a proposal the real loader reads with no warning', { skip }, async () => {
  const r = run('profile-detect.mjs', 'projects/shop');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, run('profile-detect.mjs', dir).stdout, 'the same bytes, also from an absolute path');
  fs.writeFileSync(path.join(tmp, 'profiles/shop.toml'), r.stdout);
  const p = await profileNow(dir);
  assert.equal(p.error, null);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.config.git.base, 'main');
  assert.deepEqual(p.config.checks.run, ['ruff check .']);
  assert.equal(p.config.deliver.method, 'squash');
  assert.equal(git('status', '--porcelain'), '');
  const j = await detectForGuide(dir);
  assert.equal(j.error, null);
  assert.deepEqual(j.keys['checks.run'].source, { file: 'AGENTS.md', line: 3, words: 'Before you push, run `ruff check .`.' });
  assert.ok(j.not_detected.some((m) => m.key === 'monitor.success'));
});

test('profile:detect says why it cannot read a folder', { skip }, async () => {
  assert.equal(run('profile-detect.mjs').status, 1);
  fs.mkdirSync(path.join(tmp, 'plain'));
  const r = run('profile-detect.mjs', 'plain');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no git working tree/);
  assert.match((await detectForGuide(path.join(tmp, 'plain'))).error, /no git working tree/);
});

test('profile:agree compares effective values and fails under --min', { skip }, () => {
  const put = (name, text) => fs.writeFileSync(path.join(tmp, name), text);
  put('a.toml', '[git]\nbase = "main"\n[checks]\nrun = ["x"]\n[deliver]\nmerge = "me"\n');
  put('b.toml', '# another order, the default left out\n[checks]\nrun = ["x"]\n[git]\nbase = "main"\n');
  put('c.toml', '[git]\nbase = "main"\n[checks]\nrun = ["x", "y"]\n');
  put('bad.toml', '[git]\nbogus = 1\n');
  let r = run('profile-agree.mjs', '--min', '1', 'a.toml', 'b.toml');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /agree {3}deliver\.merge/);
  assert.match(r.stdout, /agreement 3\/3 \(100%\)/);
  r = run('profile-agree.mjs', '--min', '0.9', 'a.toml', 'b.toml', 'c.toml');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /DIFFER {2}checks\.run\n +a\.toml: \["x"\]\n +b\.toml: \["x"\]\n +c\.toml: \["x","y"\]/);
  assert.match(r.stdout, /agreement 2\/3 \(67%\)/);
  assert.equal(run('profile-agree.mjs', 'a.toml', 'c.toml').status, 0, 'no --min: only a report');
  assert.equal(run('profile-agree.mjs', 'a.toml').status, 2);
  assert.equal(run('profile-agree.mjs', '--min', '2', 'a.toml', 'c.toml').status, 2);
  assert.match(run('profile-agree.mjs', 'a.toml', 'bad.toml').stderr, /unknown key 'git\.bogus'/);
});

test('scoped CLI and guide show package evidence while explicit repo checks stay effective', { skip }, async () => {
  const sub = path.join(dir, 'shared/pkg');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'pyproject.toml'), '[tool.ruff]\n');
  fs.mkdirSync(path.join(dir, 'docs/agents'), { recursive: true });
  const own = path.join(dir, 'docs/agents/delivery.toml');
  const policy = '[checks]\nrun = ["make check"]\n';
  fs.writeFileSync(own, policy);
  git('add', 'shared', 'docs');
  const cli = run('profile-detect.mjs', '--json', sub);
  assert.equal(cli.status, 0, cli.stderr);
  const detected = JSON.parse(cli.stdout);
  assert.deepEqual(await detectForGuide(sub), { ...detected, error: null });
  assert.match(detected.notes.join('\n'), /shared\/pkg\/pyproject.toml:1, cwd=shared\/pkg/);
  assert.equal(detected.keys['checks.run'], undefined);
  const { profileForGuide, checksOf } = await import('../src/profile.mjs');
  const profile = await profileForGuide(sub);
  assert.equal(profile.origins['checks.run'], 'repo');
  assert.deepEqual(checksOf(dir, 'shop', profile).run, ['make check']);
  assert.equal(fs.readFileSync(own, 'utf8'), policy);
});
