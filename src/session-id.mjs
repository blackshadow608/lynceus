const CODEX_PREFIX = 'codex:';

// Keep existing Claude keys for saved links, runs and queue state. Codex always uses a full key.
export function sessionKey(provider, nativeId) {
  if (provider === 'codex') return CODEX_PREFIX + nativeId;
  if (provider === 'claude') return nativeId;
  throw new Error(`Unknown session provider: ${provider}`);
}

export function sessionIdentity(key) {
  return key.startsWith(CODEX_PREFIX)
    ? { provider: 'codex', nativeId: key.slice(CODEX_PREFIX.length) }
    : { provider: 'claude', nativeId: key };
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
