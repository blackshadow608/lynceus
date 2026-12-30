import path from 'node:path';
import { config } from './config.mjs';
import { allRuns, allSessions } from './store.mjs';
import { codexLives } from './codex-runtime.mjs';
import { matchesSessionId } from './session-id.mjs';
import { linkContext, reasonsFor } from './links.mjs';

// The vault repo a working directory belongs to. Worktrees are named `<repo>-<suffix>`.
function repoOf(cwd, repos) {
  if (!cwd) return null;
  const segs = cwd.split('/').filter(Boolean).reverse();
  const byLen = [...repos].sort((a, b) => b.length - a.length);
  for (const s of segs) for (const r of byLen) if (s === r || s.startsWith(r + '-')) return r;
  return path.basename(cwd);
}

// Map a file path to its vault-relative path. Repos reach the vault through the
// `.claude/work` and `plans` symlinks, so those paths count too.
function vaultRel(p, s) {
  if (config.vault && p.startsWith(config.vault + '/')) return p.slice(config.vault.length + 1);
  const w = p.match(/\/\.claude\/work\/(.+)$/);
  if (w) return `Work/${s.repo}/${w[1]}`;
  if (s.cwd && p.startsWith(s.cwd + '/plans/')) return `Plans/${s.repo}/${p.slice(s.cwd.length + 7)}`;
  return null;
}

function loadSessions(repos) {
  const runs = allRuns();
  const claudeRuns = Object.values(runs).filter((r) => r.provider === 'claude');
  const indexed = allSessions();
  // A turn can be working before its first log is indexed. The owning app-server
  // is authoritative even when a test board watches a separate log directory.
  const seen = new Set(indexed.map((s) => s.id));
  const pending = new Set(codexLives().filter((l) => ['working', 'waiting'].includes(l.agent)).map((l) => l.id));
  for (const run of Object.values(runs)) {
    const id = run.session_id;
    if (seen.has(id) || run.provider === 'claude') continue;
    const external = run.provider !== 'codex';
    if (!external && !pending.has(id)) continue;
    // External commands have no transcript. Keep their saved launch record available
    // even after a restart or removal of the local executor configuration.
    indexed.push({
      id, nativeId: run.native_id, provider: run.provider, cwd: run.cwd, model: run.model,
      startTs: run.started_at, endTs: run.started_at, firstPrompt: run.prompt, prompts: 1,
      tokens: { input: null, output: null }, activeMs: 0, toolCalls: 0, errors: 0,
      filesRead: [], filesWritten: [], signals: [], subagents: [], tools: {}, skills: [], commands: [],
      pendingLog: !external, external,
    });
  }
  return indexed.map((s) => {
    s.run = runs[s.id] || (s.provider === 'claude' && claudeRuns.find((r) => matchesSessionId(s.id, r.session_id))) || null;
    s.repo = repoOf(s.cwd, repos);
    s.refsW = s.filesWritten.map((p) => vaultRel(p, s)).filter(Boolean);
    s.refsR = s.filesRead.map((p) => vaultRel(p, s)).filter(Boolean);
    s.refsM = (s.filesMentioned || []).map((p) => vaultRel(p, s)).filter(Boolean);
    return s;
  });
}

// Share one snapshot and the same tie order between workflow validation and launch.
export function sessionLinks({ features, repos }) {
  const sessions = loadSessions(repos);
  const ctx = linkContext(features, { projects: config.projectsDir });
  const links = new Map();
  function forFeature(f) {
    if (!links.has(f)) {
      const rows = [];
      for (const session of sessions) {
        const reasons = reasonsFor(session, f, ctx);
        if (reasons.length) rows.push({ session, cwd: session.cwd, reasons });
      }
      rows.sort((a, b) => (b.session.endTs || '').localeCompare(a.session.endTs || ''));
      links.set(f, rows);
    }
    return links.get(f);
  }
  return { sessions, ctx, forFeature };
}
