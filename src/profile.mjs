// A repo's profile (`docs/profiles.md`): the `delivery.toml` of the repo (`docs/agents/delivery.toml`),
// then missing keys from `<repo>.toml` in the profiles folder (`profile.dir`). Lynceus has no TOML parser (zero dependencies):
// the loader of this repo (`profile-loader/delivery_config.py`) reads it and prints JSON, run with a Python >= 3.11
// (`profile.python` in config.local.json, else the first one on the PATH; an old system python3 has no `tomllib`).
// `LYNCEUS_PROFILE_CMD` replaces the command in tests.
// A repo with no profile, or a loader that fails, gets the old settings: `worktreeSetup` in config.local.json
// and `checks` in workflow.json. The loader's error is shown; it never blocks.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config, workflow, ROOT, resolveExecutable } from './config.mjs';

const OWN = path.join('docs', 'agents', 'delivery.toml');
const TIMEOUT = 15_000;

// The folder of `<repo>.toml` for keys the repo leaves out: `profile.dir`.
export const profilesDir = () => config.profile.dir;

// No `file` in the answer: the Python is picked by `pythonFile` (`profile.python`, else the PATH).
function command(dir) {
  const env = { ...process.env };
  delete env.DELIVERY_CONFIG;
  if (config.profile.dir) env.DELIVERY_PROFILES = config.profile.dir;
  if (config.profile.cmd) return { file: config.profile.cmd, args: ['--json', dir], env };
  if (!config.profile.loader) return { error: 'config.local.json has no profile.loader' };
  return { args: [config.profile.loader, '--json', dir], env };
}

// The loader needs `tomllib` (Python 3.11). The version is asked once per Python (and per file time of it).
export const MIN_PYTHON = [3, 11];
export const PYTHON_OLD = `needs Python ${MIN_PYTHON.join('.')} or newer`;
// With no `profile.python`: the first of these on the PATH that is new enough, else `python3` (its version warning shows).
export const PYTHON_CANDIDATES = ['python3.14', 'python3.13', 'python3.12', 'python3.11', 'python3'];
export const isOld = ([major, minor]) => major < MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor < MIN_PYTHON[1]);
const versions = new Map();
// `[major, minor]`, or null when the file is not found or does not run (the loader call then shows that error itself).
function pythonVersion(file) {
  const key = `${file}|${mtime(file)}`;
  if (!versions.has(key)) {
    versions.set(key, new Promise((resolve) => execFile(file, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], { encoding: 'utf8', timeout: 5000 }, (e, out) => {
      const v = e ? [] : String(out).trim().split(/\s+/).map(Number);
      resolve(v.length === 2 && v.every(Number.isInteger) ? v : null);
    })));
  }
  return versions.get(key);
}
const pythonTooOld = async (file) => { const v = await pythonVersion(file); return !!v && isOld(v); };
// Warming unrelated profiles can run before readiness. Never probe an
// interpreter supplied by a managed checkout, even through an absolute link.
function pythonError() {
  const name = config.profile.python;
  if (name && !resolveExecutable(name)) return 'the profile loader failed: ' + name + ' not found';
  return 'Choose a Python interpreter outside the projects folder.';
}
export async function pythonFile() {
  let projects = config.projectsDir;
  try { projects = fs.realpathSync.native(projects); } catch { /* no projects yet */ }
  const pinned = config.profile.python;
  for (const name of pinned ? [pinned] : PYTHON_CANDIDATES) {
    const candidate = resolveExecutable(name, projects, { allowLocal: false });
    if (!candidate || path.resolve(candidate.file).startsWith(path.resolve(config.projectsDir) + path.sep)) continue;
    if (pinned || name === 'python3') return candidate.file;
    const version = await pythonVersion(candidate.file);
    if (version && !isOld(version)) return candidate.file;
  }
  return null;
}

const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
// Include names and individual times: the newest unrelated file can hide an edit.
function folderStamp(dir) {
  try { return fs.readdirSync(dir).sort().map((n) => [n, mtime(path.join(dir, n))]); }
  catch { return []; }
}
// The repo files a profile cites (`# source: <file>:<line> "<words>"`, the loader's check of a stale profile). Their
// times are part of the stamp: a repo rule that moves after the start shows its warning, and a fixed one loses it.
const SOURCE_RE = /^\s*#\s*source:\s*(\S+?):\d+(?:-\d+)?\s+".*"\s*$/;
const citedLists = new Map(); // profile file -> { at: its file time, files }
function citedFiles(source) {
  const at = mtime(source);
  const hit = citedLists.get(source);
  if (hit && hit.at === at) return hit.files;
  let files = [];
  try { files = fs.readFileSync(source, 'utf8').split('\n').map((l) => SOURCE_RE.exec(l)?.[1]).filter(Boolean); } catch { /* not a text file */ }
  citedLists.set(source, { at, files });
  return files;
}
// The folder the loader reads the cited files from: the first folder up from `dir` that has `.git`, else `dir`.
function repoRoot(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return path.resolve(dir);
  }
}
// What can change the answer: the loader, the profile file it named, the repo files that file cites, the repo's
// own file, and the profiles folder.
function stampOf(dir, profile) {
  const root = repoRoot(dir);
  const files = new Set([profile.source, ...Object.values(profile.files || {})].filter(Boolean));
  return JSON.stringify([
    mtime(config.profile.cmd || config.profile.loader), mtime(config.profile.python),
    mtime(path.join(root, OWN)), folderStamp(profilesDir()),
    ...Array.from(files, (file) => [mtime(file), ...citedFiles(file).map((f) => mtime(path.join(root, f)))]),
  ]);
}

function parse(out) {
  let j;
  try { j = JSON.parse(out); } catch { return { source: null, warnings: [], config: null, error: 'the profile loader printed no JSON' }; }
  if (!j || typeof j !== 'object' || !('config' in j)) return { source: null, warnings: [], config: null, error: 'the profile loader printed JSON without "config"' };
  return { source: j.source || null, files: j.files || {}, origins: j.origins || {}, warnings: Array.isArray(j.warnings) ? j.warnings.map(String) : [], config: j.config || null, error: null };
}

const failed = (e, file) => {
  const err = String(e.stderr || '').trim().split('\n').filter(Boolean).pop();
  const why = err || (e.code === 'ENOENT' ? `${file} not found` : e.killed ? 'time limit' : e.message);
  return { source: null, warnings: [], config: null, error: `the profile loader failed: ${String(why).slice(0, 300)}` };
};

// One answer per folder, kept until a file it depends on changes.
const cache = new Map();
const inflight = new Map(); // dir -> the read that runs now (one per folder)
const followers = [];
// What a page gets while the loader has not answered yet.
const READING = { source: null, warnings: [], config: null, error: null, reading: true };

// A page asks `onProfile` to be told when an answer is new or changed (the server tells the pages).
export const onProfile = (fn) => followers.push(fn);

// Preview is independent of inflight reads, cache stamps, source quotations and board followers.
// A custom loader may perform arbitrary work. Never substitute the bundled profile for it.
export function profileSnapshot(dir) {
  if (config.profile.cmd || config.profile.loader !== path.join(ROOT, 'profile-loader', 'delivery_config.py'))
    return { config: null, error: 'custom loader' };
  return loadProfile(dir, true);
}

function loadProfile(dir, snapshot = false) {
  const cmd = command(dir);
  if (snapshot) cmd.args = ['-I', '-B', config.profile.loader, '--json', '--snapshot', dir];
  return new Promise((resolve) => {
    if (cmd.error) return resolve({ source: null, warnings: [], config: null, error: cmd.error });
    (async () => {
      const file = cmd.file || await pythonFile();
      if (!file) return resolve({ source: null, warnings: [], config: null, error: pythonError() });
      if (!cmd.file && await pythonTooOld(file)) return resolve({ source: null, warnings: [PYTHON_OLD], config: null, error: null });
      execFile(file, cmd.args, { env: cmd.env, timeout: TIMEOUT, encoding: 'utf8', maxBuffer: 4e6 },
        (e, out, err) => resolve(e ? failed({ ...e, stderr: err }, file) : parse(String(out))));
    })();
  });
}

// Run the loader once for `dir`, in the background, never blocking the server. Resolves with the answer.
function read(dir) {
  const was = inflight.get(dir);
  if (was) return was;
  const job = loadProfile(dir).then((value) => {
    cache.set(dir, { stamp: stampOf(dir, value), value });
    // Even an identical answer ends the reading state and can unblock a workflow.
    for (const fn of followers) { try { fn(); } catch (e) { console.error(e.message); } }
    return value;
  }).finally(() => inflight.delete(dir));
  inflight.set(dir, job);
  return job;
}

const fresh = (dir) => { const hit = cache.get(dir); return hit && hit.stamp === stampOf(dir, hit.value) ? hit.value : null; };

// A built-in workflow can report a pending read without starting one.
export const profileReading = (dir) => inflight.has(dir);

// The profile of the repo of `dir` for a page: `{ source, warnings, config, error }`. Never waits. A missing or
// changed answer starts one background read. Keep previous fields for display, flagged as reading
// until the loader answers. `source` is null for "no profile: defaults" and for a failed loader
// (`error` then says why).
export function profileOf(dir) {
  const hit = fresh(dir);
  if (hit) return hit;
  read(dir);
  const previous = cache.get(dir)?.value;
  return previous ? { ...previous, reading: true } : READING;
}

// The same answer, but waiting for the loader when it is not known: for a click ("Make worktree") and the queue's check.
export async function profileNow(dir) {
  return fresh(dir) || read(dir);
}

// source alone cannot identify inherited settings. Preserve files and origins.
export async function profileForGuide(dir) {
  const profile = await profileNow(repoRoot(fs.realpathSync(dir)));
  const owned = Object.keys(profile.origins || {}).filter(key => profile.origins[key] === 'repo');
  return {
    ...profile,
    localProfileNotice: owned.length ? 'Repository keys unavailable for local override: ' + owned.join(', ') : null,
  };
}

// What the repository itself states about its profile (`profile-loader/detect.py`, docs/profiles.md "The detector"):
// read-only, no cache. `{ ok, text }`, `text` = the proposed TOML, or JSON with `json`, or the reason it failed.
export async function detectText(dir, { json = false, preview = false } = {}) {
  const file = await pythonFile();
  if (!file) return { ok: false, text: pythonError() };
  if (await pythonTooOld(file)) return { ok: false, text: `the profile detector ${PYTHON_OLD}` };
  const args = [...(preview ? ['-I'] : []), '-B', path.join(ROOT, 'profile-loader', 'detect.py'), ...(preview ? ['--setup-preview'] : json ? ['--json'] : []), path.resolve(dir)];
  return new Promise((resolve) => execFile(file, args, { timeout: TIMEOUT * 4, encoding: 'utf8', maxBuffer: 8e6 },
    (e, out, err) => resolve(e ? { ok: false, text: String(err).trim() || (e.code === 'ENOENT' ? `${file} not found` : e.message) } : { ok: true, text: out })));
}
// The same as an object for the setup guide: `{ keys, not_detected, notes, error }`.
export async function detectForGuide(dir) {
  const r = await detectText(dir, { json: true });
  return r.ok ? { ...JSON.parse(r.text), error: null } : { keys: {}, not_detected: [], notes: [], error: r.text };
}

// Fill the cache in the background at start, so the first page load has the answers.
export async function warmProfiles(dirs) {
  await Promise.all(dirs.map(profileNow));
}

// For a test: wait for the reads that run now.
export const settleProfiles = () => Promise.all([...inflight.values()]);

// A profile that applies: a file was found and read.
const used = (p) => !!(p.source && p.config && !p.error);

// Keep source as a path for existing callers. Tell agents exactly which local
// keys apply so a shadowed local command cannot be mistaken for an instruction.
export function profileReference(p) {
  if (!used(p)) return 'none: defaults';
  const keys = Object.keys(p.origins || {}).filter((key) => p.origins[key] === 'local');
  return p.files?.repo && keys.length
    ? `${p.source} (also use ${p.files.local} only for ${keys.join(', ')})` : p.source;
}

export function profileSource(p, key) {
  const layer = p.origins?.[key];
  return layer === 'default' ? 'Profile default' : p.files?.[layer] || p.source;
}

// What a page says about the profile of a repo.
export const profileLabel = (p, short = (x) => x) => ({
  reading: !!p.reading,
  source: p.source ? short(p.source) : null,
  local: p.files?.repo && Object.values(p.origins || {}).includes('local') ? short(p.files.local) : null,
  error: p.error,
  warnings: p.warnings.length,
  warningList: p.warnings,
  text: p.reading ? 'profile: reading…' : p.error ? `profile failed: defaults (${p.error})` : p.source ? `profile ${short(p.source)}` : 'no profile: defaults',
});

// The branch: `<branch_prefix>-<slug>`, as the workflow skills name it (plant, sprout), or `<slug>` with an empty
// prefix. A prefix that already ends with a dash gets no second one.
export const branchName = (prefix, slug) => (prefix ? `${String(prefix).replace(/-+$/, '')}-${slug}` : slug);

// The branch of a feature, the one rule for every place that names it: `git.branch_prefix` of a profile that applies,
// else the `branchPrefix` setting. While the loader has not answered yet (`profileOf`), the setting holds.
export const featureBranch = (profile, slug) => branchName(used(profile) ? profile.config.git?.branch_prefix ?? config.branchPrefix : config.branchPrefix, slug);

// Older loaders supply only the configured keys. The bundled loader also fills a default.
export const profileBase = (p) => used(p) && p.config.git?.base_explicit !== false ? p.config.git?.base || null : null;

// How the worktree of `repo` for `slug` is made. With a profile: `git.base`, `git.branch_prefix`,
// `worktree.parent` + `worktree.name`, `worktree.link` and `worktree.setup` (null = the workflow
// helper's defaults, filled in by `makeTree`). Without one: the old way, the branch the main checkout
// is on, `<branchPrefix>-<slug>` of the settings, `<projects>/<repo>-<slug>`, and `worktreeSetup` of config.local.json.
export function treeSettings({ projects = config.projectsDir, repo, slug, profile = profileOf(path.join(projects, repo)) }) {
  const main = path.join(projects, repo);
  if (!used(profile)) {
    return { from: profile.reading ? 'reading' : 'defaults', profile, main, folder: path.join(projects, `${repo}-${slug}`), branch: featureBranch(profile, slug), base: null, link: null, setup: config.worktreeSetup[repo] ? [config.worktreeSetup[repo]] : [] };
  }
  const c = profile.config;
  const name = String(c.worktree?.name || '{repo}-{slug}').replaceAll('{repo}', repo).replaceAll('{slug}', slug);
  return {
    from: 'profile', profile, main,
    // `resolve`, as the helper's `root / parent / name`: an absolute `parent` stays absolute.
    folder: path.resolve(main, c.worktree?.parent ?? '..', name),
    branch: featureBranch(profile, slug),
    base: profileBase(profile),
    link: Array.isArray(c.worktree?.link) ? c.worktree.link.map(String) : null,
    setup: Array.isArray(c.worktree?.setup) ? c.worktree.setup.map(String) : null,
  };
}

// The checks after a queue item in folder `dir` of repo `name`: `[checks] run` of the profile (an empty
// list = no check), else `checks.<name>` of workflow.json.
// `profile` is the answer to use: `await profileNow(dir)` where a wrong one matters (the queue's gate); a page passes none.
export function checksOf(dir, name, profile = profileOf(dir), fallback = workflow().checks) {
  if (used(profile)) return { from: 'profile', profile, run: (profile.config.checks?.run || []).map(String) };
  const one = fallback?.[name];
  return { from: 'defaults', profile, run: one ? [one] : [] };
}
