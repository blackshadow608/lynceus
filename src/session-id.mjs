const CODEX_PREFIX = 'codex:';

// Keep existing Claude keys for saved links, runs and queue state. Codex always uses a full key.
export function sessionKey(provider, nativeId) {
  if (provider === 'codex') return CODEX_PREFIX + nativeId;
  if (provider === 'claude') return nativeId;
  throw new Error(`Unknown session provider: ${provider}`);
}

// Any `<prefix>:` names its provider (Codex's own `codex:`, or another provider's); a bare id (Claude's own
// session ids: hex and hyphens, never a colon) is Claude. General on purpose: a session-control dispatcher
// routes an id to its provider's capabilities this way, registered or not, so an unknown prefix fails closed
// instead of being read as Claude.
export function sessionIdentity(key) {
  const i = key.indexOf(':');
  return i < 0 ? { provider: 'claude', nativeId: key } : { provider: key.slice(0, i), nativeId: key.slice(i + 1) };
}

export function matchesSessionId(fullKey, key) {
  if (typeof key !== 'string' || typeof fullKey !== 'string' || !key || !fullKey) return false;
  if (fullKey === key) return true;
  if (key.length < 6) return false;
  const full = sessionIdentity(fullKey), want = sessionIdentity(key);
  return full.provider === 'claude' && want.provider === 'claude' && full.nativeId.startsWith(want.nativeId);
}

export function findSessionById(sessions, key) {
  return sessions.find((s) => s.id === key) || sessions.find((s) => matchesSessionId(s.id, key));
}
