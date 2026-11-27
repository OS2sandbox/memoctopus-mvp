import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { directoryUsers, roleAssignments } from '@/lib/db/schema';
import { buildPrincipalFromAssignments } from './capabilities';
import { roleStaleMaxSeconds } from '@/lib/rollekatalog/config';
import { accessSource, requireRoleToLogin, roleClaimsMaxSeconds, type AccessSource } from './config';
import type { Principal, RoleAssignmentRow } from './types';

export type AssignmentSourceRow = RoleAssignmentRow & { source: string; syncedAt?: Date | null };

interface StaleOptions {
  now: Date;
  mode: AccessSource;
  maxAgeSeconds: number;
  /** Freshness limit of source='claims' rows (ROLE_CLAIMS_MAX_SECONDS); defaults to maxAgeSeconds. */
  claimsMaxAgeSeconds?: number;
}

/**
 * The one place that decides which stored grants may count. Pure. Only rows of the
 * current mode's own source count (a row the mode cannot revoke must not grant), and
 * rollekatalog/claims rows only while synced_at is at most the limit old (missing or
 * unreadable = stale), so elevated rights vanish when the sync stops or the claims
 * snapshot ages. The baseline bruger is implicit and stays.
 */
export function dropStaleAssignments(rows: AssignmentSourceRow[], opts: StaleOptions): AssignmentSourceRow[] {
  if (opts.mode === 'local') return rows.filter((r) => r.source === 'local');
  const wanted = opts.mode === 'claims' ? 'claims' : 'rollekatalog';
  const limitMs = (opts.mode === 'claims' ? (opts.claimsMaxAgeSeconds ?? opts.maxAgeSeconds) : opts.maxAgeSeconds) * 1000;
  return rows.filter((r) => {
    if (r.source !== wanted || !r.syncedAt) return false;
    // Negated <= so that an invalid date (NaN) counts as stale.
    return opts.now.getTime() - r.syncedAt.getTime() <= limitMs;
  });
}

/**
 * The caller's directory row (linked via app_user_id, never by email) and its role
 * assignments, resolved live on every call: deliberately no cache, so a revoke or a
 * disable takes effect on the next request.
 */
export async function resolvePrincipal(userId: string): Promise<Principal> {
  const rows = await db
    .select({
      directoryUserUuid: directoryUsers.uuid,
      disabled: directoryUsers.disabled,
      roleKey: roleAssignments.roleKey,
      startDate: roleAssignments.startDate,
      stopDate: roleAssignments.stopDate,
      source: roleAssignments.source,
      syncedAt: roleAssignments.syncedAt,
    })
    .from(directoryUsers)
    .leftJoin(roleAssignments, eq(roleAssignments.directoryUserUuid, directoryUsers.uuid))
    .where(eq(directoryUsers.appUserId, userId));

  const directoryUserUuid = rows[0]?.directoryUserUuid ?? null;
  const disabled = rows.some((r) => r.disabled);

  const now = new Date();
  const assignments = dropStaleAssignments(
    rows.flatMap(({ roleKey, startDate, stopDate, source, syncedAt }) =>
      roleKey === null || source === null ? [] : [{ roleKey, startDate, stopDate, source, syncedAt }],
    ),
    { now, mode: accessSource(), maxAgeSeconds: roleStaleMaxSeconds(), claimsMaxAgeSeconds: roleClaimsMaxSeconds() },
  );

  return buildPrincipalFromAssignments({
    userId,
    directoryUserUuid,
    disabled,
    assignments,
    now,
    requireRoleToLogin: requireRoleToLogin(),
    source: assignments.some((a) => a.source === 'rollekatalog')
      ? 'rollekatalog'
      : assignments.some((a) => a.source === 'claims')
        ? 'claims'
        : 'local',
  });
}
