import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('local skills resolve the shipped guides, repeat safely and never overwrite a user skill', t => {
  const home = fs.mkdtempSync(join(tmpdir(), 'lynceus-skills-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, ['scripts/link-skills.mjs', ...args], { env: { ...process.env, HOME: home } }).status;
  const codex = join(home, '.agents/skills'), claude = join(home, '.claude/skills');
  assert.equal(run('other'), 1);
  assert.equal(run('codex'), 0);
  assert.equal(fs.existsSync(claude), false);
  assert.equal(run('codex', 'claude'), 0);
  assert.equal(run('claude', 'codex'), 0);
  for (const root of [codex, claude]) {
    for (const name of ['lynceus', 'lynceus-flow', 'lynceus-setup', 'lynceus-retrospective']) {
      assert.ok(fs.readFileSync('INSTALL.md', 'utf8').includes('`' + name + '`'), name);
      const dir = fs.realpathSync(join(root, name));
      assert.equal(dir, fs.realpathSync(join('skills', name)));
      const text = fs.readFileSync(join(dir, 'SKILL.md'), 'utf8');
      assert.ok(text.includes('name: ' + name + '\n'));
      for (const [, ref] of text.matchAll(/\]\(([^)]+)\)/g)) assert.ok(fs.statSync(resolve(dir, ref)).isFile());
    }
  }
  fs.unlinkSync(join(codex, 'lynceus'));
  const owned = join(claude, 'lynceus-setup');
  fs.unlinkSync(owned);
  fs.writeFileSync(owned, 'personal');
  assert.equal(run('codex', 'claude'), 1);
  assert.equal(fs.readFileSync(owned, 'utf8'), 'personal');
  assert.equal(fs.existsSync(join(codex, 'lynceus')), false);
});
