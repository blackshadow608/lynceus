import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' });
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const check = (ok, message) => { if (!ok) throw new Error(message); };
const clean = () => check(!git('status', '--porcelain'), 'Commit or move local changes first.');
const version = /^v\d+\.\d+\.\d+$/;
const [mode, requested, ...extra] = process.argv.slice(2);
const head = () => git('rev-parse', 'HEAD');
const original = head();
const previous = 'refs/lynceus/previous';
const manifest = (ref) => JSON.parse(git('show', ref + ':package.json'));

function verify() {
  run(process.execPath, '--test', '--test-concurrency=4', 'test/*.test.mjs');
  run(process.env.PYTHON || 'python3', '-m', 'pytest', '-q', 'profile-loader/tests');
}
function release() {
  check(!extra.length, 'Too many arguments.');
  if (mode === 'verify' && !requested) return verify();
  clean();
  if (mode === 'publish' && !requested) {
    const tag = 'v' + JSON.parse(readFileSync('package.json')).version;
    check(version.test(tag), 'Set a stable package version first.');
    run('git', 'fetch', '--no-tags', 'origin', 'main');
    git('merge-base', '--is-ancestor', 'FETCH_HEAD', original);
    check(!git('ls-remote', '--tags', 'origin', 'refs/tags/' + tag), 'Already published. Bump package.json.');
    verify();
    clean();
    check(head() === original, 'Checkout changed during verification.');
    run('git', 'push', '--atomic', 'origin', original + ':refs/heads/main', original + ':refs/tags/' + tag);
    return;
  }
  let target;
  if (mode === 'rollback' && !requested) {
    target = git('rev-parse', '--verify', previous + '^{commit}');
  } else {
    check(mode === 'update' && (!requested || version.test(requested)), 'Expected update [vX.Y.Z], rollback, verify or publish.');
    run('git', 'fetch', '--no-tags', 'origin', 'main');
    const main = git('rev-parse', 'FETCH_HEAD');
    const tags = git('ls-remote', '--tags', '--refs', '--sort=-version:refname', 'origin', 'refs/tags/v*')
      .split('\n').map((line) => line.split('refs/tags/')[1]).filter((tag) => tag && version.test(tag));
    const tag = requested || tags[0];
    check(tags.includes(tag), 'No matching stable release on origin.');
    run('git', 'fetch', '--no-tags', 'origin', 'refs/tags/' + tag + ':refs/tags/' + tag);
    target = git('rev-parse', 'refs/tags/' + tag + '^{commit}');
    git('merge-base', '--is-ancestor', target, main);
    check('v' + manifest(target).version === tag, 'Tag and package version disagree.');
    if (!requested) git('merge-base', '--is-ancestor', original, target);
  }
  if (target === original) return console.log('Already on this release.');
  check(!git('ls-tree', '--name-only', target, '--', 'config.local.json', 'data'), 'Release contains local data paths.');
  clean();
  check(head() === original, 'Checkout changed during update.');
  run('git', 'checkout', '--no-overwrite-ignore', '--detach', target);
  git('update-ref', previous, original);
  console.log('Installed v' + manifest(target).version + '. Restart Lynceus. To undo: npm run rollback');
}
try { release(); } catch (error) { console.error(error.message); process.exitCode = 1; }
