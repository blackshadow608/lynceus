import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, ROOT, workflow } from './config.mjs';
import { profileOf, profileLabel, profilesDir, checksOf, treeSettings } from './profile.mjs';
import { gitRepos, homeShort } from './worktree.mjs';

// The workflow rules are read-only here: `Workflow/` is in NO_WRITE (src/vault.mjs).
const DIR = 'Workflow';
// A pointer is a line that names Workflow and also README, a rules file (`02 Task format`) or a rule ID (`P19`).
// A bare `Workflow/` is no pointer: Lynceus CLAUDE.md names it only in its list of refused notes.
export const pointsTo = (text) => String(text).split('\n').some((l) => l.includes('Workflow') && /README|\b\d\d [A-Z][a-z]+|\b[PFRWASG]\d{1,2}\b/.test(l));

export const PROMPT_PARTS = ['deliverStop', 'deliverMerge', 'fixCommit', 'fixAllCommit'];

// Every session prompt but `plan` (and the parts) says that the Lynceus MCP tools that act are not for the session: only
// the driver of a feature calls them (docs/mcp.md). A line that names "MCP tools that act" and "not for this session".
export const NO_ACT_EXEMPT = ['plan', ...PROMPT_PARTS];
export const sayNoActTools = (text) => String(text).split('\n').some((l) => /MCP tools that act/.test(l) && /not for this session/.test(l));

const read = (full) => { try { return fs.readFileSync(full, 'utf8'); } catch { return null; } };

// Files of Workflow/ in index order: README first, then 01 … 07.
export function ruleFiles() {
  if (!config.vault) return [];
  const dir = path.join(config.vault, DIR);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')); } catch { /* no folder */ }
  names.sort((a, b) => (a === 'README.md' ? -1 : b === 'README.md' ? 1 : a.localeCompare(b)));
  return names.map((n) => ({ rel: `${DIR}/${n}`, name: n.replace(/\.md$/, ''), text: read(path.join(dir, n)) ?? '' }));
}

// The IDs a file defines: table rows `| P1 |`, headings `## W1 …` and gap lines `- [ ] G<n> …`; a removed ID (`~~P9~~`) is skipped.
const idsOf = (text) => [...text.matchAll(/^\| (?!~~)([A-Z]\d+) \||^#+ ([A-Z]\d+) |^- \[.\] (G\d+) /gm)].map((m) => m[1] || m[2] || m[3]);

// One rule by ID, or one file by name (`P7`, `W8`, `01 Places`, `README`), as parts `{ file, where, text }`.
// An ID is its table row (with the table's header row), its heading section (to the next heading of the same or a higher
// level) or its gap line (with the indented lines under it). Returns null for an unknown ID or file.
export function ruleLookup(query, files = ruleFiles()) {
  const q = String(query ?? '').trim().replace(/^Workflow\//i, '').replace(/\.md$/i, '');
  const named = files.find((f) => f.name.toLowerCase() === q.toLowerCase());
  if (named) return [{ file: named.rel, where: 'file', text: named.text.trimEnd() }];
  const id = q.toUpperCase();
  if (!/^[A-Z]\d+$/.test(id)) return null;
  const parts = [];
  for (const f of files) {
    const lines = f.text.split('\n');
    lines.forEach((line, i) => {
      if (line.startsWith(`| ${id} |`)) {
        let top = i;
        while (top > 0 && lines[top - 1].startsWith('|')) top--;
        parts.push({ file: f.rel, where: 'table row', text: [...(top < i ? [lines[top]] : []), line].join('\n') });
      }
      const h = line.match(/^(#+) ([A-Z]\d+) /);
      if (h && h[2] === id) {
        let end = i + 1;
        while (end < lines.length && !(/^(#+) /.test(lines[end]) && lines[end].match(/^(#+)/)[1].length <= h[1].length)) end++;
        parts.push({ file: f.rel, where: 'section', text: lines.slice(i, end).join('\n').trimEnd() });
      }
      if (new RegExp(`^- \\[.\\] ${id} `).test(line)) {
        let end = i + 1;
        while (end < lines.length && /^[ \t]+\S/.test(lines[end])) end++;
        parts.push({ file: f.rel, where: 'gap line', text: lines.slice(i, end).join('\n') });
      }
    });
  }
  return parts.length ? parts : null;
}

// File names with the IDs each defines, for the answer to an unknown rule.
export const ruleIndex = (files = ruleFiles()) => files.map((f) => ({ name: f.name, ids: idsOf(f.text) }));

// Where an agent starts: each place must point to Workflow/README (or a file of it). The built-in places are the ones
// every user has; `rulesEntries` of the settings adds more (name + file), checked the same way.
function entryPoints() {
  const home = os.homedir();
  const codex = path.join(home, '.codex/AGENTS.md');
  const list = [
    ['Global instructions (S2)', path.join(home, '.claude/CLAUDE.md')],
    ['Lynceus CLAUDE.md', path.join(ROOT, 'CLAUDE.md')],
    // Codex is optional: no file, no line.
    ...(fs.existsSync(codex) ? [['Codex global rules (S20)', codex]] : []),
    ...config.rulesEntries.map((e) => [e.name, e.file]),
  ];
  const out = list.map(([name, file]) => {
    const text = read(file);
    return { name, file: file.replace(home, '~'), found: text !== null, points: text !== null && pointsTo(text) };
  });
  // Each prompt starts its own session, so each must point; one prompt that does is not enough.
  // The two merge rules and the two commit rules are not prompts: each is one line that another prompt takes in.
  const prompts = Object.entries(workflow().prompts || {}).filter(([k]) => !PROMPT_PARTS.includes(k));
  const pointing = prompts.filter(([, p]) => pointsTo(p)).length;
  out.push({ name: `Lynceus session prompts (${pointing} of ${prompts.length} point)`, file: 'workflow.json', found: true, points: prompts.length > 0 && pointing === prompts.length });
  const noAct = prompts.filter(([k]) => !NO_ACT_EXEMPT.includes(k));
  const saying = noAct.filter(([, v]) => sayNoActTools(v)).length;
  out.push({ name: `Lynceus session prompts: MCP tools that act are not for the session (${saying} of ${noAct.length} say it)`, file: 'workflow.json', found: true, points: noAct.length > 0 && saying === noAct.length });
  return out;
}

// Only Rules needs the full list. With no TOML, reflect the actual worktree
// and queue fallbacks instead of the loader's inactive profile defaults.
function profileRow(projects, repo) {
  const dir = path.join(projects, repo);
  const profile = profileOf(dir);
  const row = { repo, ...profileLabel(profile, homeShort), values: [] };
  if (row.reading) return row;
  const files = Object.entries(profile.files || {});
  row.files = Object.fromEntries(files.map(([layer, file]) => [layer, homeShort(file)]));
  const values = new Map();
  for (const [section, fields] of Object.entries(profile.config || {})) {
    for (const [field, value] of Object.entries(fields)) {
      const key = `${section}.${field}`;
      const origin = profile.origins?.[key] || (profile.source ? 'loader' : 'default');
      values.set(key, { key, value, origin });
    }
  }
  if (!profile.source) {
    const tree = treeSettings({ projects, repo, slug: '{slug}', profile });
    const check = checksOf(dir, repo, profile);
    const set = (key, value, origin = 'default') => values.set(key, { key, value, origin });
    set('git.base', 'Current branch');
    set('git.branch_prefix', config.branchPrefix, 'settings');
    set('worktree.parent', '..');
    set('worktree.name', '{repo}-{slug}');
    set('worktree.link', []);
    set('worktree.setup', tree.setup, tree.setup.length ? 'settings' : 'default');
    set('checks.run', check.run, check.run.length ? 'workflow' : 'default');
  }
  row.values = [...values.values()];
  return row;
}

// The repo profile of every main checkout under the projects folder (Workflow P21), read through the loader.
export function profilesList(projects = config.projectsDir) {
  const dir = profilesDir();
  return {
    dir: dir ? homeShort(dir) : null,
    repos: gitRepos(projects).map((repo) => profileRow(projects, repo)),
  };
}

export function rulesView() {
  const files = ruleFiles();
  const ids = files.flatMap((f) => idsOf(f.text));
  return { files, ids: ids.length, entries: entryPoints(), profiles: profilesList(), readOnly: true };
}
