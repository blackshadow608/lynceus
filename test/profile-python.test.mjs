import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The loader runs with a Python 3.11 or newer. An older one gives a profile warning and the defaults, never a block.
// The stub "python" prints the version it is told to for `-c` and, as a loader run, a profile (and logs the run).
// The loader path is the real one in the repo: a Python 3.9 must never be given it.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-profile-python-'));
const projects = path.join(tmp, 'projects');
Object.assign(process.env, { LYNCEUS_PROJECTS: projects, LYNCEUS_VAULT: path.join(tmp, 'vault'), LYNCEUS_DATA: path.join(tmp, 'data') });
delete process.env.LYNCEUS_PROFILE_CMD;
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { config, ROOT } = await import('../src/config.mjs');
const { profileNow, profileLabel, treeSettings, checksOf, PYTHON_OLD } = await import('../src/profile.mjs');

const log = path.join(tmp, 'loader-runs.log');
const stubPython = (name, major, minor) => {
  const file = path.join(tmp, name);
  const profile = JSON.stringify({ source: '/p/web.toml', warnings: [], config: { git: { base: 'main', branch_prefix: 'xx' }, checks: { run: ['make test'] } } });
  fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = "-c" ]; then echo "${major} ${minor}"; exit 0; fi\necho run >> '${log}'\necho '${profile}'\n`, { mode: 0o755 });
  return file;
};
const repo = (name) => { const dir = path.join(projects, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const use = (python) => { config.profile.cmd = null; config.profile.python = python; config.profile.loader = path.join(ROOT, 'profile-loader', 'delivery_config.py'); config.profile.dir = path.join(tmp, 'profiles'); };

test('Python 3.9: the warning "needs Python 3.11 or newer" and the defaults, no error, the loader is not run', async () => {
  use(stubPython('python39', 3, 9));
  assert.equal(fs.existsSync(config.profile.loader), true);
  const dir = repo('old');
  const p = await profileNow(dir);
  assert.equal(PYTHON_OLD, 'needs Python 3.11 or newer');
  assert.deepEqual(p.warnings, [PYTHON_OLD]);
  assert.equal(p.source, null);
  assert.equal(p.error, null);
  assert.equal(profileLabel(p).warnings, 1);
  assert.equal(treeSettings({ projects, repo: 'old', slug: 's' }).from, 'defaults');
  assert.equal(checksOf(dir, 'old').from, 'defaults');
  // The loader is not called: the stub python logs every run that is not a version question.
  assert.equal(fs.existsSync(log), false);
});

test('Python 3.11 and newer: the loader runs and its profile is used', async () => {
  for (const [name, minor] of [['python311', 11], ['python313', 13]]) {
    use(stubPython(name, 3, minor));
    const p = await profileNow(repo(name));
    assert.deepEqual(p.warnings, []);
    assert.equal(p.config.git.branch_prefix, 'xx');
  }
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length, 2);
});

test('the version is asked once per Python, not once per repo', async () => {
  const py = stubPython('python310', 3, 10);
  const counter = path.join(tmp, 'asked.log');
  fs.writeFileSync(py, fs.readFileSync(py, 'utf8').replace('echo "3 10"', `echo ask >> '${counter}'; echo "3 10"`), { mode: 0o755 });
  use(py);
  await Promise.all(['a', 'b', 'c'].map((n) => profileNow(repo(n))));
  assert.equal(fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean).length, 1);
});

test('a Python that is not there: the loader error shows, as before', async () => {
  use(path.join(tmp, 'no-such-python'));
  const p = await profileNow(repo('nopy'));
  assert.match(p.error, /the profile loader failed: .*no-such-python not found/);
  assert.equal(p.source, null);
});
