import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { nameProblem, runningNow } from './plugins.mjs';
import { checkPlugin } from './plugin-check.mjs';

// The plugin manager: preview, install, enable, disable and remove a local plugin from the board. Contract and user guide:
// docs/plugins.md ("Manage plugins on the board"). Reuses the manifest, name and file-safety rules of `src/plugins.mjs`
// and `src/plugin-check.mjs` (`checkPlugin`) — never a second copy of the same rule.
//
// Three places on disk, never two names for one folder:
// - `config.pluginStagingDir`: the explicit local staging source. A person puts a candidate plugin folder here by hand;
//   nothing is fetched. `preview` reads it; `install` copies it.
// - `config.pluginManagedDir`: the manager's own store, `<name>/plugin/` (the installed copy) plus `<name>/manage.json`
//   (source, its signature at install time, when it was installed, when trust was last acknowledged). This is the one
//   record of "this plugin is managed" and it never sits under `data/`: deleting `data/` (a cache, CLAUDE.md) must never
//   bring a disabled plugin back into discovery or forget who installed what.
// - `config.pluginsDir`: the active folder `src/plugins.mjs` discovers. A managed plugin's files live there only while it
//   is enabled, and only as a copy carrying an ownership marker (`.lynceus-managed.json`) — never a link back to the
//   managed store, so the two can change independently and a disabled plugin truly has no file left in the active folder.
// A plugin the user put into the active folder by hand (no marker, or a marker for another name) is "unmanaged": every
// action here refuses to touch it, and a name already taken by one blocks install and enable.

const MARKER = '.lynceus-managed.json';

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isSymlink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const subfolders = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort(); } catch { return []; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

// The name is a folder name, never a path: the same rule `src/plugins.mjs` runs on activation. Every entry point below
// validates it before building a path from it.
function validName(name) {
  const why = nameProblem(name);
  if (why) throw new Error(why);
  return name;
}

// Every entry (file or folder) under `dir`, relative paths, posix-joined. Never follows a symlink into a subfolder: the
// caller decides what a symlink anywhere in the tree means (here, always "refuse the folder outright").
function walk(dir, rel = '') {
  const abs = rel ? path.join(dir, rel) : dir;
  const out = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    out.push({ rel: r, abs: path.join(abs, e.name), entry: e });
    if (e.isDirectory() && !e.isSymbolicLink()) out.push(...walk(dir, r));
  }
  return out;
}

// The relative path of the first symlink anywhere under `dir` (the folder itself included), or null. A candidate with a
// symlink in its own tree is an unsafe path: a link could make a copy, or a later file read, reach outside the folder.
function symlinkIn(dir) {
  if (isSymlink(dir)) return '.';
  const hit = walk(dir).find((e) => e.entry.isSymbolicLink());
  return hit ? hit.rel : null;
}

// A content signature of a folder: every file's relative path, size and modified time, hashed. Unchanged source between
// two looks gives the same signature; any edit (including turning a file into a symlink) changes it. `install` compares
// this against what `preview` showed, so a staging source that changed between the two is never silently installed.
function signatureOf(dir) {
  const parts = walk(dir).filter((e) => !e.entry.isDirectory()).map((e) => {
    const st = fs.lstatSync(e.abs);
    return `${e.rel}:${st.size}:${Math.round(st.mtimeMs)}:${st.isSymbolicLink() ? 'link' : 'file'}`;
  }).sort();
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

function readManifest(dir) { return readJson(path.join(dir, 'plugin.json')); }

// ---- staging --------------------------------------------------------------------------------------

export function stagedNames() { return subfolders(config.pluginStagingDir); }

// A read-only look at one staged candidate: the same validation activation itself runs (`checkPlugin`, shared with
// `npm run plugin:check`), what it is trusted to do (its command, and whether its page is a custom one), its schedule and
// its signature. Never runs the command, never touches a note, never copies a file.
export function previewCandidate(name) {
  const nameWhy = nameProblem(name);
  if (nameWhy) return { name, ok: false, errors: [nameWhy] };
  const dir = path.join(config.pluginStagingDir, name);
  if (!isDir(dir)) return { name, ok: false, errors: ['not found in the staging folder'] };
  const link = symlinkIn(dir);
  if (link) return { name, ok: false, errors: [`an unsafe path: the candidate folder has a symlink (${link})`] };
  const { ok, errors } = checkPlugin(dir);
  const json = readManifest(dir) || {};
  return {
    name, ok, errors, signature: signatureOf(dir),
    title: typeof json.title === 'string' && json.title.trim() ? json.title : name,
    command: Array.isArray(json.command) ? json.command : null,
    cwd: json.cwd ?? null, schedule: json.schedule ?? null, retry: json.retry ?? null, note: json.note ?? null,
    page: json.page ?? null, custom: typeof json.page === 'string' && json.page !== 'builtin:tasks',
  };
}

// ---- managed storage --------------------------------------------------------------------------------------

const managedDir = (name) => path.join(config.pluginManagedDir, name);
const managedPluginDir = (name) => path.join(managedDir(name), 'plugin');
const manageMetaFile = (name) => path.join(managedDir(name), 'manage.json');
const activeDir = (name) => path.join(config.pluginsDir, name);
const markerFile = (dir) => path.join(dir, MARKER);

const readManageMeta = (name) => readJson(manageMetaFile(name));

// Was `activeDir(name)` put there by this manager, for this name? Only then may enable/disable/remove touch it; any other
// folder there — no marker, or a marker for a different name — is a plugin the user installed by hand and is preserved.
function ownsActive(name) {
  const m = readJson(markerFile(activeDir(name)));
  return !!m && m.managedBy === 'lynceus-plugin-manager' && m.name === name;
}

export function managedNames() { return subfolders(config.pluginManagedDir); }

export function managedView(name) {
  const meta = readManageMeta(name);
  if (!meta) return null;
  const dir = managedPluginDir(name);
  const json = readManifest(dir) || {};
  const activePresent = isDir(activeDir(name));
  return {
    name, enabled: activePresent && ownsActive(name), collision: activePresent && !ownsActive(name),
    source: meta.source, sourceSignature: meta.sourceSignature, installedAt: meta.installedAt, trustAcceptedAt: meta.trustAcceptedAt || null,
    title: typeof json.title === 'string' && json.title.trim() ? json.title : name,
    command: Array.isArray(json.command) ? json.command : null,
    cwd: json.cwd ?? null, schedule: json.schedule ?? null, retry: json.retry ?? null, note: json.note ?? null,
    page: json.page ?? null, custom: typeof json.page === 'string' && json.page !== 'builtin:tasks',
    running: !!runningNow(name),
  };
}

export const managedList = () => managedNames().map(managedView).filter(Boolean);

// Every active plugin this manager did not put there: never touched by install, enable, disable or remove.
export function unmanagedActive() {
  let names;
  try { names = fs.readdirSync(config.pluginsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name); }
  catch { return []; }
  return names.filter((n) => !ownsActive(n)).sort();
}

export const managerView = () => ({ staged: stagedNames().map(previewCandidate), managed: managedList(), unmanaged: unmanagedActive() });

// ---- atomic placement --------------------------------------------------------------------------------------

// Builds a new folder at `dest` (which must not exist) in a temporary sibling first, then puts it in place with one
// rename: `dest` either does not exist yet, or is the whole finished folder, never a half-copied one, whatever fails
// midway (a full disk, a process kill). `build(tmp)` fills the temporary folder.
function atomicBuild(parentDir, dest, build) {
  fs.mkdirSync(parentDir, { recursive: true });
  if (fs.existsSync(dest)) throw new Error(`"${path.basename(dest)}" already exists.`);
  const tmp = path.join(parentDir, `.tmp-${path.basename(dest)}-${process.pid}-${Date.now()}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    fs.mkdirSync(tmp, { recursive: true });
    build(tmp);
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// Removes `dir` (which must exist): a rename out of the way first, so the name disappears from a directory listing in
// one step, then the delete of the renamed copy.
function atomicRemove(dir) {
  const tmp = `${dir}.removing-${process.pid}-${Date.now()}`;
  fs.renameSync(dir, tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
}

function ensureConfirm(confirm) { if (confirm !== true) throw new Error('Confirm this action first.'); }

// ---- actions --------------------------------------------------------------------------------------

// Copies the staged candidate into the managed store, disabled: no file reaches the active plugins folder. Refused when
// the candidate fails its own validation, when the staging source changed since the given `signature` (from `preview`),
// when this name is already installed, or when an unmanaged plugin already holds this name in the active folder.
export function install(name, { signature, confirm } = {}) {
  validName(name);
  ensureConfirm(confirm);
  const preview = previewCandidate(name);
  if (!preview.ok) throw new Error(`The staged plugin is not valid: ${preview.errors.join('; ')}`);
  if (typeof signature !== 'string' || signature !== preview.signature)
    throw new Error('The staging source changed since you previewed it. Preview it again before you install.');
  if (managedNames().includes(name)) throw new Error(`"${name}" is already installed by the manager. Remove it first to reinstall.`);
  if (isDir(activeDir(name)) && !ownsActive(name))
    throw new Error(`A plugin named "${name}" already exists in the active plugins folder and was not installed by the manager.`);
  const src = path.join(config.pluginStagingDir, name);
  atomicBuild(config.pluginManagedDir, managedDir(name), (tmp) => {
    fs.cpSync(src, path.join(tmp, 'plugin'), { recursive: true });
    writeJsonAtomic(path.join(tmp, 'manage.json'), { source: src, sourceSignature: signature, installedAt: new Date().toISOString(), trustAcceptedAt: null });
  });
  return managedView(name);
}

// Copies the managed, disabled plugin into the active folder, where `src/plugins.mjs` discovers it: from here its command
// can run on schedule or click, and a custom page's JS can run in the board's own page. Refused with no explicit
// `trustAck`, when it is already installed under a different, unmanaged folder of the same name, or when the managed
// copy itself no longer validates (its folder was edited by hand after install). Enabling an already-enabled plugin is a
// no-op success.
export function enable(name, { trustAck, confirm } = {}) {
  validName(name);
  ensureConfirm(confirm);
  if (trustAck !== true) throw new Error('Acknowledge full trust for its command and any custom page before you enable it.');
  const meta = readManageMeta(name);
  if (!meta) throw new Error(`"${name}" is not installed by the manager.`);
  // Already enabled: a no-op success, checked before validation runs again — the managed copy's note would otherwise
  // "clash" with the active copy of the very same plugin, which is not a clash with itself (`checkPlugin` only knows
  // folders, and the active and managed copies are never the same folder by design).
  if (isDir(activeDir(name))) {
    if (ownsActive(name)) return managedView(name);
    throw new Error(`A plugin named "${name}" already exists in the active plugins folder and was not installed by the manager.`);
  }
  const pdir = managedPluginDir(name);
  const { ok, errors } = checkPlugin(pdir);
  if (!ok) throw new Error(`The installed copy of "${name}" is no longer valid: ${errors.join('; ')}`);
  atomicBuild(config.pluginsDir, activeDir(name), (tmp) => {
    fs.cpSync(pdir, tmp, { recursive: true });
    writeJsonAtomic(markerFile(tmp), { managedBy: 'lynceus-plugin-manager', name });
  });
  writeJsonAtomic(manageMetaFile(name), { ...meta, trustAcceptedAt: new Date().toISOString() });
  return managedView(name);
}

// Removes the plugin's files from the active folder: it stays installed (in the managed store), just no longer
// discovered or run. Refused while its own run is going (`runningNow`, the same lock `src/plugins.mjs` uses), or when the
// active folder was not put there by this manager. Disabling an already-disabled plugin is a no-op success. The plugin's
// note and any `data/plugins/<name>.*` run history are never touched: only its code moves.
export function disable(name, { confirm } = {}) {
  validName(name);
  ensureConfirm(confirm);
  const meta = readManageMeta(name);
  if (!meta) throw new Error(`"${name}" is not installed by the manager.`);
  if (!isDir(activeDir(name))) return managedView(name);
  if (!ownsActive(name)) throw new Error(`The active folder "${name}" was not put there by the manager; remove it by hand if you want to replace it.`);
  if (runningNow(name)) throw new Error(`The plugin "${name}" is running; wait for it to finish before you disable it.`);
  atomicRemove(activeDir(name));
  return managedView(name);
}

// Forgets the plugin entirely: deletes its managed copy. Refused while enabled (disable it first) or while its run is
// going. The vault note it kept and any `data/plugins/<name>.*` cache are left exactly as they were.
export function remove(name, { confirm } = {}) {
  validName(name);
  ensureConfirm(confirm);
  const meta = readManageMeta(name);
  if (!meta) throw new Error(`"${name}" is not installed by the manager.`);
  if (isDir(activeDir(name))) throw new Error(`"${name}" is enabled; disable it first.`);
  if (runningNow(name)) throw new Error(`The plugin "${name}" is running; wait for it to finish before you remove it.`);
  atomicRemove(managedDir(name));
  return { name, removed: true };
}
