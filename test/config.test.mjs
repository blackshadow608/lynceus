import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The settings module: `config.default.json` + `config.local.json`, then the LYNCEUS_* variables. Temp files only.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-config-'));
const { buildConfig, mergeSettings, DEFAULT_TICKET_KEY } = await import('../src/config.mjs');
const home = os.homedir();

const dirWith = (name, defaults, local) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.default.json'), JSON.stringify(defaults));
  if (local) fs.writeFileSync(path.join(dir, 'config.local.json'), JSON.stringify(local));
  return dir;
};
const D = { port: 4777, claudeProjects: '~/.claude/projects', summaryModel: 'haiku', profile: { python: 'python3' }, worktreeSetup: { app: 'make', lib: 'npm i' } };

test('merge: local over default, key by key; an object key merges one level deep', () => {
  const m = mergeSettings(D, { port: 5000, profile: { loader: '/x/l.py' }, worktreeSetup: { lib: 'npm ci' } });
  assert.equal(m.port, 5000);
  assert.equal(m.summaryModel, 'haiku');
  assert.deepEqual(m.profile, { python: 'python3', loader: '/x/l.py' });
  assert.deepEqual(m.worktreeSetup, { app: 'make', lib: 'npm ci' });
  // one level only: a nested object of an object key is replaced whole
  assert.deepEqual(mergeSettings({ o: { a: { x: 1, y: 2 } } }, { o: { a: { x: 9 } } }).o.a, { x: 9 });
});

test('a missing config.local.json is not an error: the defaults hold', () => {
  const dir0 = dirWith('nolocal', D);
  const c = buildConfig({ dir: dir0, env: {} });
  assert.equal(c.port, 4777);
  assert.equal(c.claudeProjects, path.join(home, '.claude/projects'));
  assert.equal(c.summaryModel, 'haiku');
  // The shipped defaults hold no python key: the tool picks one. The loader and the profiles folder are in the repo.
  assert.equal(buildConfig({ dir: dirWith('nopy', { port: 1 }), env: {} }).profile.python, null);
  assert.equal(c.profile.python, 'python3'); // from the test's own default file `D`
  assert.equal(c.profile.dir, path.join(dir0, 'profiles'));
  assert.equal(c.profile.loader, path.join(dir0, 'profile-loader', 'delivery_config.py'));
});

test('local over default; the environment over both', () => {
  const dir = dirWith('both', D, { port: 5000, summaryModel: 'sonnet', vault: '~/Notes' });
  const c = buildConfig({ dir, env: {} });
  assert.equal(c.port, 5000);
  assert.equal(c.summaryModel, 'sonnet');
  assert.equal(c.vault, path.join(home, 'Notes'));
  assert.equal(c.vaultName, 'Notes');
  const e = buildConfig({ dir, env: { LYNCEUS_PORT: '6000', LYNCEUS_VAULT: '/tmp/v/Other', LYNCEUS_SESSIONS: '/tmp/s' } });
  assert.equal(e.port, 6000);
  assert.equal(e.vault, '/tmp/v/Other');
  assert.equal(e.vaultName, 'Other');
  assert.equal(e.claudeProjects, '/tmp/s');
});

test('LYNCEUS_CONFIG_LOCAL names another local file', () => {
  const dir = dirWith('other', D, { port: 5000 });
  const file = path.join(tmp, 'elsewhere.json');
  fs.writeFileSync(file, JSON.stringify({ port: 5100 }));
  assert.equal(buildConfig({ dir, env: { LYNCEUS_CONFIG_LOCAL: file } }).port, 5100);
  assert.equal(buildConfig({ dir, env: { LYNCEUS_CONFIG_LOCAL: path.join(tmp, 'none.json') } }).port, 4777);
});

test('an unknown key is ignored', () => {
  const c = buildConfig({ dir: dirWith('unknown', D, { colour: 'red', profile: { nonsense: 1 } }), env: {} });
  assert.equal(c.colour, undefined);
  assert.equal(c.port, 4777);
});

test('no vault: the module loads, vault and vaultName are null, there is no editor', () => {
  const c = buildConfig({ dir: dirWith('novault', D), env: {} });
  assert.equal(c.vault, null);
  assert.equal(c.vaultName, null);
  assert.equal(c.editor, null);
  assert.equal(buildConfig({ dir: dirWith('empty', D, { vault: '' }), env: {} }).vault, null);
});

test('projectsDir and pluginsDir: the local key (~/ expanded), the variable over it, the defaults with neither', () => {
  const none = buildConfig({ dir: dirWith('dirs0', D), env: {} });
  assert.equal(none.projectsDir, path.join(home, 'projects'));
  assert.equal(none.pluginsDir, path.resolve('plugins'));
  const dir = dirWith('dirs1', D, { projectsDir: '~/code', pluginsDir: '~/my-plugins' });
  const local = buildConfig({ dir, env: {} });
  assert.equal(local.projectsDir, path.join(home, 'code'));
  assert.equal(local.pluginsDir, path.join(home, 'my-plugins'));
  const env = buildConfig({ dir, env: { LYNCEUS_PROJECTS: '/tmp/p', LYNCEUS_PLUGINS: '/tmp/pl' } });
  assert.equal(env.projectsDir, '/tmp/p');
  assert.equal(env.pluginsDir, '/tmp/pl');
});

test('the shipped defaults: no personal value', () => {
  const file = path.resolve('config.default.json');
  const text = fs.readFileSync(file, 'utf8');
  const d = JSON.parse(text);
  assert.equal(d.vault, undefined);
  assert.equal(d.editor, undefined);
  assert.equal(d.jira, undefined);
  assert.equal(d.profile, undefined);
  assert.equal(d.projectsDir, '~/projects');
  assert.equal(d.branchPrefix, '');
  assert.ok(d.ticketKey);
  assert.doesNotMatch(text, /\/Users\/|\/home\/|\/opt\/|~\/Documents|\.local|\.com|\.net/);
  assert.match(fs.readFileSync('.gitignore', 'utf8'), /^config\.local\.json$/m);
});

test('branchPrefix and ticketKey: the local file sets them; a bad ticketKey falls back to the default with a warning', () => {
  const dir = dirWith('keys', D, { branchPrefix: 'dev', ticketKey: '[a-z]+_\\d{3}', ticketKeyExample: 'proj_123' });
  const c = buildConfig({ dir, env: {} });
  assert.deepEqual([c.branchPrefix, c.ticketKey, c.ticketKeyExample], ['dev', '[a-z]+_\\d{3}', 'proj_123']);
  const none = buildConfig({ dir: dirWith('keys-none', D), env: {} });
  assert.deepEqual([none.branchPrefix, none.ticketKey, none.ticketKeyExample], ['', DEFAULT_TICKET_KEY, 'ABC-123']);
  const warn = console.warn;
  const seen = [];
  console.warn = (t) => seen.push(t);
  try {
    assert.equal(buildConfig({ dir: dirWith('keys-bad', D, { ticketKey: '[A-Z' }), env: {} }).ticketKey, DEFAULT_TICKET_KEY);
  } finally { console.warn = warn; }
  assert.match(seen.join(), /ticketKey "\[A-Z" is not a regular expression/);
});

test('rulesEntries: a list of name + file, ~/ expanded, bad items dropped; default none', () => {
  const none = buildConfig({ dir: dirWith('re0', D), env: {} });
  assert.deepEqual(none.rulesEntries, []);
  const dir = dirWith('re1', D, { rulesEntries: [{ name: 'A', file: '~/a.md' }, { name: 'B' }, { file: '/x' }, 'junk'] });
  assert.deepEqual(buildConfig({ dir, env: {} }).rulesEntries, [{ name: 'A', file: path.join(os.homedir(), 'a.md') }]);
});
