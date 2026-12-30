import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const expand = (p) => (typeof p === 'string' && p ? (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p) : null);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The pattern of a tracker key when the settings give none, or give one that is not a regular expression.
export const DEFAULT_TICKET_KEY = '[A-Z][A-Z0-9]+-\\d+';

// The ticket-key pattern of the settings, or the default when it does not compile (a warning, never a crash).
export function ticketKeyOf(value) {
  if (typeof value !== 'string' || !value) return DEFAULT_TICKET_KEY;
  try { new RegExp(`^(?:${value})$`, 'u'); return value; } catch {
    console.warn(`ticketKey "${value}" is not a regular expression: the default ${DEFAULT_TICKET_KEY} is used.`);
    return DEFAULT_TICKET_KEY;
  }
}

// The `rulesEntries` setting: a list of `{ name, file }`; an item without a name or a file is dropped.
export function rulesEntriesOf(value, expandPath) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((e) => {
    const name = typeof e?.name === 'string' ? e.name.trim() : '';
    const file = expandPath(e?.file);
    return name && file ? [{ name, file }] : [];
  });
}

// `config.default.json` is tracked and holds no personal value. `config.local.json` is the user's own file
// (gitignored; a missing file is fine). Local wins key by key; an object key merges one level deep.
export function mergeSettings(defaults, local) {
  const out = { ...defaults };
  for (const [k, v] of Object.entries(local || {})) {
    const plain = (x) => x && typeof x === 'object' && !Array.isArray(x);
    out[k] = plain(v) && plain(defaults[k]) ? { ...defaults[k], ...v } : v;
  }
  return out;
}

// `LYNCEUS_CONFIG_LOCAL` names another local file (a test, or a second setup).
export const localSettingsFile = (dir = ROOT, env = process.env) => env.LYNCEUS_CONFIG_LOCAL || path.join(dir, 'config.local.json');
export function readSettings(dir = ROOT, env = {}) {
  const local = localSettingsFile(dir, env);
  return mergeSettings(readJson(path.join(dir, 'config.default.json')), fs.existsSync(local) ? readJson(local) : {});
}

// The settings of the tool: the two files in `dir`, then the LYNCEUS_* variables over them
// (they point a test copy at a scratch vault, port and data folder). A key nobody reads is ignored.
export function buildConfig({ dir = ROOT, env = process.env } = {}) {
  const raw = readSettings(dir, env);
  const codexHome = expand(env.CODEX_HOME || '~/.codex');
  const codexSessions = expand(env.LYNCEUS_CODEX_SESSIONS || raw.codexSessions || path.join(codexHome, 'sessions'));
  const vault = expand(env.LYNCEUS_VAULT || raw.vault);
  return {
    port: Number(env.LYNCEUS_PORT) || raw.port,
    // No default vault: with none set the server starts and writes nothing.
    vault,
    vaultName: vault ? path.basename(vault) : null,
    claudeProjects: expand(env.LYNCEUS_SESSIONS || raw.claudeProjects),
    codexSessions,
    codexArchivedSessions: expand(env.LYNCEUS_CODEX_ARCHIVED_SESSIONS || raw.codexArchivedSessions ||
      path.join(path.dirname(codexSessions), 'archived_sessions')),
    dataDir: env.LYNCEUS_DATA || path.join(ROOT, 'data'),
    // The folder of the plugins (`src/plugins.mjs`): one subfolder with a `plugin.json` per plugin.
    pluginsDir: expand(env.LYNCEUS_PLUGINS || raw.pluginsDir) || path.join(ROOT, 'plugins'),
    // The plugin manager (`src/plugin-manager.mjs`, `docs/plugins.md` "Manage plugins on the board"): the explicit local
    // staging folder a candidate plugin is placed in for preview, and the folder that holds an installed plugin's own copy
    // (enabled or disabled) outside the active `pluginsDir`, so a disabled plugin stays out of discovery even with no
    // `data/` cache at all.
    pluginStagingDir: expand(env.LYNCEUS_PLUGIN_STAGING || raw.pluginStagingDir) || path.join(ROOT, 'plugin-staging'),
    pluginManagedDir: expand(env.LYNCEUS_PLUGIN_MANAGED || raw.pluginManagedDir) || path.join(ROOT, 'plugin-managed'),
    archive: env.LYNCEUS_ARCHIVE === '1' || (raw.archive !== false && !env.LYNCEUS_DATA),
    claudeBin: env.LYNCEUS_CLAUDE || 'claude',
    codexBin: expand(env.LYNCEUS_CODEX || raw.codexBin || 'codex'),
    // The command that opens a code file: `code`, `cursor`, `zed`, ... It gets the project folder and the file.
    // `null` = none set: "Open in editor" says which key to set.
    editor: raw.editor || null,
    // The folder of the main checkouts.
    projectsDir: expand(env.LYNCEUS_PROJECTS || raw.projectsDir) || path.join(os.homedir(), 'projects'),
    // A feature branch is `<branchPrefix>-<slug>`, or `<slug>` with no prefix (`branchName` in `src/profile.mjs`).
    branchPrefix: raw.branchPrefix || '',
    // The pattern of a tracker key (`[ABC-123]` in a task line) and an example of it for messages and placeholders.
    ticketKey: ticketKeyOf(raw.ticketKey),
    ticketKeyExample: typeof raw.ticketKeyExample === 'string' && raw.ticketKeyExample ? raw.ticketKeyExample : 'ABC-123',
    // External executors (`src/external.mjs`, `docs/executors.md`): a list the user writes by hand, one entry per
    // local agent command. Read as given; `readExecutors` validates it and never runs anything to find one.
    executors: raw.executors,
    // More places that must point to `Workflow/`: `[{ name, file }]`, checked on the Rules page (`src/rules.mjs`).
    rulesEntries: rulesEntriesOf(raw.rulesEntries, expand),
    pollMs: Number(env.LYNCEUS_POLL) || 20_000,
    // The model that writes feature summaries. `null` turns the summaries off.
    summaryModel: raw.summaryModel === undefined ? 'haiku' : raw.summaryModel || null,
    // A command per repo that prepares a new feature worktree (venv, direnv), run in the new folder.
    // Only for a repo with no profile: a profile's `[worktree] setup` wins (`src/profile.mjs`).
    worktreeSetup: raw.worktreeSetup || {},
    // The repo profile (`src/profile.mjs`, `docs/profiles.md`): the loader of this repo (`profile-loader/`), run with a
    // Python >= 3.11. `python` null = the first Python >= 3.11 on the PATH. `dir` is the folder of `<repo>.toml` files
    // for repos that keep no `docs/agents/delivery.toml` (`profiles/` of this repo, gitignored). `LYNCEUS_PROFILE_CMD`
    // (an executable, run as `<it> --json <dir>`) replaces the command and `LYNCEUS_PROFILES` the folder in tests.
    profile: {
      cmd: env.LYNCEUS_PROFILE_CMD ? expand(env.LYNCEUS_PROFILE_CMD) : null,
      python: expand(raw.profile?.python),
      loader: expand(raw.profile?.loader) || path.join(dir, 'profile-loader', 'delivery_config.py'),
      dir: expand(env.LYNCEUS_PROFILES || raw.profile?.dir) || path.join(dir, 'profiles'),
    },
  };
}

const env = process.env;
export const config = buildConfig();

// Resolve once, before changing cwd. An empty PATH component means the launch
// folder. Never give a missed lookup back to spawn for a second PATH search.
export function resolveExecutable(name, target, { allowLocal = true } = {}) {
  const paths = name.includes('/') ? [name] : (process.env.PATH ?? '/usr/bin:/bin')
    .split(path.delimiter).map(dir => dir ? dir + '/' + name : name);
  for (const candidate of paths) {
    const relative = !path.isAbsolute(candidate);
    if (relative && !allowLocal) continue;
    const absolute = relative ? (target || process.cwd()) + '/' + candidate : candidate;
    try {
      const file = fs.realpathSync.native(absolute);
      const local = relative || !!target && [path.resolve(absolute), file].some(p => p.startsWith(target + path.sep));
      if (local && !allowLocal) continue;
      fs.accessSync(file, fs.constants.X_OK);
      const stat = fs.statSync(file);
      // A dispatcher may choose a tool by argv[0]. Invoke the selected name,
      // and bind both that name and its resolved target to the cached checks.
      if (stat.isFile()) return { file: absolute, local, identity: JSON.stringify([absolute, file, stat.dev, stat.ino, stat.ctimeMs]) };
    } catch { /* Continue past missing or inaccessible PATH entries. */ }
  }
  return null;
}

// Today as `YYYY-MM-DD`, local time. `LYNCEUS_TODAY` fakes it for a test copy ("Done today", overdue).
export const today = () => {
  if (env.LYNCEUS_TODAY) return env.LYNCEUS_TODAY;
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// Read on every use so a stage edit shows up without a restart.
export const workflow = () => readJson(path.join(ROOT, 'workflow.json'));
