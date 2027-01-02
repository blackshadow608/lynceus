#!/usr/bin/env node
// `npm run setup`: asks five questions, writes `config.local.json`, copies the starter vault (never over a file),
// and shows the steps outside the repo and the vault that the user runs by hand. Node built-ins only.
// Each answer can be a flag; `--yes` asks nothing (docs/settings.md "Setup command").
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readSkills, installSkills, missingSkills, skillsDir } from './skills.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(ROOT, 'vault-template');
const env = process.env;
const settingsFile = env.LYNCEUS_CONFIG_LOCAL || path.join(ROOT, 'config.local.json');
// `npm run` starts in the repo folder; a relative path is meant from where the user typed the command.
const typedFrom = env.INIT_CWD || process.cwd();

class Stop extends Error {}
const fail = (sentence) => { throw new Stop(sentence); };

const home = os.homedir();
const expand = (p) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : path.resolve(typedFrom, p));
const tilde = (p) => (p === home ? '~' : p.startsWith(home + path.sep) ? `~/${p.slice(home.length + 1)}` : p);
const kind = (p) => { try { return fs.statSync(p).isDirectory() ? 'dir' : 'file'; } catch { return null; } };
const shown = (v) => (v === undefined || v === null || v === '' ? 'none' : String(v));
// A path as stored: `~/…` stays (the server expands it), any other path becomes absolute (a bare `~` too).
const storedPath = (p) => (p.startsWith('~/') ? p : expand(p));
// Enter keeps the current value, so an empty answer cannot clear one: this word does.
const NONE = 'none';
const folderCheck = (name) => (v) => {
  if (!v) fail(`A ${name} is needed.`);
  if (kind(expand(v)) === 'file') fail(`The ${name} ${v} is a file, not a folder.`);
  return storedPath(v);
};

const QUESTIONS = [
  {
    key: 'vault', flag: 'vault', label: 'Notes folder (your vault, or a new folder)', check: folderCheck('notes folder'),
  },
  {
    key: 'projectsDir', flag: 'projects', label: 'Projects folder (where your git repos are)', check: folderCheck('projects folder'),
  },
  {
    key: 'branchPrefix', flag: 'branch-prefix', label: `Branch prefix (a feature branch is <prefix>-<name>; "${NONE}" = no prefix)`,
    check(v) {
      if (v === '' || v === NONE) return '';
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(v) || v.includes('..')) fail(`The branch prefix "${v}" must start with a letter or digit and have only letters, digits, ".", "_", "/" and "-" (no "..").`);
      return v;
    },
  },
  {
    key: 'editor', flag: 'editor', label: `Editor command (for example code, cursor, zed; "${NONE}" = no editor)`,
    check: (v) => (v === NONE ? '' : v),
  },
  {
    key: 'port', flag: 'port', label: 'Port of the page',
    check(v) {
      const n = Number(v);
      if (!/^\d+$/.test(String(v)) || n < 1 || n > 65535) fail(`The port must be a whole number from 1 to 65535, and "${v}" is not.`);
      return n;
    },
  },
];

const USAGE = `Usage: npm run setup -- [flags]
Each flag gives one answer, and its question is not asked:
  --vault <folder>  --projects <folder>  --branch-prefix <prefix|none>  --editor <command|none>  --port <number>
  --skills <yes|no>  install the skills of the flow from skills.json into ~/.claude/skills (needs git and the network)
  --existing <keep|replace>  for a skill that is already installed (default: keep)
  --yes   ask nothing: answers with no flag keep their value, a missing notes folder is made, the skills are installed
The settings file is config.local.json in this folder (LYNCEUS_CONFIG_LOCAL names another one).`;

function readArgs(argv) {
  const options = { yes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, skills: { type: 'string' }, existing: { type: 'string' } };
  for (const q of QUESTIONS) options[q.flag] = { type: 'string' };
  try {
    return parseArgs({ args: argv, options, strict: true, allowPositionals: false }).values;
  } catch (e) {
    const flag = /'(-[^']*)'/.exec(e.message)?.[1];
    if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') fail(`There is no flag ${flag}: see npm run setup -- --help.`);
    if (e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const name = flag?.split(' ')[0] || '';
      if (/ambiguous/.test(e.message)) fail(`A value that starts with "-" goes after "=": ${name}=<value>.`);
      fail(`The flag ${name} ${/does not take/.test(e.message) ? 'takes no value' : 'needs a value'}.`);
    }
    if (e.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') fail(`Setup takes only flags, not ${/'([^']*)'/.exec(e.message)?.[1] ?? 'words'}: see npm run setup -- --help.`);
    fail(`The flags are wrong (${e.message}): see npm run setup -- --help.`);
  }
}

function checkWords(flags) {
  if (flags.skills !== undefined && !['yes', 'no'].includes(flags.skills)) fail(`The flag --skills takes yes or no, and "${flags.skills}" is neither.`);
  if (flags.existing !== undefined && !['keep', 'replace'].includes(flags.existing)) fail(`The flag --existing takes keep or replace, and "${flags.existing}" is neither.`);
}

function readJson(file, name) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail(`${name} is not valid JSON: fix it or move it away, then run setup again.`); }
}

// Lines from the terminal or from a pipe. Made on the first question only, so a run with `--yes` never waits on stdin.
function asker(out) {
  let rl = null; const lines = []; let ended = false; let wake = null;
  const open = () => {
    rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (l) => { lines.push(l); wake?.(); });
    rl.on('close', () => { ended = true; wake?.(); });
  };
  return {
    async ask(text) {
      if (!rl) open();
      out.write(text);
      while (!lines.length && !ended) await new Promise((r) => { wake = r; });
      if (!lines.length) fail('The input ended before every question had an answer: give the answers as flags (see npm run setup -- --help).');
      const line = lines.shift().trim();
      if (!process.stdin.isTTY) out.write(`${line}\n`);
      return line;
    },
    close: () => rl?.close(),
  };
}

async function answer(q, flags, current, prompt) {
  if (flags.yes) {
    if (q.key === 'vault' && !current) fail('No notes folder is set: give one with --vault <folder>.');
    return q.check(current ?? '');
  }
  for (;;) {
    const line = await prompt.ask(`${q.label} [${shown(current)}]: `);
    try { return q.check(line === '' ? (current ?? '') : line); } catch (e) {
      if (!(e instanceof Stop)) throw e;
      process.stdout.write(`${e.message} Try again.\n`);
    }
  }
}

async function yesNo(prompt, text, flags) {
  if (flags.yes) return true;
  for (;;) {
    const a = (await prompt.ask(`${text} [y/n]: `)).toLowerCase();
    if (['y', 'yes'].includes(a)) return true;
    if (['n', 'no'].includes(a)) return false;
    process.stdout.write('Answer y or n.\n');
  }
}

// One question "install the skills?", then keep or replace for each skill that is already there (Enter keeps).
// Asked with the other questions, before anything is written, so a piped input is read by one reader only.
async function askSkills(flags, prompt) {
  const { skills, source } = readSkillsOrStop();
  const names = Object.keys(skills);
  const dir = tilde(skillsDir());
  let install;
  if (flags.skills) install = flags.skills === 'yes';
  else if (flags.yes) install = true;
  else {
    process.stdout.write(`\nThe flow calls these skills: ${names.join(', ')}.\nThey come from ${source} at one pinned commit, and need git and the network.\n`);
    install = await yesNo(prompt, `Install them into ${dir}?`, flags);
  }
  const replace = new Set();
  if (!install) return { install, replace };
  for (const name of names) {
    if (!missingSkills([name]).length) {
      let choice = flags.existing;
      while (!choice) {
        if (flags.yes) { choice = 'keep'; break; }
        const a = (await prompt.ask(`The skill ${name} is already in ${dir}. Keep it or replace it? [keep/replace, Enter keeps]: `)).toLowerCase();
        if (a === '' || a === 'keep') choice = 'keep';
        else if (a === 'replace') choice = 'replace';
        else process.stdout.write('Answer keep or replace.\n');
      }
      if (choice === 'replace') replace.add(name);
    }
  }
  return { install, replace };
}

function readSkillsOrStop() {
  try { return readSkills(env); } catch (e) { return fail(e.message); }
}

async function askAll(flags, current) {
  const prompt = asker(process.stdout);
  try {
    const answers = {};
    let makeVault = false;
    // Every flag is checked before the first question: a wrong one stops the run before anything is asked.
    for (const q of QUESTIONS) if (flags[q.flag] !== undefined) answers[q.key] = q.check(flags[q.flag].trim());
    for (const q of QUESTIONS) {
      if (!(q.key in answers)) answers[q.key] = await answer(q, flags, current[q.key], prompt);
      if (q.key !== 'vault' || kind(expand(answers.vault))) continue;
      while (!kind(expand(answers.vault))) {
        if (await yesNo(prompt, `The folder ${answers.vault} does not exist. Make it?`, flags)) { makeVault = true; break; }
        if (flags.vault !== undefined) fail(`The notes folder ${answers.vault} does not exist, and setup did not make it.`);
        answers.vault = await answer(q, {}, null, prompt);
      }
    }
    return { answers, makeVault, skills: await askSkills(flags, prompt) };
  } finally { prompt.close(); }
}

// Only the keys that differ from the defaults, plus the vault; every other key of the file stays as it was.
function nextSettings(local, defaults, answers) {
  const next = { ...local };
  const same = (k, v) => {
    const d = defaults[k];
    if (k === 'projectsDir') return typeof d === 'string' && expand(v) === expand(d);
    return (v === '' && (d === undefined || d === null || d === '')) || v === d;
  };
  for (const q of QUESTIONS) {
    const v = answers[q.key];
    if (q.key !== 'vault' && same(q.key, v)) delete next[q.key];
    else next[q.key] = v;
  }
  return next;
}

function writeSettings(local, next) {
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (local && `${JSON.stringify(local, null, 2)}\n` === text) return false;
  const tmp = `${settingsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, settingsFile);
  return true;
}

// Every file of the template that is not in the vault yet. A path that exists (a file, a folder, a link) is skipped:
// `COPYFILE_EXCL` makes the copy fail rather than overwrite, even if the file appeared a moment ago.
function copyTemplate(vault) {
  const made = []; const skipped = [];
  const files = fs.readdirSync(TEMPLATE, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => path.relative(TEMPLATE, path.join(d.parentPath, d.name)))
    .filter((rel) => !rel.split(path.sep).some((part) => part.startsWith('.')))
    .sort();
  for (const rel of files) {
    const to = path.join(vault, rel);
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(TEMPLATE, rel), to, fs.constants.COPYFILE_EXCL);
      made.push(rel);
    } catch (e) {
      if (!['EEXIST', 'ENOTDIR'].includes(e.code)) throw e;
      const there = (() => { try { return !!fs.lstatSync(to); } catch { return false; } })();
      skipped.push(there ? `${rel} (already there)` : `${rel} (a file is in the way)`);
    }
  }
  return { made, skipped };
}

// The MCP tools that act, and `wait`, are left out: each of their calls should ask (docs/mcp.md "Allow list").
const ALLOW_TOOLS = ['features', 'feature', 'tickets', 'next', 'tasks', 'agents', 'rule', 'evidence',
  'task_add', 'task_set', 'task_move', 'ticket_status', 'decision_add', 'comment_drop', 'research_answer', 'note_act'];
const ACT_TOOLS = ['do', 'feature_new', 'job', 'guide_setup', 'guide_retrospective', 'queue_op', 'agent_reply', 'agent_stop'];
const SERVER = 'lynceus';

const indent = (text) => text.split('\n').map((l) => (l ? `   ${l}` : l)).join('\n');

function byHand({ port, vault, projectsDir }, missing = []) {
  const url = `http://127.0.0.1:${port}/mcp`;
  const v = tilde(expand(vault));
  const steps = [
    ['MCP registration for Claude Code', 'After board:check succeeds, check claude mcp get lynceus. If missing and authorized, run:', `claude mcp add --transport http -s user ${SERVER} ${url}`],
    ['Codex settings (optional)', 'Codex only (optional, experimental): add to ~/.codex/config.toml:', `[mcp_servers.${SERVER}]\nurl = "${url}"\ntool_timeout_sec = 300`],
    ['Allow rules (optional)', `Optional: let the listed read and note tools run with no question. Repository inspection (setup_preview) stays separate. Add to "permissions.allow" in ~/.claude/settings.json:`,
      `${ALLOW_TOOLS.map((t) => `"mcp__${SERVER}__${t}"`).join(',\n')}\nThe tools that act (${ACT_TOOLS.join(', ')}) and wait are left out on purpose: each of their calls asks you.`],
    ['Pointer in ~/.claude/CLAUDE.md', 'Optional reference only. Leave global instructions unchanged unless the user specifically asks. Suggested pointer for ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md:', [
      '## Tasks, plans, handoffs',
      `- All workflow rules: ${v}/Workflow/README.md (the index). Read the file it names before you write a task, plan, spec, ticket or handoff.`,
      `- Issue tracker for /to-spec, /to-tickets, /implement and /code-review: local markdown in the vault. No GitHub issues, and no need to run /setup-matt-pocock-skills.`,
      `- Spec: ${v}/Plans/<repo>/<feature>/spec.md. Tickets: ${v}/Plans/<repo>/<feature>/issues/<NN>-<slug>.md, in place of .scratch/<feature-slug>/… (format F13; the triage label of a ticket is its **Status:** line, ready-for-agent; a spec needs no label). /code-review finds the spec there.`,
      `- Handoffs: ${v}/Handoffs/<repo>/<YYYY-MM-DD>-<slug>.md (P9), not a temp folder.`,
    ].join('\n')],
  ];
  if (missing.length) {
    steps.push(['Skills missing', `These skills of the flow are not in ${tilde(skillsDir())}: ${missing.join(', ')}. To try again (needs git and the network), run in this folder:`, 'npm run setup -- --yes --skills yes']);
  }
  const projects = tilde(expand(projectsDir));
  if (!kind(expand(projectsDir))) steps.push([`Projects folder ${projects}`, `Make the projects folder ${projects} and put your git repos there.`, '']);
  return steps;
}

async function main() {
  const flags = readArgs(process.argv.slice(2));
  if (flags.help) { console.log(USAGE); return; }
  checkWords(flags);
  const defaults = readJson(path.join(ROOT, 'config.default.json'), 'config.default.json') || {};
  const local = readJson(settingsFile, tilde(settingsFile));
  const current = { ...defaults, ...(local || {}) };

  if (!flags.yes) console.log('Lynceus setup. Press Enter to keep the value in [brackets].\n');
  const { answers, makeVault, skills } = await askAll(flags, current);

  const made = []; const skipped = [];
  const settingsName = settingsFile.startsWith(ROOT + path.sep) ? path.relative(ROOT, settingsFile) : tilde(settingsFile);
  if (writeSettings(local, nextSettings(local || {}, defaults, answers))) made.push(settingsName);
  const vault = expand(answers.vault);
  if (makeVault) { fs.mkdirSync(vault, { recursive: true }); made.push(`${tilde(vault)}/ (the notes folder)`); }
  const copied = copyTemplate(vault);
  made.push(...copied.made.map((f) => `${tilde(vault)}/${f}`));
  skipped.push(...copied.skipped.map((f) => `${tilde(vault)}/${f}`));

  const { skills: wanted, ...pin } = readSkillsOrStop();
  const dir = tilde(skillsDir());
  if (skills.install) {
    console.log(`\nInstalling the skills into ${dir} (${pin.source} at ${pin.commit.slice(0, 7)}) ...`);
    const got = installSkills({ ...pin, skills: wanted, replace: (name) => skills.replace.has(name) });
    made.push(...got.installed.map((n) => `${dir}/${n}/`));
    skipped.push(...got.kept.map((n) => `${dir}/${n}/ (kept, already there)`));
    if (got.error) console.log(`The skills were not installed: ${got.error.replace(/\.?$/, '.')} Setup goes on.`);
    for (const f of got.failed) console.log(`The skill ${f.name} was not installed: ${f.why}.`);
  } else console.log(`\nSkipped the optional third-party Claude skills (${dir}). Setup goes on.`);
  const missing = missingSkills(Object.keys(wanted));

  console.log('\nBuilt-in Lynceus skills are separate. See INSTALL.md before choosing a client.');
  console.log('Codex: npm run skills:link -- codex    Claude Code: npm run skills:link -- claude');
  console.log('Background board: npm run board:start then npm run board:check in another terminal.');
  console.log('Before MCP registration, verify board:check lists your project. Use its exact endpoint and register only with permission.');
  const steps = byHand(answers, missing);
  console.log('\nLeft to do by hand (setup does not run these):\n');
  steps.forEach(([, what, text], i) => console.log(`${i + 1}. ${what}${text ? `\n\n${indent(text)}\n` : '\n'}`));

  const list = (items) => (items.length ? items.map((x) => `  ${x}`).join('\n') : '  nothing');
  console.log(`Summary\n\nMade:\n${list(made)}\n\nSkipped:\n${list(skipped)}\n\nLeft to do by hand (the steps above):\n${list(steps.map(([name], i) => `${i + 1}. ${name}`))}\n`);
  console.log('Next: npm run doctor, then npm run board:start (background) or npm start (foreground)');
}

main().catch((e) => {
  if (!(e instanceof Stop)) throw e;
  console.error(e.message);
  process.exitCode = 1;
});
