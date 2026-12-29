import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Skills of the flow: `skills.json`, the install step of `npm run setup` with a local git repo
// as the source (`LYNCEUS_SKILLS_SOURCE`) and a scratch HOME, and the prompt skills test (spec story 35).
// Never the real ~/.claude, never the network.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const { readSkills, skillCalls, unknownSkillCalls } = await import('../src/skills.mjs');
const tracked = JSON.parse(fs.readFileSync(path.join(repo, 'skills.json'), 'utf8'));
const names = Object.keys(tracked.skills);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-skills-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

// A source repo with the layout of skills.json, one LICENSE at the root and none per skill, like upstream.
const LICENSE = 'MIT License\n\nCopyright (c) test\n';
const source = path.join(root, 'source');
fs.mkdirSync(source);
git(source, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(source, 'LICENSE'), LICENSE);
for (const [name, folder] of Object.entries(tracked.skills)) {
  fs.mkdirSync(path.join(source, folder, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(source, folder, 'SKILL.md'), `---\nname: ${name}\n---\nupstream ${name}\n`);
  fs.writeFileSync(path.join(source, folder, 'agents/openai.yaml'), `name: ${name}\n`);
}
git(source, 'add', '-A');
git(source, 'commit', '-q', '-m', 'skills');
const commit = git(source, 'rev-parse', 'HEAD');
// A later commit the pin does not point at: the install must hold the pinned state.
fs.writeFileSync(path.join(source, tracked.skills.tdd, 'SKILL.md'), 'newer than the pin\n');
git(source, 'commit', '-q', '-am', 'later');

let count = 0;
// One scratch HOME per case, with its own TMPDIR (it must be empty again after the run).
function run(args, { input = '', env = {}, prep } = {}) {
  const dir = path.join(root, `case-${++count}`);
  const home = path.join(dir, 'home');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp);
  fs.mkdirSync(path.join(dir, 'projects'));
  fs.mkdirSync(path.join(dir, 'vault'));
  prep?.(home);
  const settings = path.join(dir, 'settings.json');
  const e = { ...process.env, HOME: home, TMPDIR: tmp, LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_SKILLS_SOURCE: source, LYNCEUS_SKILLS_COMMIT: commit, ...env };
  delete e.INIT_CWD;
  // Avoid a Node startup warning when the invoking agent exports both color flags.
  delete e.FORCE_COLOR;
  const base = ['--vault', path.join(dir, 'vault'), '--projects', path.join(dir, 'projects')];
  const r = spawnSync(process.execPath, [path.join(repo, 'src/setup.mjs'), ...base, ...args], { cwd: repo, env: e, input, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, home, tmp, skills: path.join(home, '.claude/skills'), settings };
}
const sectionOf = (out, name) => {
  const lines = out.split('\n');
  const start = lines.indexOf(name);
  return lines.slice(start + 1, lines.indexOf('', start)).map((l) => l.trim()).filter((l) => l !== 'nothing');
};
const skillText = (r, name) => fs.readFileSync(path.join(r.skills, name, 'SKILL.md'), 'utf8');

test('skills.json: a full hash of 40 characters, a source and a folder per skill', () => {
  assert.match(tracked.commit, /^[0-9a-f]{40}$/);
  assert.equal(tracked.source, 'https://github.com/mattpocock/skills');
  for (const must of ['to-spec', 'to-tickets', 'implement', 'code-review', 'tdd', 'grilling', 'handoff', 'setup-matt-pocock-skills']) assert.ok(names.includes(must), must);
  for (const [name, folder] of Object.entries(tracked.skills)) {
    assert.match(folder, /^skills\/[a-z-]+\/[a-z0-9-]+$/, name);
    assert.equal(path.basename(folder), name);
  }
  assert.deepEqual(readSkills({}).skills, tracked.skills);
  assert.throws(() => readSkills({ LYNCEUS_SKILLS_COMMIT: 'abc' }), /40 characters/);
  // Only the first-party guides ship here. Do not vendor any upstream skill.
  const bundled = ['lynceus', 'lynceus-flow', 'lynceus-retrospective', 'lynceus-setup'];
  for (const name of bundled) assert.ok(!names.includes(name));
  assert.deepEqual(fs.readdirSync(repo, { recursive: true }).filter((f) => !f.startsWith('node_modules') && !f.startsWith('.git') && /(^|\/)SKILL\.md$/.test(f)).sort(), bundled.map(name => 'skills/' + name + '/SKILL.md').sort());
});

test('a fresh install copies every listed skill, with the root LICENSE in each, at the pinned commit', () => {
  const r = run(['--yes', '--skills', 'yes']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(fs.readdirSync(r.skills).sort(), [...names].sort());
  for (const name of names) {
    assert.equal(skillText(r, name), `---\nname: ${name}\n---\nupstream ${name}\n`, name);
    assert.equal(fs.readFileSync(path.join(r.skills, name, 'LICENSE'), 'utf8'), LICENSE, name);
    assert.equal(fs.readFileSync(path.join(r.skills, name, 'agents/openai.yaml'), 'utf8'), `name: ${name}\n`);
  }
  const made = sectionOf(r.out, 'Made:');
  for (const name of names) assert.ok(made.includes(`~/.claude/skills/${name}/`), name);
  assert.ok(!r.out.includes('Skills missing'));
  assert.deepEqual(fs.readdirSync(r.tmp), [], 'the temp folder is removed');
  assert.deepEqual(fs.readdirSync(r.skills).filter((f) => f.includes('.new-')), []);
});

test('no: nothing is installed, and the summary names the missing skills and the command', () => {
  const r = run(['--yes', '--skills', 'no']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(path.join(r.home, '.claude')), false);
  assert.match(r.out, /Skipped the optional third-party Claude skills/);
  assert.ok(r.out.includes(`These skills of the flow are not in ~/.claude/skills: ${names.join(', ')}.`), r.out);
  assert.ok(r.out.includes('npm run setup -- --yes --skills yes'));
  assert.ok(sectionOf(r.out, 'Left to do by hand (the steps above):').includes('5. Skills missing'));
});

test('the question: n installs nothing, y installs; an existing skill asks keep or replace and Enter keeps', () => {
  // The flags give the two folders; the three other settings questions get Enter, then comes the skills question.
  const no = run([], { input: '\n\n\nn\n' });
  assert.equal(no.code, 0, no.err);
  assert.ok(no.out.includes('Install them into ~/.claude/skills? [y/n]: '), no.out);
  assert.equal(fs.existsSync(path.join(no.home, '.claude')), false);

  const mine = (home) => {
    fs.mkdirSync(path.join(home, '.claude/skills/tdd'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude/skills/tdd/SKILL.md'), 'mine\n');
  };
  const kept = run([], { input: '\n\n\ny\n\n', prep: mine });
  assert.equal(kept.code, 0, kept.err);
  assert.ok(kept.out.includes('The skill tdd is already in ~/.claude/skills. Keep it or replace it? [keep/replace, Enter keeps]: '), kept.out);
  assert.equal(skillText(kept, 'tdd'), 'mine\n');
  assert.ok(fs.existsSync(path.join(kept.skills, 'to-spec/SKILL.md')));
  assert.ok(sectionOf(kept.out, 'Skipped:').includes('~/.claude/skills/tdd/ (kept, already there)'));

  const replaced = run([], { input: '\n\n\ny\nmaybe\nreplace\n', prep: mine });
  assert.equal(replaced.code, 0, replaced.err);
  assert.match(replaced.out, /Answer keep or replace\./);
  assert.equal(skillText(replaced, 'tdd'), '---\nname: tdd\n---\nupstream tdd\n');
});

test('an existing skill is kept on "keep" and replaced on "replace" (with no question under --yes)', () => {
  const first = run(['--yes', '--skills', 'yes']);
  assert.equal(first.code, 0, first.err);
  fs.writeFileSync(path.join(first.skills, 'tdd/SKILL.md'), 'edited by the user\n');
  fs.writeFileSync(path.join(first.skills, 'tdd/own-note.md'), 'mine\n');
  const env = { HOME: first.home, TMPDIR: first.tmp, LYNCEUS_CONFIG_LOCAL: first.settings, LYNCEUS_SKILLS_SOURCE: source, LYNCEUS_SKILLS_COMMIT: commit };
  const again = (...args) => spawnSync(process.execPath, [path.join(repo, 'src/setup.mjs'), '--yes', ...args], { cwd: repo, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60_000 });

  const keep = again('--skills', 'yes', '--existing', 'keep');
  assert.equal(keep.status, 0, keep.stderr);
  assert.equal(skillText(first, 'tdd'), 'edited by the user\n');
  assert.equal(sectionOf(keep.stdout, 'Skipped:').filter((l) => l.startsWith('~/.claude/skills/')).length, names.length);

  const dflt = again('--skills', 'yes');
  assert.equal(skillText(first, 'tdd'), 'edited by the user\n', 'keep is the default');
  assert.equal(dflt.status, 0);

  const replace = again('--skills', 'yes', '--existing', 'replace');
  assert.equal(replace.status, 0, replace.stderr);
  assert.equal(skillText(first, 'tdd'), '---\nname: tdd\n---\nupstream tdd\n', 'the pinned text, not the later commit');
  assert.equal(fs.existsSync(path.join(first.skills, 'tdd/own-note.md')), false);
  assert.equal(fs.readFileSync(path.join(first.skills, 'tdd/LICENSE'), 'utf8'), LICENSE);
  assert.deepEqual(fs.readdirSync(first.tmp), []);
});

test('a source that cannot be reached ends setup well with the missing list; existing skills stay', () => {
  for (const env of [{ LYNCEUS_SKILLS_SOURCE: path.join(root, 'nowhere') }, { LYNCEUS_SKILLS_COMMIT: 'f'.repeat(40) }]) {
    const r = run(['--yes', '--skills', 'yes'], { env });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /The skills were not installed: .*Setup goes on\./);
    assert.ok(r.out.includes(`not in ~/.claude/skills: ${names.join(', ')}.`), r.out);
    assert.ok(r.out.includes('npm run setup -- --yes --skills yes'));
    assert.match(r.out, /Next: npm run doctor, then npm run board:start \(background\) or npm start \(foreground\)\n$/);
    assert.equal(fs.existsSync(path.join(r.skills)), false);
    assert.deepEqual(fs.readdirSync(r.tmp), []);
    assert.ok(fs.existsSync(path.join(path.dirname(r.settings), 'vault/Workflow/README.md')), 'the rest of setup was done');
  }
  // No git on the PATH: the same.
  const none = run(['--yes', '--skills', 'yes'], { env: { PATH: path.join(root, 'no-bin') } });
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /The skills were not installed: git is not installed\./);
  // A skill folder the source lacks is listed, the others are installed.
  const lacking = path.join(root, 'lacking');
  fs.mkdirSync(lacking);
  git(lacking, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(lacking, 'LICENSE'), LICENSE);
  for (const [name, folder] of Object.entries(tracked.skills)) {
    if (name === 'handoff') continue;
    fs.mkdirSync(path.join(lacking, folder), { recursive: true });
    fs.writeFileSync(path.join(lacking, folder, 'SKILL.md'), `${name}\n`);
  }
  git(lacking, 'add', '-A');
  git(lacking, 'commit', '-q', '-m', 'x');
  const part = run(['--yes', '--skills', 'yes'], { env: { LYNCEUS_SKILLS_SOURCE: lacking, LYNCEUS_SKILLS_COMMIT: git(lacking, 'rev-parse', 'HEAD') } });
  assert.equal(part.code, 0, part.err);
  assert.match(part.out, /The skill handoff was not installed: the folder skills\/productivity\/handoff is not in the source\./);
  assert.ok(part.out.includes('not in ~/.claude/skills: handoff.'), part.out);
  assert.equal(fs.readdirSync(part.skills).length, names.length - 1);
});

test('a wrong value for --skills or --existing is one sentence and exit code 1', () => {
  for (const [args, said] of [
    [['--skills', 'maybe'], 'The flag --skills takes yes or no, and "maybe" is neither.'],
    [['--existing', 'ask'], 'The flag --existing takes keep or replace, and "ask" is neither.'],
  ]) {
    const r = run(['--yes', ...args]);
    assert.equal(r.code, 1);
    assert.equal(r.err, `${said}\n`);
    assert.equal(fs.existsSync(r.settings), false);
  }
});

test('skillCalls: a command after a space, a backtick, "(" or a line start; not a path part', () => {
  assert.deepEqual(skillCalls('/implement x\nrun `/code-review` then (/loop). Not /home/me or {vault}/Plans or a/b or /tmp/x or see /to-tickets.'), ['implement', 'code-review', 'loop', 'to-tickets']);
});

// Spec story 35: every `/name` that a prompt of workflow.json calls is a skill of skills.json, or a Claude Code built-in
// from this short list, with its reason.
const BUILTINS = {
  loop: 'a Claude Code bundled skill: runs a prompt again on an interval; the monitor prompt uses it for a later re-check',
};

test('every skill a prompt of workflow.json calls is in skills.json or a listed built-in', () => {
  const workflow = JSON.parse(fs.readFileSync(path.join(repo, 'workflow.json'), 'utf8'));
  const called = new Set();
  for (const [key, text] of Object.entries(workflow.prompts)) for (const name of skillCalls(text)) called.add(`${key}: ${name}`);
  assert.ok([...called].some((c) => c.endsWith(': implement')), 'the check sees the calls');
  assert.deepEqual(unknownSkillCalls(workflow, names, Object.keys(BUILTINS)), []);
  for (const reason of Object.values(BUILTINS)) assert.ok(reason.length > 20);
  for (const b of Object.keys(BUILTINS)) assert.ok(!names.includes(b), `${b} is a built-in, not a listed skill`);
});

test('a prompt that calls a skill not in the pin fails with the prompt key and the name', () => {
  const workflow = JSON.parse(fs.readFileSync(path.join(repo, 'workflow.json'), 'utf8'));
  workflow.prompts.cleanup += '\nThen run /no-such-skill to finish.';
  assert.deepEqual(unknownSkillCalls(workflow, names, Object.keys(BUILTINS)), [{ key: 'prompts.cleanup', name: 'no-such-skill' }]);
});
