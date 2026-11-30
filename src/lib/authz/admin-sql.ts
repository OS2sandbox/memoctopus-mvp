// What "an administrator who can still use the UI" is, shared by the last-admin guard
// (access-admin.ts) and the first-admin bootstrap (bootstrap.ts), which must agree.

export const ADMIN_ROLE = 'admin';
// Both serialise on this advisory lock, so "the last administrator" is decided on one view.
export const ADMIN_LOCK_NAME = 'referat:bootstrap-admin';

/** Row is within [start_date, stop_date). `alias` is a trusted constant, never user input. */
export const activeSql = (alias: string) =>
  `(${alias}.start_date IS NULL OR ${alias}.start_date <= now()) AND (${alias}.stop_date IS NULL OR ${alias}.stop_date > now())`;

/**
 * Expects `public.role_assignments ra JOIN public.directory_users du`. Only local, started,
 * PERMANENT assignments of an enabled, login-capable person count: an expiring grant must not
 * make the last permanent administrator expendable.
 */
export const USABLE_LOCAL_ADMIN_SQL = `ra.role_key = '${ADMIN_ROLE}' AND ra.source = 'local'
  AND (ra.start_date IS NULL OR ra.start_date <= now())
  AND ra.stop_date IS NULL
  AND du.disabled = false AND du.app_user_id IS NOT NULL`;
