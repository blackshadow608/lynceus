// Explicit opt-in only. Link to the installed release so updates also update the guides.
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accessSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from 'node:fs';

const clients = { codex: '.agents', claude: '.claude' };
const selected = [...new Set(process.argv.slice(2))];
if (!selected.length || selected.some(c => !Object.hasOwn(clients, c))) {
  throw Error('Choose one or both clients: npm run skills:link -- codex claude');
}
const plan = [];
for (const client of selected) {
  const root = join(homedir(), clients[client], 'skills');
  for (const name of ['lynceus', 'lynceus-flow', 'lynceus-setup', 'lynceus-retrospective']) {
    const source = fileURLToPath(new URL('../skills/' + name, import.meta.url));
    accessSync(join(source, 'SKILL.md'));
    const target = join(root, name);
    const current = lstatSync(target, { throwIfNoEntry: false });
    if (current && !(current.isSymbolicLink() && resolve(root, readlinkSync(target)) === source)) {
      throw Error('Already exists, left unchanged: ' + target);
    }
    if (!current) plan.push({ target, source });
  }
}
for (const { target, source } of plan) {
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(source, target, 'dir');
  console.log('Linked', target, 'to', source);
}
if (!plan.length) console.log('All selected links already point here.');
