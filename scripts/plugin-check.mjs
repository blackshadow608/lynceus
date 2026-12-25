// `npm run plugin:check -- <folder>`: read-only, docs/extensions.md step 4. See src/plugin-check.mjs for the rule.
import path from 'node:path';
import { checkPlugin } from '../src/plugin-check.mjs';

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: npm run plugin:check -- <folder>');
  process.exit(1);
}

const dir = path.resolve(arg);
const { ok, errors } = checkPlugin(dir);
if (ok) {
  console.log(`${dir}: ok`);
  process.exit(0);
}
console.error(`${dir}:`);
for (const e of errors) console.error(`  - ${e}`);
process.exit(1);
