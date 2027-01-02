// `npm run -s profile:agree -- [--min <0..1>] <a.toml> <b.toml> ...`: do the profiles of repeated setup runs agree?
// (docs/guides/evals/README.md, "Repeat runs on one repository".) Compares the effective value of each key Lynceus reads,
// through the real loader. The ratio counts only keys that at least one file sets: a key no file sets agrees by itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { config } from '../src/config.mjs';
import { pythonFile } from '../src/profile.mjs';

const SECTIONS = ['git', 'worktree', 'checks', 'review', 'deliver', 'monitor', 'done'];
const fail = (text) => { console.error(text); process.exit(2); };

const args = process.argv.slice(2);
let min = null;
const at = args.indexOf('--min');
if (at >= 0) {
  const text = args.splice(at, 2)[1];
  min = Number(text);
  if (!text || !(min >= 0 && min <= 1)) fail('--min needs a number from 0 to 1.');
}
if (args.length < 2) fail('Usage: npm run -s profile:agree -- [--min <0..1>] <a.toml> <b.toml> ...');
const files = args.map((f) => path.resolve(process.env.INIT_CWD || process.cwd(), f));
for (const f of files) if (!fs.existsSync(f)) fail(`${f}: no such file`);

const python = await pythonFile();
if (!python) fail('Choose a Python interpreter outside the projects folder.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-agree-'));
let read, error;
try {
  // DELIVERY_CONFIG selects one file alone. The prefix `initials` stays a word: it depends on the user, not on the profile.
  read = files.map((f) => JSON.parse(execFileSync(python, [config.profile.loader, '--json', dir], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DELIVERY_CONFIG: f, WORKTREE_BRANCH_PREFIX: 'initials' },
  })));
} catch (e) { error = String(e.stderr || e.message).trim(); }
fs.rmSync(dir, { recursive: true, force: true });
if (error) fail(error);

let same = 0, total = 0;
for (const section of SECTIONS) {
  for (const key of Object.keys(read[0].config[section])) {
    const name = `${section}.${key}`;
    if (read.every((r) => r.origins[name] === 'default')) continue;
    const values = read.map((r) => r.config[section][key]);
    const agree = values.every((v) => isDeepStrictEqual(v, values[0]));
    total++;
    if (agree) same++;
    console.log(`${agree ? 'agree ' : 'DIFFER'}  ${name}${agree ? `  ${JSON.stringify(values[0])}` : ''}`);
    if (!agree) values.forEach((v, i) => console.log(`          ${path.relative(process.cwd(), files[i])}: ${JSON.stringify(v)}${read[i].origins[name] === 'default' ? ' (default)' : ''}`));
  }
}
const ratio = total ? same / total : 1;
console.log(`agreement ${same}/${total} (${Math.round(ratio * 100)}%) over the keys that at least one of ${files.length} files sets`);
if (min !== null && ratio < min) process.exitCode = 1;
