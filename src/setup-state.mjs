import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

export const SETUP_COMMAND = 'npm run setup';

// Where a new user stands: no vault set, a vault folder that is missing, a vault with no `Workflow/` folder, or ok.
// Read from disk on every call, so the answer is right the moment the setup has run. Writes nothing.
export function setupState(vault = config.vault) {
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  if (!vault) return { state: 'no-vault', text: 'No notes folder is set.', command: SETUP_COMMAND };
  if (!isDir(vault)) return { state: 'vault-missing', text: `The notes folder ${vault} does not exist.`, command: SETUP_COMMAND };
  if (!isDir(path.join(vault, 'Workflow'))) return { state: 'no-workflow', text: `The notes folder ${vault} has no Workflow folder.`, command: SETUP_COMMAND };
  return { state: 'ok' };
}
