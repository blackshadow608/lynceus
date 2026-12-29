// `npm run -s profile:detect -- [--json] <checkout>`: the profile the repository itself states (docs/profiles.md, "The detector").
// Read-only. Node only picks the Python the app uses; profile-loader/detect.py does the work.
import path from 'node:path';
import { detectText } from '../src/profile.mjs';

const args = process.argv.slice(2);
const dirs = args.filter((a) => a !== '--json');
if (dirs.length !== 1 || dirs[0].startsWith('-')) {
  console.error('Usage: npm run -s profile:detect -- [--json] <checkout>');
  process.exit(1);
}
// `npm run` moves the cwd to this package; `INIT_CWD` is the folder the user ran it from.
const r = await detectText(path.resolve(process.env.INIT_CWD || process.cwd(), dirs[0]), { json: args.includes('--json') });
(r.ok ? process.stdout : process.stderr).write(r.ok ? r.text : `${r.text}\n`);
process.exitCode = r.ok ? 0 : 1;
