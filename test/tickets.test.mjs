import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// `npm run -s tickets`: text from the same items the Queue page shows; read-only.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-tickets-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
fs.cpSync(path.resolve('test/fixtures/vault'), vault, { recursive: true });
fs.mkdirSync(path.join(root, 'projects', 'app'), { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
  LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: path.join(root, 'gh.json'),
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const issues = path.join(vault, 'Plans/app/board/issues');
fs.writeFileSync(path.join(issues, '02-ready.md'), '# 02 — Ready one\n\n**Status:** ready-for-agent\n**Blocked by:** none\n**Repo:** app\n**Model:** sonnet\n**Effort:** medium\n\n## Done when\n\n- [ ] works\n');
fs.writeFileSync(path.join(issues, '03-blocked.md'), '# 03 — Blocked one\n\n**Status:** ready-for-agent\n**Blocked by:** 02\n**Repo:** app\n**Model:** sonnet\n**Effort:** low\n\n## Done when\n\n- [ ] works\n');

fs.writeFileSync(path.join(issues, '04-human.md'), '# 04 — Human one\n\n**Status:** needs-human (pick the table)\n**Blocked by:** none\n**Repo:** app\n**Model:** sonnet\n**Effort:** low\n\n## Done when\n\n- [ ] works\n');
fs.writeFileSync(path.join(issues, '05-broken.md'), '# 05 — Broken one\n\n**Status:** ready-for-agent\n**Blocked by:** 99\n**Repo:** app\n**Model:** sonnet\n**Effort:** low\n\n## Done when\n\n- [ ] works\n');
fs.writeFileSync(path.join(issues, '06-norepo.md'), '# 06 — No folder\n\n**Status:** ready-for-agent\n**Blocked by:** none\n**Repo:** nowhere\n**Model:** sonnet\n**Effort:** low\n\n## Done when\n\n- [ ] works\n');

const { ticketsText } = await import('../src/tickets.mjs');
// the command sets this itself; the in-process calls stand for the command and must not start a gh ask
(await import('../src/stagegit.mjs')).prCacheOnly();

const snapshot = () => fs.readdirSync(issues).map((n) => fs.readFileSync(path.join(issues, n), 'utf8')).join('\n');

test('a ready ticket, a blocked one and one with missing fields', () => {
  const before = snapshot();
  const { text, code } = ticketsText('app/board');
  assert.equal(code, 0);
  assert.match(text, /^feature: Board\nstage: /);
  const block = (n) => text.split('\n\n').find((b) => b.includes(`ticket: ${n} `));
  const ready = block('02');
  assert.match(ready, /Ready one/);
  assert.match(ready, /model \/ effort: sonnet \/ medium \(set in the note\)/);
  assert.match(ready, /\n  ready$/);
  assert.doesNotMatch(ready, /missing:/);
  const blocked = block('03');
  assert.match(blocked, /blocked by: 02/);
  assert.match(blocked, /\n  starts when 02 is done$/);
  assert.doesNotMatch(blocked, /Cannot start/);
  const bare = block('01');
  assert.match(bare, /missing: \*\*Blocked by:\*\*, \*\*Repo:\*\*, \*\*Model:\*\*, \*\*Effort:\*\*, ## Done when boxes/);
  assert.match(bare, /research: /);
  assert.equal(snapshot(), before, 'writes nothing');
});

test('a normal wait is no "Cannot start"; a real fault is', () => {
  const { text } = ticketsText('app/board');
  const block = (n) => text.split('\n\n').find((b) => b.includes(`ticket: ${n} `));
  assert.match(block('04'), /\n  waits: needs you$/);
  assert.doesNotMatch(block('04'), /Cannot start/);
  assert.match(block('05'), /\n  Cannot start: blocked by 99, no such ticket$/);
  assert.match(block('06'), /\n  Cannot start: .*(folder|worktree)/);
  assert.doesNotMatch(block('02'), /Cannot start/);
  assert.doesNotMatch(text.replace(/Cannot start: [^\n]*/g, ''), /Cannot start/);
});

test('the command never runs gh, also for a feature with a **PR:** line', async () => {
  const url = 'https://github.com/o/app/pull/7';
  fs.writeFileSync(path.join(vault, 'Plans/app/prf.md'), `# Prf\n\n**Repo:** app\n**PR:** ${url}\n\n## Tasks\n`);
  fs.writeFileSync(path.join(root, 'gh.json'), JSON.stringify({ [url]: { state: 'OPEN', reviewDecision: '' } }));
  // The PR is asked only when every ticket is done and the last round is clean (`reviewed`).
  fs.mkdirSync(path.join(vault, 'Plans/app/prf/issues'), { recursive: true });
  fs.mkdirSync(path.join(vault, 'Plans/app/prf/reviews'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Plans/app/prf/issues/01-one.md'), '# 01 — One\n\n**Status:** done\n**Repo:** app\n');
  fs.writeFileSync(path.join(vault, 'Plans/app/prf/reviews/round-1.md'), '# Review round 1\n\n**Round:** 1\n\n## Comments\n\n- [x] ok ✅ 2026-12-02\n');
  // The command line only: the server imports `ticketsText` and keeps its PR polling (docs/mcp.md), so run the file itself.
  const out = execFileSync(process.execPath, [path.resolve('src/tickets.mjs'), 'app/prf'], { env: process.env, encoding: 'utf8', timeout: 30_000 });
  assert.match(out, /^feature: /);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(fs.existsSync(`${path.join(root, 'gh.json')}.calls`), false, 'gh was called');
});

test('the end of a key is enough; an unknown or empty key lists the keys, code 1', () => {
  assert.equal(ticketsText('board').code, 0);
  for (const arg of ['nope/none', '']) {
    const r = ticketsText(arg);
    assert.equal(r.code, 1);
    assert.match(r.text, /Keys:\n  app\/board/);
  }
});
