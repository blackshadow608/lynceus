import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The PR step of the review: "Open PR ›" (offered only with the profile's `[review] pr`), "Read PR comments ›" (open PR
// review comments become a round, from a fixture of `gh api graphql`), and the push rule of the fix prompts.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-prcomments-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
const ghState = path.join(root, 'gh.json');
fs.mkdirSync(profiles, { recursive: true });
fs.mkdirSync(vault, { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: ghState,
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles,
});
const { prLines, readPrComments } = await import('../src/prcomments.mjs');
const { feature, fixRounds, fixItems } = await import('../src/model.mjs');
const { settleProfiles } = await import('../src/profile.mjs');
const { scanVault } = await import('../src/vault.mjs');

const PR = 'https://github.com/acme/app/pull/7';
const fixture = () => JSON.parse(fs.readFileSync(path.resolve('test/fixtures/pr/comments.json'), 'utf8'));
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const read = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const setGh = (graphql) => fs.writeFileSync(ghState, JSON.stringify({ graphql }));
const setProfile = (name, config) => fs.writeFileSync(path.join(profiles, `${name}.json`), JSON.stringify({ config }));

// Repo `app` with a remote and a worktree `app-feat` on branch `me-feat`.
function repo(name) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', `https://github.com/acme/${name}.git`);
  git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', path.join(projects, `${name}-feat`));
}
repo('app');

// The feature `app/feat`: one done ticket and a clean round 1, unless told otherwise.
function feat({ head = '', ticket = 'done', round = ['- [x] fixed ✅ 2026-12-06'] } = {}) {
  fs.rmSync(path.join(vault, 'Plans'), { recursive: true, force: true });
  put('Plans/app/feat.md', `# Feat\n\n**Repo:** app\n${head}\n## Worktrees\n\n- app: ${path.join(projects, 'app-feat')} — branch me-feat\n`);
  put('Plans/app/feat/issues/01-t.md', `# 01 — t\n\n**Status:** ${ticket}\n`);
  if (round) put('Plans/app/feat/reviews/round-1.md', `# Review round 1 — Feat\n\n**Round:** 1\n**Date:** 2026-12-06\n\n## Comments\n\n${round.join('\n')}\n`);
}
const page = async () => { feature('app/feat', { visit: false }); await settleProfiles(); return feature('app/feat', { visit: false }).review; };

beforeEach(() => { setGh({ [PR]: fixture() }); setProfile('app', { review: { pr: '/prepare-pr' } }); });
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('prLines: unresolved, not outdated threads and review bodies with text; one line each with its link', () => {
  const lines = prLines(fixture()).map((x) => x.line);
  assert.deepEqual(lines, [
    `This drops the error. Return it to the caller instead. (src/a.mjs:12) — ${PR}#discussion_r101`,
    `- [ ] #ai Typo here (README.md:4) — ${PR}#discussion_r104`,
    `Please add a test for the error path. (review: changes requested) — ${PR}#pullrequestreview-201`,
    `One more thing: name the flag. (review) — ${PR}#pullrequestreview-204`,
  ]);
  const seen = new Set([`${PR}#discussion_r101`, `${PR}#pullrequestreview-204`]);
  assert.deepEqual(prLines(fixture(), seen).map((x) => x.url), [`${PR}#discussion_r104`, `${PR}#pullrequestreview-201`]);
  assert.match(prLines({ reviewThreads: { nodes: [{ path: 'a', line: 1, comments: { nodes: [{ body: 'x'.repeat(500), url: `${PR}#discussion_r1` }] } }] } })[0].line, /^x{299}… \(a:1\)/);
});

test('Read PR comments: a new round with a PR line, one comment line each; a second read writes nothing', async () => {
  feat({ head: `**PR:** ${PR}\n` });
  const out = await readPrComments({ key: 'app/feat', expect: 2 });
  assert.equal(out.count, 4);
  assert.equal(out.round, 2);
  const md = read('Plans/app/feat/reviews/round-2.md');
  assert.match(md, /^# Review round 2 — Feat$/m);
  assert.match(md, new RegExp(`^\\*\\*PR:\\*\\* ${PR}$`, 'm'));
  assert.match(md, /^\*\*Date:\*\* 2026-12-07$/m);
  const lines = md.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, 4);
  assert.equal(lines[0], `- [ ] This drops the error. Return it to the caller instead. (src/a.mjs:12) — ${PR}#discussion_r101`);
  // The round write takes the list marker out of a comment's words and the `#` off an agent tag.
  assert.equal(lines[1], `- [ ] ai Typo here (README.md:4) — ${PR}#discussion_r104`);
  // The round reads back as open comments with its PR.
  const f = scanVault().features.find((x) => x.key === 'app/feat');
  assert.deepEqual(f.rounds[0].prs, [PR]);
  assert.equal(f.rounds[0].comments.length, 4);

  const again = await readPrComments({ key: 'app/feat', expect: 3 });
  assert.deepEqual(again, { count: 0, text: 'No new PR comments.' });
  assert.ok(!fs.existsSync(path.join(vault, 'Plans/app/feat/reviews/round-3.md')));

  // A new review: only its comment becomes round 3.
  const next = fixture();
  next.reviews.nodes.push({ state: 'COMMENTED', body: 'New one.', url: `${PR}#pullrequestreview-300` });
  setGh({ [PR]: next });
  const third = await readPrComments({ key: 'app/feat', expect: 3 });
  assert.equal(third.count, 1);
  assert.deepEqual(read('Plans/app/feat/reviews/round-3.md').split('\n').filter((l) => l.startsWith('- ')), [`- [ ] New one. (review) — ${PR}#pullrequestreview-300`]);
});

test('Read PR comments: no PR line, a gh error and a stale page write nothing', async () => {
  feat();
  await assert.rejects(readPrComments({ key: 'app/feat' }), /no \*\*PR:\*\* line/);
  feat({ head: `**PR:** ${PR}\n` });
  setGh({ [PR]: { error: 'HTTP 401: Bad credentials' } });
  await assert.rejects(readPrComments({ key: 'app/feat', expect: 2 }), /Bad credentials/);
  setGh({});
  await assert.rejects(readPrComments({ key: 'app/feat', expect: 2 }), /Could not resolve/);
  setGh({ [PR]: fixture() });
  await assert.rejects(readPrComments({ key: 'app/feat', expect: 5 }), /Another round was saved/);
  assert.deepEqual(fs.readdirSync(path.join(vault, 'Plans/app/feat/reviews')), ['round-1.md']);
});

test('fix prompts: a round from a PR pushes to the PR branch; every other round says "Do not push"', async () => {
  feat({ head: `**PR:** ${PR}\n`, round: ['- [ ] my own comment'] });
  await readPrComments({ key: 'app/feat', expect: 2 });
  const batch = Object.fromEntries(fixRounds('app/feat').items.filter((i) => i.kind === 'batch').map((i) => [i.round, i.prompt]));
  assert.match(batch[1], /Do not push\./);
  assert.doesNotMatch(batch[1], /git push/);
  assert.match(batch[2], new RegExp(`This round comes from the PR ${PR}: push your commits to the PR branch`));
  assert.doesNotMatch(batch[2], /Do not push/);
  const one = fixItems('app/feat').items;
  assert.match(one.find((i) => i.round === 1).prompt, /Do not push\./);
  assert.match(one.find((i) => i.round === 2).prompt, /push your commits to the PR branch/);
});

test('Open PR: offered with a [review] pr step, a remote, every ticket done and a clean last round', async () => {
  feat();
  let r = await page();
  assert.equal(r.pr.open, true);
  assert.equal(r.pr.step, '/prepare-pr');
  assert.equal(r.pr.item, 'open PR');
  assert.match(r.pr.prompt, /Run this repo's PR step: `\/prepare-pr`\. It is a skill: use it\./);
  assert.match(r.pr.prompt, /pushes this branch \(me-feat\)/);
  assert.match(r.pr.prompt, /`\*\*PR:\*\* <url>` to the home note/);
  assert.match(r.pr.prompt, new RegExp(`Home note: ${vault}/Plans/app/feat\\.md`));

  setProfile('app', { review: { pr: 'gh pr create --draft --fill' } });
  r = await page();
  assert.match(r.pr.prompt, /`gh pr create --draft --fill`\. It is a shell command: run it in this folder\./);

  feat({ round: ['- [ ] still open'] });
  r = await page();
  assert.equal(r.pr.open, false);
  assert.match(r.pr.why, /open comments/);
  feat({ ticket: 'doing' });
  assert.equal((await page()).pr.open, false);
  feat({ round: null });
  assert.equal((await page()).pr.open, false);

  // With a PR link: no Open PR, the link is there for "Read PR comments".
  feat({ head: `**PR:** ${PR}\n` });
  r = await page();
  assert.equal(r.pr.open, false);
  assert.deepEqual(r.pr.urls, [PR]);
  assert.equal(r.pr.prompt, null);
});

test('Open PR: a repo whose profile has no [review] pr gets no PR button', async () => {
  setProfile('app', { git: { base: 'origin/main' } });
  feat();
  const r = await page();
  assert.equal(r.pr.step, null);
  assert.equal(r.pr.open, false);
  assert.equal(r.pr.prompt, null);
  assert.equal(r.pr.remote, true);
});
