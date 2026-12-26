// The repo named by a `queue_runs` `scope` (`<repo>/<slug>`, `fix:<key>`, `fixall:<key>`, `repo:<name>`) or a
// `runs`/`sessions` `feature_key` (`<repo>/<slug>`, or the sentinel `queue` for a queue-started session, which
// names no repository): strip a leading `fix:`/`fixall:`, then take the part before the first `/`, or, for
// `repo:<name>`, `<name>` directly.
export function repoOfScope(scope) {
  const s = String(scope || '');
  if (s === 'queue') return null;
  if (s.startsWith('repo:')) return s.slice(5) || null;
  const stripped = s.startsWith('fixall:') ? s.slice(7) : s.startsWith('fix:') ? s.slice(4) : s;
  return stripped.split('/')[0] || null;
}
