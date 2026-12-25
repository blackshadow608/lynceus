import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The plugin manager (`src/plugin-manager.mjs`) run in the test process on scratch folders: staging, managed storage and
// the active plugins folder. No command ever runs here (install/enable never execute `plugin.json`'s `command`); the one
// real run simulated is a lock file, to check the "running" refusal without starting anything. Routes: `test/plugin-manager-routes.test.mjs`.
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'plugins', 'stub');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugin-manager-'));
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
const staging = path.join(root, 'staging'), managed = path.join(root, 'managed');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins, LYNCEUS_PLUGIN_STAGING: staging, LYNCEUS_PLUGIN_MANAGED: managed,
  LYNCEUS_PROJECTS: path.join(root, 'projects'),
});
const pm = await import('../src/plugin-manager.mjs');
const { getPlugin } = await import('../src/plugins.mjs');

// A scratch candidate under `staging/<name>`, a copy of the stub fixture with `patch` over its plugin.json.
function candidate(name, patch = {}) {
  const dir = path.join(staging, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'stub.mjs'), path.join(dir, 'stub.mjs'));
  if (patch.page !== undefined ? patch.page !== 'builtin:tasks' : true) {
    fs.copyFileSync(path.join(FIXTURE, 'page.js'), path.join(dir, 'page.js'));
    fs.copyFileSync(path.join(FIXTURE, 'page.css'), path.join(dir, 'page.css'));
  }
  const json = { ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plugin.json'), 'utf8')), note: `Tasks/plugins/${name}.md`, ...patch };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(json));
  return dir;
}

// A plugin put straight into the active folder, as if by hand: never through the manager.
function handInstalled(name) {
  const dir = path.join(plugins, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'stub.mjs'), path.join(dir, 'stub.mjs'));
  const json = { ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plugin.json'), 'utf8')), note: `Tasks/plugins/${name}.md`, page: 'builtin:tasks' };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(json));
  return dir;
}

function reset() {
  for (const d of [plugins, staging, managed, data]) fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(path.join(vault, 'Tasks/plugins'), { recursive: true, force: true });
}

before(reset);

test('no staging or managed folder: nothing staged, nothing managed, nothing unmanaged', () => {
  reset();
  assert.deepEqual(pm.stagedNames(), []);
  assert.deepEqual(pm.managedNames(), []);
  assert.deepEqual(pm.unmanagedActive(), []);
  assert.deepEqual(pm.managerView(), { staged: [], managed: [], unmanaged: [] });
});

test('preview of a good candidate: valid, shows trust (custom page) and schedule, a stable signature that changes with an edit', () => {
  reset();
  candidate('demo');
  const a = pm.previewCandidate('demo');
  assert.equal(a.ok, true);
  assert.deepEqual(a.errors, []);
  assert.equal(a.custom, true);
  assert.equal(a.schedule, '23:59');
  assert.equal(a.note, 'Tasks/plugins/demo.md');
  assert.deepEqual(a.command, ['node', '{dir}/stub.mjs', '--note', '{note}', '--out', '{out}']);
  const b = pm.previewCandidate('demo');
  assert.equal(a.signature, b.signature);
  fs.writeFileSync(path.join(staging, 'demo', 'stub.mjs'), '// changed\n');
  const c = pm.previewCandidate('demo');
  assert.notEqual(a.signature, c.signature);
});

test('preview of builtin:tasks: not custom', () => {
  reset();
  candidate('builtin', { page: 'builtin:tasks' });
  const a = pm.previewCandidate('builtin');
  assert.equal(a.ok, true);
  assert.equal(a.custom, false);
});

test('preview of a broken candidate: the same manifest rule as activation, never installed', () => {
  reset();
  const dir = candidate('bad');
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  delete json.schedule;
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(json));
  const a = pm.previewCandidate('bad');
  assert.equal(a.ok, false);
  assert.match(a.errors[0], /schedule/);
});

test('preview of a candidate with an unsafe path (a symlink anywhere inside it) is refused outright', () => {
  reset();
  const dir = candidate('evil');
  fs.symlinkSync(os.tmpdir(), path.join(dir, 'escape'));
  const a = pm.previewCandidate('evil');
  assert.equal(a.ok, false);
  assert.match(a.errors[0], /unsafe path/);
});

test('a bad folder name is refused with no filesystem look', () => {
  const a = pm.previewCandidate('../etc');
  assert.equal(a.ok, false);
  assert.match(a.errors[0], /lower-case/);
});

test('install requires confirm, rejects a changed staging source, and copies the candidate disabled (no active folder)', () => {
  reset();
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  assert.throws(() => pm.install('demo', { signature: preview.signature, confirm: false }), /Confirm/);
  assert.throws(() => pm.install('demo', { signature: 'not-the-real-one', confirm: true }), /changed/);
  const installed = pm.install('demo', { signature: preview.signature, confirm: true });
  assert.equal(installed.enabled, false);
  assert.equal(installed.title, 'Stub plugin');
  assert.equal(fs.existsSync(path.join(plugins, 'demo')), false);
  assert.deepEqual(pm.managedNames(), ['demo']);
  assert.equal(getPlugin('demo'), null);
  // A second install of the same name is refused: remove it first to reinstall.
  assert.throws(() => pm.install('demo', { signature: preview.signature, confirm: true }), /already installed/);
});

test('install is refused when the name already exists in the active folder and was not installed by the manager', () => {
  reset();
  const before = fs.readFileSync(handInstalled('taken') + '/plugin.json', 'utf8');
  // A different note, so this is purely a folder-name collision: `checkPlugin`'s own note-clash rule must not be the one firing.
  candidate('taken', { note: 'Tasks/plugins/taken-candidate.md' });
  const preview = pm.previewCandidate('taken');
  assert.equal(preview.ok, true);
  assert.throws(() => pm.install('taken', { signature: preview.signature, confirm: true }), /not installed by the manager/);
  assert.deepEqual(pm.managedNames(), []);
  assert.equal(fs.readFileSync(path.join(plugins, 'taken', 'plugin.json'), 'utf8'), before);
});

test('enable requires trustAck and confirm, copies the managed plugin into the active folder with its ownership marker, and discovery finds it', () => {
  reset();
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  pm.install('demo', { signature: preview.signature, confirm: true });
  assert.throws(() => pm.enable('demo', { confirm: true }), /trust/);
  assert.throws(() => pm.enable('demo', { trustAck: true, confirm: false }), /Confirm/);
  const enabled = pm.enable('demo', { trustAck: true, confirm: true });
  assert.equal(enabled.enabled, true);
  assert.equal(fs.existsSync(path.join(plugins, 'demo', 'plugin.json')), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugins, 'demo', '.lynceus-managed.json'), 'utf8')), { managedBy: 'lynceus-plugin-manager', name: 'demo' });
  assert.equal(getPlugin('demo')?.state, 'ok');
  // Enabling again is a no-op success, not a false "note already kept by demo" clash with its own active copy.
  assert.equal(pm.enable('demo', { trustAck: true, confirm: true }).enabled, true);
});

test('enable is refused when the name already exists in the active folder and was not installed by the manager', () => {
  reset();
  // Install while the name is free, then let an unmanaged plugin of the same name take the active folder before enabling.
  candidate('taken2');
  const preview = pm.previewCandidate('taken2');
  pm.install('taken2', { signature: preview.signature, confirm: true });
  const before = fs.readFileSync(handInstalled('taken2') + '/plugin.json', 'utf8');
  assert.throws(() => pm.enable('taken2', { trustAck: true, confirm: true }), /not installed by the manager/);
  assert.equal(fs.readFileSync(path.join(plugins, 'taken2', 'plugin.json'), 'utf8'), before);
});

test('disable refuses a running plugin, then removes its active files; disabling again is a no-op success', () => {
  reset();
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  pm.install('demo', { signature: preview.signature, confirm: true });
  pm.enable('demo', { trustAck: true, confirm: true });
  fs.mkdirSync(path.join(data, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(data, 'plugins', 'demo.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now(), limitMs: 600_000, by: 'click' }));
  assert.throws(() => pm.disable('demo', { confirm: true }), /running/);
  fs.rmSync(path.join(data, 'plugins', 'demo.lock'));
  const disabled = pm.disable('demo', { confirm: true });
  assert.equal(disabled.enabled, false);
  assert.equal(fs.existsSync(path.join(plugins, 'demo')), false);
  assert.equal(getPlugin('demo'), null);
  assert.equal(pm.disable('demo', { confirm: true }).enabled, false);
});

test('disable refuses to touch an active folder it does not own, even under a managed name', () => {
  reset();
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  pm.install('demo', { signature: preview.signature, confirm: true });
  pm.enable('demo', { trustAck: true, confirm: true });
  // Replace the marker as if someone else's folder landed here after the manager's own copy was removed by hand.
  fs.writeFileSync(path.join(plugins, 'demo', '.lynceus-managed.json'), JSON.stringify({ managedBy: 'someone-else', name: 'demo' }));
  assert.throws(() => pm.disable('demo', { confirm: true }), /not put there by the manager/);
  assert.equal(fs.existsSync(path.join(plugins, 'demo')), true);
});

test('remove refuses while enabled, then forgets the plugin; the vault note and data cache are untouched', () => {
  reset();
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  pm.install('demo', { signature: preview.signature, confirm: true });
  pm.enable('demo', { trustAck: true, confirm: true });
  assert.throws(() => pm.remove('demo', { confirm: true }), /enabled/);
  pm.disable('demo', { confirm: true });
  fs.mkdirSync(path.join(vault, 'Tasks/plugins'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Tasks/plugins/demo.md'), '# kept note\n');
  fs.mkdirSync(path.join(data, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(data, 'plugins', 'demo.json'), '{"runs":[]}');
  const removed = pm.remove('demo', { confirm: true });
  assert.deepEqual(removed, { name: 'demo', removed: true });
  assert.equal(fs.existsSync(path.join(managed, 'demo')), false);
  assert.equal(fs.readFileSync(path.join(vault, 'Tasks/plugins/demo.md'), 'utf8'), '# kept note\n');
  assert.equal(fs.readFileSync(path.join(data, 'plugins', 'demo.json'), 'utf8'), '{"runs":[]}');
});

test('unmanagedActive lists a hand-installed plugin and excludes a managed, enabled one', () => {
  reset();
  handInstalled('hand');
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  pm.install('demo', { signature: preview.signature, confirm: true });
  pm.enable('demo', { trustAck: true, confirm: true });
  assert.deepEqual(pm.unmanagedActive(), ['hand']);
});

test('managerView aggregates staged, managed and unmanaged plugins together', () => {
  reset();
  handInstalled('hand');
  candidate('demo');
  const preview = pm.previewCandidate('demo');
  pm.install('demo', { signature: preview.signature, confirm: true });
  candidate('fresh');
  const view = pm.managerView();
  assert.deepEqual(view.staged.map((s) => s.name), ['fresh']);
  assert.deepEqual(view.managed.map((m) => m.name), ['demo']);
  assert.equal(view.managed[0].enabled, false);
  assert.deepEqual(view.unmanaged, ['hand']);
});

test('approval follows bytes through install and enable, even at unchanged size and mtime', () => {
  reset();
  candidate('demo');
  const file = path.join(staging, 'demo', 'stub.mjs');
  fs.writeFileSync(file, 'original');
  const when = new Date('2026-01-02T00:00:00Z');
  fs.utimesSync(file, when, when);
  const { signature } = pm.previewCandidate('demo');
  fs.writeFileSync(file, 'modified');
  fs.utimesSync(file, when, when);
  assert.throws(() => pm.install('demo', { signature, confirm: true }), /changed/);
  fs.writeFileSync(file, 'original');
  pm.install('demo', { signature, confirm: true });
  fs.writeFileSync(path.join(managed, 'demo', 'plugin', 'stub.mjs'), 'modified');
  assert.throws(() => pm.enable('demo', { trustAck: true, confirm: true }), /changed/);
  assert.equal(fs.existsSync(path.join(plugins, 'demo')), false);
});

test('the manager retains restricted permissions and checks the logical plugin name on enable', async () => {
  reset();
  const { buildShout } = await import('../scripts/wasm-build.mjs');
  const dir = candidate('limited', { command: undefined, cwd: undefined, timeoutMs: 2000,
    sandbox: 'wasm', wasm: 'run.wasm', page: 'builtin:view', grants: { note: 'read' } });
  fs.writeFileSync(path.join(dir, 'run.wasm'), buildShout());
  const preview = pm.previewCandidate('limited');
  assert.equal(preview.ok, true, preview.errors.join(', '));
  assert.deepEqual(preview.capabilities, ['note:read', 'note:write']);
  assert.equal(preview.custom, false);
  const { signature } = preview;
  pm.install('limited', { signature, confirm: true });
  assert.throws(() => pm.enable('limited', { signature: 'stale', confirm: true, trustAck: true }), /changed/);
  const enabled = pm.enable('limited', { signature, confirm: true, trustAck: true });
  assert.equal(enabled.sandbox, 'wasm');
  assert.equal(getPlugin('limited').state, 'ok');
});
