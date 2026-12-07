// Links a logged-in SSO user to a Rollekatalog-synced directory_users row. In rollekatalog mode the row carries the
// roles; in claims mode (with the organisation-only sync configured) it carries only the person's units, and the
// claims step then writes the login's roles onto it. Never in local mode: links are made explicitly by an admin
// (directory_users.app_user_id) and never inferred from claims.
import { singleTenantId } from '@/lib/auth/providers';
import { UUID_RE } from '@/lib/ids';
import { directoryConfigIssue, orgSyncConfigIssue, transformUserId } from '@/lib/rollekatalog/config';
import { accessSource, directoryMatchMode, directoryUserIdClaim, type DirectoryMatchMode } from './config';
import type { ExternalIdentity } from './identity';
import { defaultRunner, type SqlQueryable, type SqlRunner } from './pg-runner';

type MatchStatus =
  | 'linked'
  | 'already_linked'
  | 'no_match'
  | 'ambiguous'
  | 'conflict'
  | 'refused'
  | 'skipped';

interface MatchResult {
  status: MatchStatus;
  directoryUserUuid?: string;
}

const UNIQUE_VIOLATION = '23505';

interface Candidate {
  uuid: string;
  app_user_id: string | null;
}

type Lookup = { sql: string; param: string } | null;

function lookupFor(identity: ExternalIdentity, mode: DirectoryMatchMode): Lookup | 'refused' {
  const claims = identity.claims as Record<string, unknown>;
  const clean = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

  // Only enabled rows Rollekatalog synced are targets (a disabled row may hold a reused userId).
  const base = `SELECT uuid, app_user_id FROM public.directory_users WHERE source = 'rollekatalog' AND disabled = false AND `;

  if (mode === 'userid-claim') {
    // The transform yields null (no match) for a foreign domain, a guest or a missing domain setting.
    const raw = clean(claims[directoryUserIdClaim()]);
    if (raw && directoryConfigIssue()) {
      warnOnce('userid_domain_missing', 'not possible', 'DIRECTORY_USERID_TRANSFORM=strip-upn-domain needs DIRECTORY_USERID_DOMAIN');
    }
    const value = raw ? clean(transformUserId(raw)) : null;
    return value ? { sql: `${base}lower(ext_user_id) = lower($1) LIMIT 2 FOR UPDATE`, param: value } : null;
  }
  if (mode === 'extuuid-claim') {
    const value = clean(claims[directoryUserIdClaim()]);
    return value && UUID_RE.test(value) ? { sql: `${base}ext_uuid = $1::uuid LIMIT 2 FOR UPDATE`, param: value } : null;
  }
  // 'email': an unverified address is attacker-chosen at many IdPs.
  if (claims.email_verified !== true) return 'refused';
  const email = clean(claims.email);
  return email ? { sql: `${base}lower(email) = lower($1) LIMIT 2 FOR UPDATE`, param: email } : null;
}

export async function matchDirectoryUser(
  identity: ExternalIdentity,
  mode: DirectoryMatchMode = directoryMatchMode(),
  runner: SqlRunner = defaultRunner(),
): Promise<MatchResult> {
  if (!directoryLinkingActive()) return { status: 'skipped' };
  if (!identity.providerId || identity.providerId === 'credential') return { status: 'refused' };

  // Entra's preferred_username/upn/email are mutable and any tenant can sign in: a Microsoft login links
  // only when it provably comes from our ONE pinned tenant.
  if (identity.providerId === 'microsoft') {
    const tenant = singleTenantId();
    const tid = (identity.claims as Record<string, unknown>).tid;
    if (tenant === null) {
      warnOnce('microsoft_tenant_not_pinned', 'refused', 'set MICROSOFT_TENANT_ID to your single tenant id');
      return { status: 'refused' };
    }
    if (typeof tid !== 'string' || tid.trim().toLowerCase() !== tenant) return { status: 'refused' };
  }

  const lookup = lookupFor(identity, mode);
  if (lookup === 'refused') return { status: 'refused' };
  if (!lookup) return { status: 'no_match' };

  try {
    return await runner.transaction(async (tx) => {
      const found = await tx.query<Candidate>(lookup.sql, [lookup.param]);
      // Never pick one of several: the wrong person would get someone else's roles.
      if (found.rows.length > 1) return { status: 'ambiguous' as const };
      const target = found.rows[0];
      if (!target) return { status: 'no_match' as const };

      if (target.app_user_id === identity.userId) {
        return { status: 'already_linked' as const, directoryUserUuid: target.uuid };
      }
      if (target.app_user_id !== null) return conflict('target_linked_to_other_user');

      // app_user_id is unique. Only a stale own link moves, in this transaction: a local/claims row left from
      // another mode, or a DISABLED rollekatalog row (the person was re-created there).
      const own = await tx.query<{ uuid: string; source: string; disabled: boolean }>(
        'SELECT uuid, source, disabled FROM public.directory_users WHERE app_user_id = $1',
        [identity.userId],
      );
      const ownRow = own.rows[0];
      if (ownRow) {
        const releasable =
          ownRow.source === 'local' ||
          ownRow.source === 'claims' ||
          (ownRow.source === 'rollekatalog' && ownRow.disabled === true);
        if (!releasable) return conflict('user_linked_to_other_entry');
        // Re-checked on the row lock: a concurrent move or re-enable makes this a no-op => conflict.
        const released = await tx.query(
          `UPDATE public.directory_users SET app_user_id = NULL, updated_at = now()
            WHERE uuid = $1 AND app_user_id = $2
              AND (source IN ('local', 'claims') OR (source = 'rollekatalog' AND disabled = true))
            RETURNING uuid`,
          [ownRow.uuid, identity.userId],
        );
        if (released.rows.length === 0) return conflict('user_linked_to_other_entry');
      }

      const updated = await linkRow(tx, target.uuid, identity.userId);
      if (updated.rows.length === 0) return conflict('target_linked_to_other_user');

      return { status: 'linked' as const, directoryUserUuid: target.uuid };
    });
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === UNIQUE_VIOLATION) {
      return conflict('unique_violation');
    }
    throw err;
  }
}

/** Rollekatalog mode, or claims mode with the organisation-only sync configured (else no row could match). */
export function directoryLinkingActive(): boolean {
  const mode = accessSource();
  return mode === 'rollekatalog' || (mode === 'claims' && orgSyncConfigIssue() === null);
}

function linkRow(tx: SqlQueryable, directoryUuid: string, userId: string) {
  return tx.query(
    `UPDATE public.directory_users SET app_user_id = $1, updated_at = now()
      WHERE uuid = $2 AND (app_user_id IS NULL OR app_user_id = $1)
      RETURNING uuid`,
    [userId, directoryUuid],
  );
}

const warned = new Set<string>();
/** One content-free line per process and code, so operators see why nobody links. */
function warnOnce(code: string, what: string, hint: string) {
  if (warned.has(code)) return;
  warned.add(code);
  console.warn(`[authz] directory link ${what} (code ${code}): ${hint}`);
}

function conflict(code: string): MatchResult {
  // Code only: never the claim value or either user id.
  console.warn(`[authz] directory link conflict (code ${code})`);
  return { status: 'conflict' };
}
