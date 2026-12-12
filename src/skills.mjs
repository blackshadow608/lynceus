// The skills of the flow, installed from their own repo at one pinned commit (`skills.json`, docs/settings.md "Skills").
// Node built-ins and `git` only. The repo holds no copy of a skill.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SKILLS_FILE = path.join(ROOT, 'skills.json');
const HASH = /^[0-9a-f]{40}$/;

// The tracked file; `LYNCEUS_SKILLS_SOURCE` (a local git repo) and `LYNCEUS_SKILLS_COMMIT` replace the source and the
// commit, for the tests. Returns `{ source, commit, skills: { name: folder in the source } }` or throws an Error with a sentence.
export function readSkills(env = process.env, file = SKILLS_FILE) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('skills.json is missing or is not valid JSON.'); }
  const source = env.LYNCEUS_SKILLS_SOURCE || raw.source;
  const commit = env.LYNCEUS_SKILLS_COMMIT || raw.commit;
  if (typeof source !== 'string' || !source) throw new Error('skills.json has no source.');
  if (!HASH.test(commit || '')) throw new Error('The skills commit must be a full hash of 40 characters.');
  const skills = raw.skills;
  if (!skills || typeof skills !== 'object' || !Object.keys(skills).length) throw new Error('skills.json lists no skills.');
  return { source, commit, skills };
}

// The `/name` commands a text calls: after a space, a backtick, "(" or a line start; not a path part such as `/repo/`.
export function skillCalls(text) {
  return [...String(text).matchAll(/(^|[\s`(])\/([a-z][a-z0-9-]*)(?![\w/-]|\.\w)/gm)].map((m) => m[2]);
}

// Every prompt string of a workflow object that calls a skill that is neither listed nor a built-in:
// `[{ key: 'prompts.ticket', name }]`.
export function unknownSkillCalls(workflow, names, builtins) {
  const known = new Set([...names, ...builtins]);
  const found = [];
  const walk = (v, key) => {
    if (typeof v === 'string') { for (const name of skillCalls(v)) if (!known.has(name)) found.push({ key, name }); } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, key ? `${key}.${k}` : k);
    }
  };
  walk(workflow, '');
  return found;
}

const there = (p) => { try { return !!fs.lstatSync(p); } catch { return false; } };

export const skillsDir = () => path.join(os.homedir(), '.claude', 'skills');
export const missingSkills = (names, dir = skillsDir()) => names.filter((n) => !there(path.join(dir, n)));

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 180_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? 'git is not installed.' : `git did not finish: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim().split('\n').pop() || `exit code ${r.status}`}`);
  return r.stdout.trim();
}

// Installs the skills in `names` (all of them, unless `names` is given) into `dir`, from the source at the pinned commit.
// `replace(name)` says what to do with a skill that is already there: true = replace, false = keep.
// Returns `{ installed, kept, failed, error }`: `error` is one sentence when the source could not be used at all,
// `failed` is `[{ name, why }]` for a skill that could not be copied. Never throws for a missing network, git or source.
export function installSkills({ source, commit, skills, dir = skillsDir(), replace = () => false }) {
  const out = { installed: [], kept: [], failed: [], error: null };
  const wanted = [];
  for (const name of Object.keys(skills)) {
    if (there(path.join(dir, name)) && !replace(name)) out.kept.push(name);
    else wanted.push(name);
  }
  if (!wanted.length) return out;

  // A temp folder of its own: the clone is untrusted data, only copied from, never run.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-skills-'));
  try {
    const clone = path.join(tmp, 'source');
    git(['clone', '--quiet', '--no-checkout', '--', source, clone]);
    git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', commit], clone);
    if (git(['rev-parse', 'HEAD'], clone) !== commit) throw new Error(`The source is not at the commit ${commit}.`);
    const license = path.join(clone, 'LICENSE');
    if (!fs.lstatSync(license, { throwIfNoEntry: false })?.isFile()) throw new Error('The source has no LICENSE file at the root, so no skill was installed.');
    fs.mkdirSync(dir, { recursive: true });
    for (const name of wanted) {
      const from = path.join(clone, skills[name]);
      const to = path.join(dir, name);
      const next = `${to}.new-${process.pid}`;
      try {
        if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the folder ${skills[name]} is not in the source`);
        fs.rmSync(next, { recursive: true, force: true });
        // A link inside a skill folder could point anywhere: links are left out.
        fs.cpSync(from, next, { recursive: true, filter: (s) => !fs.lstatSync(s).isSymbolicLink() });
        // Upstream has one LICENSE at its root: each copy carries the MIT text.
        if (!there(path.join(next, 'LICENSE'))) fs.copyFileSync(license, path.join(next, 'LICENSE'));
        // Old skill aside first, so a failed swap puts it back.
        const old = `${to}.old-${process.pid}`;
        const had = there(to);
        if (had) fs.renameSync(to, old);
        try { fs.renameSync(next, to); } catch (e) { if (had) fs.renameSync(old, to); throw e; }
        if (had) fs.rmSync(old, { recursive: true, force: true });
        out.installed.push(name);
      } catch (e) {
        fs.rmSync(next, { recursive: true, force: true });
        out.failed.push({ name, why: e.message });
      }
    }
  } catch (e) {
    out.error = e.message;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  return out;
}
