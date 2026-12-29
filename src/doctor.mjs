#!/usr/bin/env node
// `npm run doctor`: tells what is missing on this machine and how to fix each thing. Read-only, Node built-ins only.
// One line per check: ok, missing, warning or info, the thing, the fix. Exit code 1 when a line is `missing`.
// It starts no session and no `claude -p`: the Claude commands are checked by their help text (docs/settings.md "Doctor command").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = 'lynceus';

const kind = (p) => { try { return fs.statSync(p).isDirectory() ? 'dir' : 'file'; } catch { return null; } };
const tilde = (p) => { const h = os.homedir(); return p === h ? '~' : p.startsWith(h + path.sep) ? `~/${p.slice(h.length + 1)}` : p; };
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

function executable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return kind(p) === 'file'; } catch { return false; }
}
// The file a command name means on the PATH (or the path itself when it has a slash), or null.
export function which(name, env = process.env) {
  if (name.includes('/')) return executable(name) ? name : null;
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (dir && executable(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

function run(file, args, env) {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: 10_000, env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0 && !r.error, out: `${r.stdout || ''}${r.stderr || ''}` };
}

const row = (status, name, fix = '') => ({ status, name, fix });

// `[major, minor]` of a Python file, or null.
function pythonVersion(file, env) {
  const r = run(file, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], env);
  const v = r.ok ? r.out.trim().split(/\s+/).map(Number) : [];
  return v.length === 2 && v.every(Number.isInteger) ? v : null;
}

// The Claude commands the tool runs, and the words of the help text that show each one is there.
const CLAUDE_COMMANDS = [
  ['start in the background', ['--help'], /--bg\b/, 'claude --bg'],
  ['agents list as JSON', ['agents', '--help'], /--json\b/, 'claude agents --json'],
  ['stop', ['stop', '--help'], /usage:\s*claude stop/i, 'claude stop'],
  ['logs', ['logs', '--help'], /usage:\s*claude logs/i, 'claude logs'],
  ['attach', ['attach', '--help'], /usage:\s*claude attach/i, 'claude attach'],
];

export async function doctor(env = process.env) {
  const rows = [];
  // A local settings file that is not valid JSON would crash the settings module on import: read the defaults then.
  const localFile = env.LYNCEUS_CONFIG_LOCAL || path.join(ROOT, 'config.local.json');
  const localText = read(localFile);
  let localOk = false;
  if (localText !== null) { try { JSON.parse(localText); localOk = true; } catch { /* reported below */ } }
  const saved = process.env.LYNCEUS_CONFIG_LOCAL;
  if (localText !== null && !localOk) process.env.LYNCEUS_CONFIG_LOCAL = path.join(os.tmpdir(), 'lynceus-no-such-settings.json');
  const { buildConfig } = await import('./config.mjs');
  if (saved === undefined) delete process.env.LYNCEUS_CONFIG_LOCAL; else process.env.LYNCEUS_CONFIG_LOCAL = saved;
  const config = buildConfig({ env: localText !== null && !localOk ? { ...env, LYNCEUS_CONFIG_LOCAL: path.join(os.tmpdir(), 'lynceus-no-such-settings.json') } : env });

  // Node
  const need = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).engines?.node || '';
  const min = Number(/(\d+)/.exec(need)?.[1] || 0);
  const have = process.versions.node;
  rows.push(Number(have.split('.')[0]) >= min
    ? row('ok', `Node ${have} (needs ${need})`)
    : row('missing', `Node ${have} (needs ${need})`, `install Node ${min} or newer`));

  // Claude
  const fromEnv = !!env.LYNCEUS_CLAUDE;
  const claudeFile = which(config.claudeBin, env);
  const where = fromEnv ? 'LYNCEUS_CLAUDE' : 'PATH';
  if (!claudeFile) {
    rows.push(row('missing', `claude command "${config.claudeBin}" (from ${where}) not found`,
      fromEnv ? 'fix LYNCEUS_CLAUDE or unset it' : 'install Claude Code (https://claude.com/claude-code), or set LYNCEUS_CLAUDE'));
  } else {
    rows.push(row('ok', `claude command ${tilde(claudeFile)} (from ${where})`));
    for (const [label, args, words, shown] of CLAUDE_COMMANDS) {
      const r = run(claudeFile, args, env);
      rows.push(r.ok && words.test(r.out)
        ? row('ok', `${shown}: ${label}`)
        : row('missing', `${shown}: ${label} is not in ${tilde(claudeFile)}`, 'update Claude Code'));
    }
  }

  // git, gh
  rows.push(which('git', env) ? row('ok', 'git') : row('missing', 'git not found', 'install git'));
  const gh = env.LYNCEUS_GH || 'gh';
  rows.push(which(gh, env) ? row('ok', 'gh') : row('warning', 'gh not found (needed for the PR steps)', 'install the GitHub CLI: https://cli.github.com'));

  // Python
  const { MIN_PYTHON } = await import('./profile.mjs');
  const minText = MIN_PYTHON.join('.');
  const pythons = config.profile?.python ? [config.profile.python] : ['python3.14', 'python3.13', 'python3.12', 'python3.11', 'python3'];
  let python = null; let seen = null;
  for (const name of pythons) {
    const file = which(name, env);
    if (!file) continue;
    const v = pythonVersion(file, env);
    if (!v) continue;
    seen = seen || { name, v };
    if (v[0] > MIN_PYTHON[0] || (v[0] === MIN_PYTHON[0] && v[1] >= MIN_PYTHON[1])) { python = { name, v }; break; }
  }
  if (python) rows.push(row('ok', `Python ${python.v.join('.')} (${python.name})`));
  else if (seen) rows.push(row('warning', `Python ${seen.v.join('.')} is too old (needs ${minText}, for repo profiles)`, `install Python ${minText} or newer`));
  else rows.push(row('warning', `Python not found (needs ${minText}, for repo profiles)`, `install Python ${minText} or newer`));

  // Settings
  const localShown = localFile.startsWith(ROOT + path.sep) ? path.relative(ROOT, localFile) : tilde(localFile);
  if (localText === null) rows.push(row('missing', `${localShown} not found`, 'run npm run setup'));
  else if (!localOk) rows.push(row('missing', `${localShown} is not valid JSON`, 'fix it, or move it away and run npm run setup'));
  else rows.push(row('ok', localShown));

  // Vault
  if (!config.vault) rows.push(row('missing', 'notes folder (vault) is not set', 'run npm run setup'));
  else if (kind(config.vault) !== 'dir') rows.push(row('missing', `notes folder ${tilde(config.vault)} not found`, 'run npm run setup'));
  else {
    rows.push(row('ok', `notes folder ${tilde(config.vault)}`));
    for (const rel of ['Workflow/README.md', 'Tasks/Inbox.md']) {
      rows.push(kind(path.join(config.vault, rel)) === 'file'
        ? row('ok', `${rel} in the notes folder`)
        : row('missing', `${rel} not in the notes folder`, 'run npm run setup (it copies the starter vault, never over a file)'));
    }
  }

  // Projects folder
  rows.push(kind(config.projectsDir) === 'dir'
    ? row('ok', `projects folder ${tilde(config.projectsDir)}`)
    : row('missing', `projects folder ${tilde(config.projectsDir)} not found`, 'make it and put your git repos there, or run npm run setup'));

  // Skills
  try {
    const { readSkills, missingSkills, skillsDir } = await import('./skills.mjs');
    const names = Object.keys(readSkills(env).skills);
    const missing = missingSkills(names);
    rows.push(missing.length
      ? row('warning', `skills not in ${tilde(skillsDir())}: ${missing.join(', ')}. A board step that calls one still runs, without the skill's procedure`, 'optional download: npm run setup -- --yes --skills yes')
      : row('ok', `${names.length} skills of the flow in ${tilde(skillsDir())}`));
  } catch (e) {
    rows.push(row('warning', `skills.json cannot be read: ${e.message}`, 'restore skills.json from the repo'));
  }

  // Pointer to Workflow/ in ~/.claude/CLAUDE.md
  const { pointsTo } = await import('./rules.mjs');
  const claudeMd = path.join(os.homedir(), '.claude', 'CLAUDE.md');
  const mdText = read(claudeMd);
  rows.push(mdText !== null && pointsTo(mdText)
    ? row('ok', '~/.claude/CLAUDE.md points to Workflow/')
    : row('warning', mdText === null ? '~/.claude/CLAUDE.md not found' : '~/.claude/CLAUDE.md has no pointer to Workflow/README.md',
      'add the pointer text that npm run setup shows'));

  // MCP registration (read-only): the user file of Claude Code, then its settings file
  const url = `http://127.0.0.1:${config.port}/mcp`;
  let found = null; let unreadable = null;
  for (const file of [path.join(os.homedir(), '.claude.json'), path.join(os.homedir(), '.claude', 'settings.json')]) {
    const text = read(file);
    if (text === null) continue;
    try {
      const s = JSON.parse(text).mcpServers?.[SERVER];
      if (s) { found = { file, url: s.url }; break; }
    } catch { unreadable = file; }
  }
  if (found) rows.push(row('ok', `MCP server ${SERVER} registered in ${tilde(found.file)}${found.url ? ` (${found.url})` : ''}`));
  else rows.push(row('warning', unreadable ? `MCP registration: ${tilde(unreadable)} is not valid JSON` : `MCP server ${SERVER} is not registered for Claude Code`,
    `after npm run board:check, if authorized: claude mcp add --transport http -s user ${SERVER} ${url}`));

  // Codex
  const codex = config.codexBin;
  rows.push(which(codex, env) ? row('info', 'codex found (optional)') : row('info', 'codex not found (optional, only for Codex tickets)'));
  return rows;
}

export function render(rows) {
  return rows.map((r) => `${r.status.padEnd(8)} ${r.name}${r.fix ? ` — ${r.fix}` : ''}`).join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = await doctor();
  console.log(render(rows));
  const bad = rows.filter((r) => r.status === 'missing').length;
  const warn = rows.filter((r) => r.status === 'warning').length;
  console.log(`\n${bad} missing, ${warn} warning${warn === 1 ? '' : 's'}.`);
  process.exitCode = bad ? 1 : 0;
}
