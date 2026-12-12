import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { sessionKey } from './session-id.mjs';

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function source(provider, nativeId, projectDir, file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (!stat?.isFile()) return null;
  return { id: sessionKey(provider, nativeId), provider, projectDir, file, mtime: Math.floor(stat.mtimeMs), size: stat.size };
}

function* claudeFiles() {
  for (const dir of entries(config.claudeProjects)) {
    if (!dir.isDirectory()) continue;
    const root = path.join(config.claudeProjects, dir.name);
    for (const entry of entries(root)) {
      if (!entry.name.endsWith('.jsonl')) continue;
      const log = source('claude', entry.name.slice(0, -6), dir.name, path.join(root, entry.name));
      if (log) yield log;
    }
  }
}

// Both Codex's dated sessions directory and its flat archive use a UUID in the rollout name.
const ROLLOUT = /^rollout-.*-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i;

function* codexFiles(dir) {
  for (const entry of entries(dir)) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { yield* codexFiles(file); continue; }
    const id = ROLLOUT.exec(entry.name)?.[1];
    if (!id) continue;
    const log = source('codex', id, 'codex', file);
    if (log) yield log;
  }
}

export function sessionFiles() {
  const logs = new Map();
  for (const log of [...claudeFiles(), ...codexFiles(config.codexSessions), ...codexFiles(config.codexArchivedSessions)]) {
    const current = logs.get(log.id);
    if (!current || log.mtime > current.mtime ||
      (log.mtime === current.mtime && (log.size > current.size || (log.size === current.size && log.file < current.file)))) logs.set(log.id, log);
  }
  return logs.values();
}
