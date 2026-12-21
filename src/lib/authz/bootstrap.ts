// First-administrator bootstrap for LOCAL mode. ONE-SHOT: only while no usable administrator exists, only for an
// allow-listed address asserted by a trusted SSO provider, and the grant writes the flag 'bootstrap_admin_done'
// in the SAME transaction under the SAME advisory lock, so the allow-list never re-arms.
// RECOVERY (an operator, by SQL): DELETE FROM system_flags WHERE key = 'bootstrap_admin_done';
import { singleTenantId } from '@/lib/auth/providers';
import { ADMIN_LOCK_NAME, ADMIN_ROLE, USABLE_LOCAL_ADMIN_SQL } from './admin-sql';
import { accessSource, bootstrapAdminEmails, localAdminEnabled } from './config';
import type { IdentityClaims } from './identity';
import { defaultRunner, type SqlQueryable, type SqlRunner } from './pg-runner';

type BootstrapReason =
  | 'granted'
  | 'not_local_mode'
  | 'local_admin_disabled'
  | 'no_allowlist'
  | 'no_qualifying_identity'
  | 'admin_exists'
  | 'already_bootstrapped'
  | 'directory_user_disabled';

interface BootstrapResult {
  granted: boolean;
  reason: BootstrapReason;
}

/** Does this SSO identity prove ownership of an allow-listed address? */
export function identityQualifies(
  providerId: string,
  claims: IdentityClaims,
  allowlist: readonly string[],
): boolean {
  if (providerId === 'credential') return false;
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email || !allowlist.includes(email)) return false;

  if (providerId === 'microsoft') {
    // Entra rarely sets email_verified; trust comes from the tenant being ours.
    const tenant = singleTenantId();
    return tenant !== null && typeof claims.tid === 'string' && claims.tid.trim().toLowerCase() === tenant;
  }
  return claims.email_verified === true;
}

interface IdentityRow {
  provider_id: string;
  claims: IdentityClaims | string | null;
}

function parseClaims(raw: IdentityRow['claims']): IdentityClaims {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as IdentityClaims;
    } catch {
      return {};
    }
  }
  return raw;
}

const ACTIVE_ADMIN_SQL = `SELECT 1 FROM public.role_assignments ra
   JOIN public.directory_users du ON du.uuid = ra.directory_user_uuid
   WHERE ${USABLE_LOCAL_ADMIN_SQL}
   LIMIT 1`;

const BOOTSTRAP_FLAG_KEY = 'bootstrap_admin_done';

const FLAG_EXISTS_SQL = 'SELECT 1 FROM public.system_flags WHERE key = $1';

/** Thrown inside the grant transaction to roll the grant back when the flag could not be claimed. */
class FlagTakenError extends Error {}

export async function maybeBootstrapAdmin(
  userId: string,
  runner: SqlRunner = defaultRunner(),
): Promise<BootstrapResult> {
  const no = (reason: BootstrapReason): BootstrapResult => ({ granted: false, reason });

  if (accessSource() !== 'local') return no('not_local_mode');
  if (!localAdminEnabled()) return no('local_admin_disabled');
  const allowlist = bootstrapAdminEmails();
  if (allowlist.length === 0) return no('no_allowlist');

  // Cheap pre-checks without the lock.
  if ((await runner.query(ACTIVE_ADMIN_SQL)).rows.length > 0) return no('admin_exists');

  if ((await runner.query(FLAG_EXISTS_SQL, [BOOTSTRAP_FLAG_KEY])).rows.length > 0) return no('already_bootstrapped');

  // Only identities whose provider account still exists count.
  const identities = await runner.query<IdentityRow>(
    `SELECT ei.provider_id, ei.claims FROM public.external_identities ei
      WHERE ei.user_id = $1 AND ei.provider_id <> 'credential'
        AND EXISTS (SELECT 1 FROM public.accounts a
                     WHERE a.user_id = ei.user_id AND a.provider_id = ei.provider_id)`,
    [userId],
  );
  const qualifies = identities.rows.some((r) =>
    identityQualifies(r.provider_id, parseClaims(r.claims), allowlist),
  );
  if (!qualifies) return no('no_qualifying_identity');

  try {
    return await runner.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ADMIN_LOCK_NAME]);
      // Re-check under the lock: only the first of two concurrent first logins may grant.
      if ((await tx.query(ACTIVE_ADMIN_SQL)).rows.length > 0) return no('admin_exists');
      if ((await tx.query(FLAG_EXISTS_SQL, [BOOTSTRAP_FLAG_KEY])).rows.length > 0) return no('already_bootstrapped');

      const directoryUuid = await ensureDirectoryUser(tx, userId);
      if (directoryUuid === null) return no('directory_user_disabled');

      await grantAdmin(tx, directoryUuid);

      const flag = await tx.query(
        'INSERT INTO public.system_flags (key) VALUES ($1) ON CONFLICT (key) DO NOTHING RETURNING key',
        [BOOTSTRAP_FLAG_KEY],
      );
      if (flag.rows.length === 0) throw new FlagTakenError();

      return { granted: true, reason: 'granted' as const };
    });
  } catch (err) {
    if (err instanceof FlagTakenError) return no('already_bootstrapped');
    throw err;
  }
}

/** Returns the directory user uuid for the app user, creating a local row if missing; null if that user is disabled. */
async function ensureDirectoryUser(tx: SqlQueryable, userId: string): Promise<string | null> {
  const existing = await tx.query<{ uuid: string; disabled: boolean }>(
    'SELECT uuid, disabled FROM public.directory_users WHERE app_user_id = $1',
    [userId],
  );
  if (existing.rows[0]) return existing.rows[0].disabled ? null : existing.rows[0].uuid;

  const created = await tx.query<{ uuid: string }>(
    `INSERT INTO public.directory_users (name, email, source, app_user_id)
     SELECT name, email, 'local', id FROM public.users WHERE id = $1
     RETURNING uuid`,
    [userId],
  );
  const uuid = created.rows[0]?.uuid;
  if (!uuid) throw new Error('bootstrap: app user vanished');
  return uuid;
}

async function grantAdmin(tx: SqlQueryable, directoryUuid: string): Promise<void> {
  // An expired/future leftover row would collide with the unique key: revive it instead.
  const old = await tx.query<{ id: string }>(
    `SELECT id FROM public.role_assignments
      WHERE directory_user_uuid = $1 AND role_key = '${ADMIN_ROLE}' AND source = 'local'`,
    [directoryUuid],
  );
  if (old.rows[0]) {
    await tx.query(
      'UPDATE public.role_assignments SET start_date = NULL, stop_date = NULL WHERE id = $1',
      [old.rows[0].id],
    );
    return;
  }
  await tx.query(
    `INSERT INTO public.role_assignments (directory_user_uuid, role_key, source, created_by_user_id)
     VALUES ($1, '${ADMIN_ROLE}', 'local', NULL)`,
    [directoryUuid],
  );
}
