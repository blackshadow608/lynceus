import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// `npm run plugin:check` (`src/plugin-check.mjs`): docs/extensions.md step 4. A read-only check of a plugin folder, run
// before it sits in the active plugins folder. No command runs and no note is touched by any case here.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugin-check-'));
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
const sessions = path.join(root, 'sessions'), codexHome = path.join(root, 'codex'), codexSessions = path.join(codexHome, 'sessions');
fs.mkdirSync(path.join(vault, 'Tasks', 'plugins'), { recursive: true });
// A scratch copy of every folder this read-only check must never read or watch for real (docs/testing.md): no real
// `~/.claude/projects` or `~/.codex`, and no real `config.local.json` of the checkout.
const SCRATCH_ENV = {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins,
  LYNCEUS_SESSIONS: sessions, CODEX_HOME: codexHome, LYNCEUS_CODEX_SESSIONS: codexSessions,
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
};
Object.assign(process.env, SCRATCH_ENV);
const { checkPlugin } = await import('../src/plugin-check.mjs');

const BASE = {
  title: 'Candidate',
  command: ['node', '{dir}/run.mjs'],
  cwd: '{dir}',
  schedule: '09:00',
  retry: { everyMin: 5, forMin: 60 },
  timeoutMs: 60000,
  note: 'Tasks/plugins/candidate.md',
  page: 'builtin:tasks',
};

function folder(name, patch = {}, { page } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ ...BASE, ...patch }));
  if (page) fs.writeFileSync(path.join(dir, page), 'export const render = () => "";');
  return dir;
}

before(() => {
  // An active, installed plugin already keeping a note: duplicate-note checks compare against this one.
  const installed = path.join(plugins, 'installed');
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(path.join(installed, 'plugin.json'), JSON.stringify({ ...BASE, title: 'Installed', note: 'Tasks/plugins/shared.md' }));
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('valid builtin:tasks manifest passes with no side effects', () => {
  const dir = folder('ok', { note: 'Tasks/plugins/ok.md' });
  const r = checkPlugin(dir);
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  // Read-only: no note was created, no data file was written, nothing ran.
  assert.equal(fs.existsSync(path.join(vault, 'Tasks/plugins/ok.md')), false);
  assert.equal(fs.existsSync(data), false);
});

test('duplicate note: the folder claims a note an installed plugin already keeps', () => {
  const dir = folder('dup', { note: 'Tasks/plugins/shared.md' });
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /shared\.md.*already kept by the plugin "installed"/);
});

test('re-checking the installed plugin itself is not a clash with itself', () => {
  const r = checkPlugin(path.join(plugins, 'installed'));
  assert.equal(r.ok, true);
});

test('re-checking the installed plugin through a symlink to its folder is not a clash with itself', () => {
  const link = path.join(root, 'installed-link');
  fs.symlinkSync(path.join(plugins, 'installed'), link);
  const r = checkPlugin(link);
  assert.equal(r.ok, true);
});

test('a folder name with an upper-case letter is reported', () => {
  const dir = folder('Bad_Name', { note: 'Tasks/plugins/bad-name.md' });
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /the folder name must be lower-case letters, digits and "-": "Bad_Name"/);
});

test('invalid schedule is reported', () => {
  const dir = folder('bad-schedule', { note: 'Tasks/plugins/bad-schedule.md', schedule: '9:00' });
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /"schedule" must be a time "HH:MM"/);
});

test('missing custom page is reported', () => {
  const dir = folder('missing-page', { note: 'Tasks/plugins/missing-page.md', page: 'page.js' });
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /"page" was not found: page\.js/);
});

test('escaping custom page is reported', () => {
  const dir = folder('escaping-page', { note: 'Tasks/plugins/escaping-page.md', page: '../escape.js' });
  fs.writeFileSync(path.join(root, 'escape.js'), 'export const render = () => "";');
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /"page" must stay inside the plugin folder: \.\.\/escape\.js/);
});

test('a page.js that is a symlink out of the folder is reported as escaping, not as missing', () => {
  const dir = folder('escaping-link', { note: 'Tasks/plugins/escaping-link.md', page: 'page.js' });
  fs.writeFileSync(path.join(root, 'outside.js'), 'export const render = () => "";');
  fs.symlinkSync(path.join(root, 'outside.js'), path.join(dir, 'page.js'));
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /"page" must stay inside the plugin folder: page\.js/);
});

test('a page.js that is a symlink to a non-JS file (its css) is reported as the wrong kind of file, not as missing or escaping', () => {
  const dir = folder('wrong-type', { note: 'Tasks/plugins/wrong-type.md', page: 'page.js' });
  fs.writeFileSync(path.join(dir, 'page.css'), '.x {}');
  fs.symlinkSync('page.css', path.join(dir, 'page.js'));
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /"page" is really a different kind of file: page\.js/);
});

test('"page" naming a .css file directly is reported', () => {
  const dir = folder('css-as-page', { note: 'Tasks/plugins/css-as-page.md', page: 'page.css' });
  fs.writeFileSync(path.join(dir, 'page.css'), '.x {}');
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /"page" must be a \.js file: page\.css/);
});

test('valid custom page passes', () => {
  const dir = folder('custom-page', { note: 'Tasks/plugins/custom-page.md', page: 'page.js' }, { page: 'page.js' });
  const r = checkPlugin(dir);
  assert.equal(r.ok, true);
});

test('not a folder', () => {
  const r = checkPlugin(path.join(root, 'no-such-folder'));
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /is not a folder/);
});

test('plugin.json missing', () => {
  const dir = path.join(root, 'no-manifest');
  fs.mkdirSync(dir, { recursive: true });
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /plugin\.json was not found/);
});

test('plugin.json invalid JSON', () => {
  const dir = path.join(root, 'bad-json');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), '{ not json');
  const r = checkPlugin(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /plugin\.json is not valid JSON/);
});

// ---- the CLI (`npm run plugin:check -- <folder>`): exit status, and no side effect in either case -------------------------

const repoRoot = path.resolve(here, '..');
const run = (dir) => execFileSync(process.execPath, [path.join(repoRoot, 'scripts/plugin-check.mjs'), dir], {
  cwd: repoRoot,
  env: { ...process.env, ...SCRATCH_ENV },
  stdio: 'pipe',
});

test('CLI: a clean folder exits 0 and prints "ok", with no side effect', () => {
  const dir = folder('cli-ok', { note: 'Tasks/plugins/cli-ok.md' });
  const out = run(dir).toString();
  assert.match(out, /: ok\s*$/);
  assert.equal(fs.existsSync(path.join(vault, 'Tasks/plugins/cli-ok.md')), false);
  assert.equal(fs.existsSync(data), false);
});

test('CLI: a relative folder argument resolves against INIT_CWD (the shell\'s folder), not the package root', () => {
  // `npm run` sets the process cwd to the package root (`repoRoot` here); `INIT_CWD` is the folder `npm` was called from.
  const dir = folder('cli-relative', { note: 'Tasks/plugins/cli-relative.md' });
  const out = execFileSync(process.execPath, [path.join(repoRoot, 'scripts/plugin-check.mjs'), path.basename(dir)], {
    cwd: repoRoot,
    env: { ...process.env, ...SCRATCH_ENV, INIT_CWD: path.dirname(dir) },
    stdio: 'pipe',
  }).toString();
  assert.match(out, /: ok\s*$/);
});

test('CLI: a bad folder exits non-zero and lists each problem on stderr, with no side effect', () => {
  const dir = folder('cli-bad', { note: 'Tasks/plugins/cli-bad.md', schedule: '9:00' });
  let err;
  assert.throws(() => run(dir), (e) => { err = e; return true; });
  assert.equal(err.status, 1);
  assert.match(err.stderr.toString(), /"schedule" must be a time "HH:MM"/);
  assert.equal(fs.existsSync(path.join(vault, 'Tasks/plugins/cli-bad.md')), false);
  assert.equal(fs.existsSync(data), false);
});

test('CLI: no folder argument exits non-zero with a usage line', () => {
  let err;
  assert.throws(() => execFileSync(process.execPath, [path.join(repoRoot, 'scripts/plugin-check.mjs')], { cwd: repoRoot, env: process.env, stdio: 'pipe' }), (e) => { err = e; return true; });
  assert.equal(err.status, 1);
  assert.match(err.stderr.toString(), /Usage: npm run plugin:check -- <folder>/);
});
