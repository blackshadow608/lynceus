import fs from 'node:fs';
import path from 'node:path';
import { check, noteOf, listPlugins } from './plugins.mjs';

// `npm run plugin:check -- <folder>`: docs/extensions.md step 4. Validates a plugin folder before it is copied into the
// active plugins folder (or while it already sits there) without running its command or writing its note. Reuses the same
// manifest rule (`check`, `noteOf`) the server runs on activation, so the two never drift apart.

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// `json.page` as a safe path inside `dir`, mirroring the escape rules of `pluginFile` (no `..`, no dot part, no backslash, no
// symlink out of the folder) for a folder that may sit outside the active plugins folder, where `pluginFile` cannot look.
function pageProblem(dir, rel) {
  if (typeof rel !== 'string' || !rel) return 'a file name';
  const parts = rel.split('/');
  if (parts.some((s) => !s || s.startsWith('.') || /[\\\0]/.test(s))) return `must stay inside the plugin folder: ${rel}`;
  if (path.extname(rel).toLowerCase() !== '.js') return `must be a .js file: ${rel}`;
  try {
    const root = fs.realpathSync(dir), real = fs.realpathSync(path.join(dir, ...parts));
    if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile()) return `was not found: ${rel}`;
  } catch { return `was not found: ${rel}`; }
  return null;
}

// Every other active, installed plugin that already keeps this note (a different folder); null when none does, or the folder
// checked is itself that installed plugin (no restart needed: re-checking a plugin already in place is not a clash with itself).
function noteClash(dir, rel) {
  const here = path.resolve(dir);
  const other = listPlugins().find((p) => p.note && p.note.toLowerCase() === rel.toLowerCase() && path.resolve(p.dir) !== here);
  return other || null;
}

// `{ ok, errors }`. Read-only: no command runs, no note is touched, whatever the folder holds.
export function checkPlugin(dir) {
  if (!isDir(dir)) return { ok: false, errors: [`"${dir}" is not a folder`] };
  const name = path.basename(dir);
  const errors = [];
  if (!/^[a-z0-9-]+$/.test(name)) errors.push(`the folder name must be lower-case letters, digits and "-": "${name}"`);
  let text;
  try { text = fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'); }
  catch { return { ok: false, errors: [...errors, 'plugin.json was not found'] }; }
  let json;
  try { json = JSON.parse(text); }
  catch (e) { return { ok: false, errors: [...errors, `plugin.json is not valid JSON: ${e.message}`] }; }

  const why = check(dir, json);
  if (why) { errors.push(why); return { ok: false, errors }; }

  const n = noteOf(json.note);
  const clash = noteClash(dir, n.rel);
  if (clash) errors.push(`"note" ${n.rel} is already kept by the plugin "${clash.name}" (${clash.dir})`);

  if (json.page !== 'builtin:tasks') {
    const p = pageProblem(dir, json.page);
    if (p) errors.push(`"page" ${p}`);
  }

  return { ok: errors.length === 0, errors };
}
