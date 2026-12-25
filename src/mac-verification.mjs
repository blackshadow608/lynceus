import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Test only an already fetched, verified release object. Never check it out in the
// running server's folder. Keep the tests away from the live vault and credentials.
export function verifyMac(root, sha) {
  if (process.platform !== 'darwin') throw Error('Run the stable installer on macOS');
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Expected the full tested SHA');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mac-'));
  const clone = path.join(temp, 'source');
  const home = path.join(temp, 'home');
  fs.mkdirSync(home);
  const env = { HOME: home, PATH: process.env.PATH, TMPDIR: temp, LANG: 'en_US.UTF-8',
    PYTHON: process.env.PYTHON || 'python3', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding:'utf8', stdio:'pipe' }).trim();
  try {
    git(root, 'clone', '--no-hardlinks', '--no-checkout', '--', root, clone);
    git(clone, 'checkout', '--detach', sha);
    const clean = () => {
      if (git(clone, 'rev-parse', 'HEAD') !== sha || git(clone, 'status', '--porcelain'))
        throw Error('Candidate changed during macOS verification');
    };
    clean();
    // Keep installer stdout reserved for its JSON result.
    execFileSync(process.execPath, ['scripts/release.mjs','verify'], {cwd:clone,env,stdio:['ignore',2,2],timeout:1800000});
    clean();
    return { platform:'darwin', status:'passed', sha, at:new Date().toISOString() };
  } finally {
    fs.rmSync(temp, {recursive:true,force:true});
  }
}

export function macFile(data, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Expected a full SHA');
  return path.join(data,'verified-mac',sha + '.json');
}
