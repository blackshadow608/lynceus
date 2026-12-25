// `npm run plugin:check -- <folder>`: read-only, docs/extensions.md step 4. See src/plugin-check.mjs for the rule.
import path from 'node:path';
import { checkPlugin } from '../src/plugin-check.mjs';

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: npm run plugin:check -- <folder>');
  process.exit(1);
}

// `npm run` sets the process cwd to the package root; `INIT_CWD` is the folder the user ran it from, so a relative
// argument resolves against the shell's working folder, not the repo root.
const dir = path.resolve(process.env.INIT_CWD || process.cwd(), arg);
const { ok, errors } = checkPlugin(dir);
if (ok) {
  console.log(`${dir}: ok`);
  process.exit(0);
}
console.error(`${dir}:`);
for (const e of errors) console.error(`  - ${e}`);
process.exit(1);
