// Start the same server as the stable launcher, without tying it to a terminal.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { config, ROOT } from '../src/config.mjs';
import { setupState } from '../src/setup-state.mjs';

const url = 'http://127.0.0.1:' + config.port;
const get = async route => {
  const res = await fetch(url + route, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw Error(route + ' returned ' + res.status);
  return res.json();
};

async function inspect(pid) {
  let runtime;
  try {
    runtime = await get('/api/runtime');
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false;
    throw Error('Cannot verify the listener at ' + url + '. Leave it running and check your port.', { cause: error });
  }
  if (runtime.root !== ROOT || runtime.vault !== config.vault || runtime.data !== config.dataDir ||
      !Number.isSafeInteger(runtime.pid) || (pid && pid !== runtime.pid)) {
    throw Error('Another instance owns ' + url + '. Leave it running and choose another port.');
  }
  const board = await get('/api/board');
  if (board.setup?.state !== 'ok') throw Error('Board setup incomplete. Run npm run setup.');
  console.log('Board ready at ' + url + ' (PID ' + runtime.pid + ')');
  console.log('Git projects:', board.gitRepos.join(', ') || 'none found');
  console.log('MCP endpoint:', url + '/mcp');
  return true;
}

async function main() {
  const check = process.argv[2] === '--check';
  if (process.argv.length !== (check ? 3 : 2)) throw Error('Use npm run board:start or npm run board:check.');
  if (setupState().state !== 'ok') throw Error('Run npm run setup first.');
  if (await inspect()) return;
  if (check) throw Error('Board unavailable at ' + url + '. Run npm run board:start.');
  mkdirSync(config.dataDir, { recursive: true });
  const log = join(config.dataDir, 'server.log');
  const fd = openSync(log, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, ['src/server.mjs'], { cwd: ROOT, detached: true, stdio: ['ignore', fd, fd] });
  } finally { closeSync(fd); }
  let failure;
  child.on('error', e => { failure = e; });
  child.unref();
  const end = Date.now() + 60000;
  try {
    while (Date.now() < end) {
      await sleep(200);
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode) break;
      if (await inspect(child.pid)) {
        console.log('Log:', log);
        return;
      }
    }
    throw Error('Board did not become ready. See ' + log);
  } catch (error) {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
    throw error;
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
