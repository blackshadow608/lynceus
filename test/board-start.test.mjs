import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

test('background board survives the launcher, refuses a different listener and reuses its own PID', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'board-start-')));
  let cleanup;
  t.after(async () => {
    if (cleanup) await cleanup();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const other = createServer((_, res) => res.end('{}'));
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => other.close());
  const port = other.address().port;
  const env = {
    HOME: home, PATH: process.env.PATH, LYNCEUS_PORT: String(port), CODEX_HOME: join(home, 'codex'),
    LYNCEUS_CONFIG_LOCAL: join(home, 'none.json'), LYNCEUS_PROJECTS: join(home, 'projects'),
    LYNCEUS_DATA: join(home, 'data'), LYNCEUS_VAULT: join(home, 'notes'), LYNCEUS_PROFILES: join(home, 'profiles'),
    LYNCEUS_PLUGINS: join(home, 'plugins'), LYNCEUS_PLUGIN_MANAGED: join(home, 'managed'),
    LYNCEUS_PLUGIN_STAGING: join(home, 'staging'), LYNCEUS_CLAUDE: '/usr/bin/false', LYNCEUS_CODEX: '/usr/bin/false',
  };
  const run = (...args) => promisify(execFile)(process.execPath, ['scripts/board-start.mjs', ...args], { env, timeout: 20000 });
  await assert.rejects(run(), /run setup first/);
  fs.mkdirSync(join(env.LYNCEUS_VAULT, 'Workflow'), { recursive: true });
  await assert.rejects(run(), /Another instance/);
  assert.ok(other.listening);
  await new Promise(resolve => other.close(resolve));
  await assert.rejects(run('--check'), /Board unavailable/);
  const started = await run();
  const url = 'http://127.0.0.1:' + port + '/api/runtime';
  const runtime = await (await fetch(url)).json();
  assert.equal(runtime.data, env.LYNCEUS_DATA);
  assert.ok(runtime.pid > 1);
  cleanup = async () => {
    const current = await (await fetch(url)).json();
    assert.equal(current.pid, runtime.pid);
    assert.equal(current.data, env.LYNCEUS_DATA);
    process.kill(runtime.pid, 'SIGTERM');
    for (let i = 0; i < 50; i++) {
      await sleep(50);
      try { process.kill(runtime.pid, 0); } catch { return; }
    }
    assert.fail('scratch server did not stop');
  };
  assert.ok(started.stdout.includes('PID ' + runtime.pid));
  assert.ok((await run('--check')).stdout.includes('PID ' + runtime.pid));
  assert.ok((await run()).stdout.includes('PID ' + runtime.pid));
});
