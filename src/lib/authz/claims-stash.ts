// Hand-over of an OIDC login's role/group claims (claimSubset) from the profile mapper to the login hook, inside
// one request: in memory only, entries expire after a minute, and the map is size-capped.

const TTL_MS = 60_000;
const MAX_ENTRIES = 1000;

const stash = new Map<string, { claims: Record<string, unknown>; expiresAt: number }>();

const keyOf = (providerId: string, accountId: string) => `${providerId}\u0000${accountId}`;

function sweep(now: number): void {
  for (const [k, v] of stash) if (v.expiresAt <= now) stash.delete(k);
  // Still full of live entries: drop the oldest (Map keeps insertion order).
  while (stash.size >= MAX_ENTRIES) {
    const oldest = stash.keys().next();
    if (oldest.done) break;
    stash.delete(oldest.value);
  }
}

export function stashLoginClaims(providerId: string, accountId: string, claims: Record<string, unknown>): void {
  const now = Date.now();
  sweep(now);
  stash.set(keyOf(providerId, accountId), { claims, expiresAt: now + TTL_MS });
}

/** Takes (and removes) the stashed claims; null when none or expired. */
export function takeLoginClaims(providerId: string, accountId: string): Record<string, unknown> | null {
  const key = keyOf(providerId, accountId);
  const hit = stash.get(key);
  stash.delete(key);
  return hit && hit.expiresAt > Date.now() ? hit.claims : null;
}

/** Test seam. */
export function clearLoginClaimsStash(): void {
  stash.clear();
}
