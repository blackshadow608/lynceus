#!/usr/bin/env node
// Stands in for the workflow loader `delivery_config.py --json <dir>` (LYNCEUS_PROFILE_CMD).
// The profile of repo R (the main checkout's folder name, also from a worktree) is `$DELIVERY_PROFILES/R.json`:
// `{ "config": {...}, "warnings": [...] }` as the loader prints it, `{ "error": "text" }` (exit 1, text on stderr),
// or `{ "garbage": true }` (prints no JSON). No file: defaults, `source` null.
// `$STUB_PROFILE_DELAY` (ms): wait that long before the answer, to test a slow loader.
// `{ "sourceFile": "<text file>", "config": {...} }`: that file is the profile (`source`), and the warnings are computed from its
// `# source: <file>:<line> "<words>"` lines against the repo folder, as the real loader does.
// Each run appends the folder to `$STUB_PROFILE_LOG` (when set), so a test can count the runs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const dir = path.resolve(process.argv[3] || '.');
if (process.env.STUB_PROFILE_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.STUB_PROFILE_DELAY)));
const profiles = process.env.DELIVERY_PROFILES;
if (process.env.STUB_PROFILE_LOG) fs.appendFileSync(process.env.STUB_PROFILE_LOG, `${dir}\n`);
let repo = path.basename(dir);
try {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (path.basename(common) === '.git') repo = path.basename(path.dirname(common));
} catch { /* not git: the folder's own name */ }
const file = path.join(profiles, `${repo}.json`);
if (!fs.existsSync(file)) {
  console.log(JSON.stringify({ source: null, warnings: [], config: { git: { base: 'origin/main', branch_prefix: 'me' }, checks: { run: [] } } }));
  process.exit(0);
}
const j = JSON.parse(fs.readFileSync(file, 'utf8'));
if (j.error) { console.error(`delivery_config: ${j.error}`); process.exit(1); }
if (j.garbage) { console.log('not json'); process.exit(0); }
if (j.sourceFile) {
  const warnings = [];
  for (const text of fs.readFileSync(j.sourceFile, 'utf8').split('\n')) {
    const m = /^\s*#\s*source:\s*(\S+?):(\d+)\s+"(.*)"\s*$/.exec(text);
    if (!m) continue;
    let lines = null;
    try { lines = fs.readFileSync(path.join(dir, m[1]), 'utf8').split('\n'); } catch { /* gone */ }
    if (!lines) warnings.push(`${m[1]}:${m[2]}: file is gone`);
    else if (!lines[Number(m[2]) - 1]?.includes(m[3])) warnings.push(`${m[1]}:${m[2]}: line changed, no longer holds "${m[3]}"`);
  }
  console.log(JSON.stringify({ source: j.sourceFile, warnings, config: j.config }));
  process.exit(0);
}
console.log(JSON.stringify({ source: file, warnings: j.warnings || [], config: j.config }));
