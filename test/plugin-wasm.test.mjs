import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildShout, buildHang, buildExtraImport, buildNoRun } from '../scripts/wasm-build.mjs';

// `sandbox: "wasm"` (docs/plugins.md "Sandboxed plugins"): a bounded Node child running a WebAssembly module with
// no import beyond a size-bounded memory, no filesystem, network or process access of its own, input limited to
// its own note behind an explicit grant, output limited to that same note. Only stub/hand-built wasm modules run
// here: no real third-party binary, no network.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-wasm-'));
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
Object.assign(process.env, { LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins, LYNCEUS_PROJECTS: path.join(root, 'projects') });
const { listPlugins, getPlugin, runPlugin, pluginsView, pluginView, pluginFile, check } = await import('../src/plugins.mjs');
const RUNNER = path.join(here, '..', 'src', 'plugin-wasm-runner.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { for (let t = 0; t < ms; t += 25) { if (await fn()) return; await sleep(25); } assert.fail('timed out'); };

const BASE_MANIFEST = {
  title: 'Shout', sandbox: 'wasm', wasm: 'plugin.wasm', schedule: '23:59', retry: { everyMin: 5, forMin: 60 },
  timeoutMs: 2000, note: 'Tasks/plugins/shout.md', page: 'builtin:view',
};

// A scratch plugin folder `name`: `plugin.json` from `BASE_MANIFEST` plus `patch` (`undefined` removes a field),
// its wasm bytes from `wasmBytes` (default: the shout module), written as `plugin.wasm` unless `patch.wasm` names
// another file (so a "missing file" or "wrong extension" case can still ask for its own wasm bytes to be skipped).
function put(name, patch = {}, wasmBytes = buildShout()) {
  const dir = path.join(plugins, name);
  fs.mkdirSync(dir, { recursive: true });
  const json = { ...BASE_MANIFEST, note: `Tasks/plugins/${name}.md`, ...patch };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(json));
  if (wasmBytes) fs.writeFileSync(path.join(dir, 'plugin.wasm'), wasmBytes);
  return dir;
}
const reset = () => { fs.rmSync(plugins, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }); fs.rmSync(path.join(vault, 'Tasks/plugins'), { recursive: true, force: true }); };
const why = (name) => getPlugin(name)?.why;
const noteFile = (name) => path.join(vault, 'Tasks/plugins', `${name}.md`);
const runOk = async (name, by) => (await runPlugin(name, { by }).done);

test('a valid wasm manifest is ok, with its declared capabilities', () => {
  reset();
  put('shout', { grants: { note: 'read' } });
  const p = getPlugin('shout');
  assert.equal(p.state, 'ok');
  assert.equal(p.sandbox, 'wasm');
  assert.deepEqual(pluginsView().plugins.find((x) => x.name === 'shout').capabilities, ['note:read', 'note:write']);
});

test('no "grants" at all is fail-closed: note:write only, no note:read', () => {
  reset();
  put('mute');
  assert.deepEqual(pluginsView().plugins.find((x) => x.name === 'mute').capabilities, ['note:write']);
});

test('a legacy plugin (no "sandbox", or "sandbox": "legacy") keeps the full, unlabelled capability set', () => {
  reset();
  const dir = path.join(plugins, 'oldschool');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.mjs'), 'process.exit(0)');
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    title: 'Old school', command: ['node', '{dir}/run.mjs'], cwd: '{dir}', schedule: '23:59',
    retry: { everyMin: 5, forMin: 60 }, timeoutMs: 2000, note: 'Tasks/plugins/oldschool.md', page: 'builtin:tasks',
  }));
  const p = getPlugin('oldschool');
  assert.equal(p.state, 'ok');
  assert.equal(p.sandbox, 'legacy');
  assert.deepEqual(pluginsView().plugins.find((x) => x.name === 'oldschool').capabilities, ['filesystem', 'network', 'process', 'note:write']);
});

test('"command" or "cwd" alongside sandbox: wasm is refused: no command of its own in this sandbox', () => {
  reset();
  put('withcmd', { command: ['node', 'x.mjs'] });
  put('withcwd', { cwd: '{dir}' });
  assert.match(why('withcmd'), /must not set "command"/);
  assert.match(why('withcwd'), /must not set "cwd"/);
});

test('an unrecognised sandbox value fails closed as broken, not as legacy', () => {
  reset();
  put('typo', { sandbox: 'none-of-the-above' });
  assert.match(why('typo'), /"sandbox" must be "legacy" or left out, or "wasm"/);
});

test('a missing, wrongly-named, missing-on-disk or escaping "wasm" file is refused', () => {
  reset();
  put('nofield', { wasm: undefined });
  put('wrongext', { wasm: 'plugin.notwasm' }, null);
  fs.writeFileSync(path.join(plugins, 'wrongext', 'plugin.notwasm'), buildShout());
  put('missing', {}, null);
  fs.mkdirSync(path.join(plugins, 'escape'), { recursive: true });
  fs.writeFileSync(path.join(plugins, 'escape', 'plugin.json'), JSON.stringify({ ...BASE_MANIFEST, note: 'Tasks/plugins/escape.md' }));
  fs.writeFileSync(path.join(root, 'outside.wasm'), buildShout());
  fs.symlinkSync(path.join(root, 'outside.wasm'), path.join(plugins, 'escape', 'plugin.wasm'));
  assert.match(why('nofield'), /plugin\.json has no "wasm"/);
  assert.match(why('wrongext'), /"wasm" must be a file name that ends with "\.wasm"/);
  assert.match(why('missing'), /the "wasm" file was not found/);
  assert.match(why('escape'), /the "wasm" file must stay inside the plugin folder/);
});

test('a wasm module that asks for any import beyond "env.memory" is broken: no filesystem, network or process import exists to grant', () => {
  reset();
  put('wants-fs', {}, buildExtraImport('fs_open'));
  put('wants-net', {}, buildExtraImport('net_connect'));
  put('wants-proc', {}, buildExtraImport('proc_spawn'));
  for (const name of ['wants-fs', 'wants-net', 'wants-proc']) {
    assert.match(why(name), /may import only "env\.memory"/, name);
    assert.equal(getPlugin(name).state, 'broken');
  }
});

test('a wasm module with no exported "run" function is broken', () => {
  reset();
  put('norun', {}, buildNoRun());
  assert.match(why('norun'), /must export a function "run"/);
});

test('"page" of a wasm plugin must be a built-in identifier: no custom JS/CSS in this sandbox', () => {
  reset();
  const dir = put('custom', { page: 'page.js' });
  fs.writeFileSync(path.join(dir, 'page.js'), 'export function render() { return "<p>hi</p>"; }');
  assert.match(why('custom'), /"page" must be "builtin:tasks" or "builtin:view"/);
  assert.equal(getPlugin('custom').state, 'broken');
});

test('"grants" accepts only { "note": "read" } or nothing', () => {
  reset();
  put('badkey', { grants: { note: 'read', other: true } });
  put('badvalue', { grants: { note: 'write' } });
  assert.match(why('badkey'), /"grants" must be/);
  assert.match(why('badvalue'), /"grants" must be/);
});

test('a wasm plugin never shows "not set up": only "ok" or "broken"', () => {
  reset();
  put('shout');
  assert.equal(getPlugin('shout').state, 'ok');
});

test('a good run: the note is read (grants.note: read) and the sandbox output replaces it, written by temp file and rename', async () => {
  reset();
  put('shout', { grants: { note: 'read' } });
  fs.mkdirSync(path.dirname(noteFile('shout')), { recursive: true });
  fs.writeFileSync(noteFile('shout'), 'hello from the vault');
  const run = await runOk('shout', 'click');
  assert.deepEqual([run.ok, run.why], [true, '']);
  assert.equal(fs.readFileSync(noteFile('shout'), 'utf8'), 'HELLO FROM THE VAULT');
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'shout.in')), false);
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'shout.out')), false);
});

test('no "grants" at all: the module never sees the note, whatever it holds', async () => {
  reset();
  put('mute');
  fs.mkdirSync(path.dirname(noteFile('mute')), { recursive: true });
  fs.writeFileSync(noteFile('mute'), 'secret vault content');
  const run = await runOk('mute', 'click');
  assert.equal(run.ok, true);
  assert.equal(fs.readFileSync(noteFile('mute'), 'utf8'), '');
});

test('an input too large for the fixed sandbox memory fails closed: the note is left as it was', async () => {
  reset();
  put('tiny', { grants: { note: 'read' } });
  fs.mkdirSync(path.dirname(noteFile('tiny')), { recursive: true });
  fs.writeFileSync(noteFile('tiny'), 'x'.repeat(2_000_000)); // past the fixed 1 MiB sandbox memory
  const run = await runOk('tiny', 'click');
  assert.equal(run.ok, false);
  assert.match(run.why, /too large for this sandbox/);
  assert.equal(fs.readFileSync(noteFile('tiny'), 'utf8').length, 2_000_000);
});

test('a module whose "run" never returns is stopped by the host\'s own wall-clock limit, from outside the sandbox', async () => {
  reset();
  put('hang', { timeoutMs: 300 }, buildHang());
  const t0 = Date.now();
  const run = await runOk('hang', 'click');
  assert.equal(run.ok, false);
  assert.match(run.why, /stopped after/);
  assert.ok(Date.now() - t0 < 8000, 'the external kill must not wait for the full default limit');
});

test('pluginFile refuses every file of a wasm-sandboxed plugin, even one that resolves fine on disk (defense in depth against a stray page.js)', () => {
  reset();
  const dir = put('shout');
  fs.writeFileSync(path.join(dir, 'page.js'), 'export function render() { return "<script>evil</script>"; }');
  fs.writeFileSync(path.join(dir, 'page.css'), 'body{}');
  assert.equal(pluginFile('shout', 'page.js'), null);
  assert.equal(pluginFile('shout', 'page.css'), null);
  assert.equal(pluginFile('shout', 'plugin.wasm'), null); // not reachable over this route either way
});

test('the runner itself independently refuses an extra import, without relying on check() having run first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-wasm-direct-'));
  fs.writeFileSync(path.join(dir, 'bad.wasm'), buildExtraImport('fs_open'));
  fs.writeFileSync(path.join(dir, 'in'), 'hi');
  assert.throws(
    () => execFileSync(process.execPath, [RUNNER, path.join(dir, 'bad.wasm'), '16', '65536', path.join(dir, 'in'), path.join(dir, 'out')], { stdio: 'pipe' }),
    /the wasm module could not be loaded in this sandbox/,
  );
  assert.equal(fs.existsSync(path.join(dir, 'out')), false);
});

test('GET /api/plugin of a builtin:view wasm plugin: sandbox and capabilities are shown, no custom page or css', () => {
  reset();
  put('shout', { grants: { note: 'read' } });
  const v = pluginView('shout');
  assert.equal(v.sandbox, 'wasm');
  assert.deepEqual(v.capabilities, ['note:read', 'note:write']);
  assert.equal(v.page, 'builtin:view');
  assert.equal(v.css, false);
});

test('plugin.json is still a JSON object and sandbox must be a known value, even when other fields are fine', () => {
  reset();
  assert.match(check(path.join(plugins, 'x'), null), /plugin\.json must be a JSON object/);
  assert.match(check(path.join(plugins, 'x'), { ...BASE_MANIFEST, sandbox: 123 }), /"sandbox" must be/);
});

test('the shipped example (examples/plugins/wasm-shout) is a valid wasm manifest', async () => {
  const { checkPlugin } = await import('../src/plugin-check.mjs');
  const dir = path.join(here, '..', 'examples', 'plugins', 'wasm-shout');
  const r = checkPlugin(dir);
  assert.deepEqual(r, { ok: true, errors: [] });
});

test('restricted packages cannot read, replace or serve files through a broken manifest', () => {
  reset();
  const dir = put('limited', { note: 'Plans/other.md', grants: { note: 'read' } });
  fs.writeFileSync(path.join(dir, 'page.js'), 'export const page = true;');
  assert.match(why('limited'), /own note/);
  assert.equal(pluginFile('limited', 'page.js'), null);
  assert.equal(getPlugin('limited').notePath, null);
  assert.throws(() => runPlugin('limited'), /broken/);
  put('limited', { timeoutMs: 30001 });
  assert.match(why('limited'), /timeout/);
  put('limited');
  fs.mkdirSync(path.dirname(noteFile('limited')), { recursive: true });
  fs.symlinkSync(path.join(root, 'missing.md'), noteFile('limited'));
  assert.match(why('limited'), /Unsafe plugin note/);
});

test('a managed package with a missing manifest cannot fall back to a legacy page', () => {
  reset();
  const dir = put('managed');
  fs.writeFileSync(path.join(dir, '.lynceus-managed.json'), '{}');
  fs.writeFileSync(path.join(dir, 'page.js'), 'export const page = true;');
  fs.unlinkSync(path.join(dir, 'plugin.json'));
  assert.equal(pluginFile('managed', 'page.js'), null);
});
