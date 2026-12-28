import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

test('when recursive watching fails, nested Markdown changes reach both listeners and stage followers', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'lynceus-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'notes');
  fs.mkdirSync(vault);
  Object.assign(process.env, {
    HOME: root, CODEX_HOME: join(root, 'codex'), LYNCEUS_VAULT: vault,
    LYNCEUS_CONFIG_LOCAL: join(root, 'none.json'), LYNCEUS_SESSIONS: join(root, 'sessions'),
    LYNCEUS_CODEX_SESSIONS: join(root, 'sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: join(root, 'archive'),
  });
  const watch = fs.watch;
  let events;
  try {
    fs.watch = () => { throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); };
    syncBuiltinESMExports();
    events = await import('../src/events.mjs');
  } finally {
    fs.watch = watch;
    syncBuiltinESMExports();
  }
  let changes = 0, stages = 0;
  t.after(events.listen(() => changes++));
  events.onNotesChanged(() => stages++);
  fs.writeFileSync(join(vault, 'ignore.txt'), 'test');
  await sleep(4000);
  assert.deepEqual([changes, stages], [0, 0]);
  fs.mkdirSync(join(vault, 'Plans'));
  fs.writeFileSync(join(vault, 'Plans', 'task.md'), '# Task');
  for (let i = 0; i < 80 && !stages; i++) await sleep(100);
  assert.deepEqual([changes, stages], [1, 1]);
});
