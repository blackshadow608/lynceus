// Read-only environment checks before starting parallel workers or release tests.
import { spawnSync } from 'node:child_process';
const python = process.env.PYTHON || 'python3';
const probe = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 });
const checks = [
  ['Node 24+', Number(process.versions.node.split('.')[0]) >= 24],
  ['Git checkout', probe('git', ['rev-parse', '--is-inside-work-tree']).stdout?.trim() === 'true'],
  ['Python 3.11+ and pytest (set PYTHON)', probe(python, ['-c', 'import sys, pytest; sys.exit(sys.version_info < (3, 11))']).status === 0],
];
for (const [label, ok] of checks) console.log((ok ? 'OK ' : 'Missing ') + label);
if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
if (process.platform !== 'win32') {
  const limit = probe('sh', ['-c', 'ulimit -n']).stdout?.trim();
  if (Number(limit) < 1024) console.warn('Low file descriptor limit (' + limit + '). Run focused tests or raise the soft limit before a full suite.');
}
