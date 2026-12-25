import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `npm run plugin:check` (`src/plugin-check.mjs`): docs/extensions.md step 4. A read-only check of a plugin folder, run
// before it sits in the active plugins folder. No command runs and no note is touched by any case here.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugin-check-'));
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks', 'plugins'), { recursive: true });
Object.assign(process.env, { LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins });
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
