import fs from 'node:fs';
import path from 'node:path';
import { check, noteOf, listPlugins, fileIn } from './plugins.mjs';

// `npm run plugin:check -- <folder>`: docs/extensions.md step 4. Validates a plugin folder before it is copied into the
// active plugins folder (or while it already sits there) without running its command or writing its note. Reuses the same
// manifest rule (`check`, `noteOf`) and the same file resolver (`fileIn`) the server runs on activation, so the two never
// drift apart.

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// `json.page` as a safe path inside `dir`: the syntax check gives the specific reason (`..`, a dot part, a backslash, the
// wrong extension); `fileIn` (shared with `pluginFile`) resolves what is left, so a symlink to another type or out of the
// folder is caught the same way here as at runtime, for a folder that may sit outside the active plugins folder.
function pageProblem(dir, rel) {
  if (typeof rel !== 'string' || !rel) return 'a file name';
  const parts = rel.split('/');
  if (parts.some((s) => !s || s.startsWith('.') || /[\\\0]/.test(s))) return `must stay inside the plugin folder: ${rel}`;
  if (path.extname(rel).toLowerCase() !== '.js') return `must be a .js file: ${rel}`;
  return fileIn(dir, rel) ? null : `was not found: ${rel}`;
}

// The real path of `p`, so a symlink to an installed plugin's folder compares equal to it; `path.resolve` when the path
// cannot be resolved (it does not exist, or a link in it is broken), so a check still runs on a folder that is not yet in place.
const realOrResolved = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// Every other active, installed plugin that already keeps this note (a different folder); null when none does, or the folder
// checked is itself that installed plugin (no restart needed: re-checking a plugin already in place is not a clash with itself).
function noteClash(dir, rel) {
  const here = realOrResolved(dir);
  const other = listPlugins().find((p) => p.note && p.note.toLowerCase() === rel.toLowerCase() && realOrResolved(p.dir) !== here);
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
