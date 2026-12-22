// Full sync from Rollekatalog (a READ-ONLY authority) into the central mirror tables.
// Everything is fetched first (a failed fetch never touches the mirror), then applied in ONE
// transaction. Only source='rollekatalog' rows are written or deleted; source='local' rows and
// the app_user_id link (owned by login matching) are never touched. A linked user left DISABLED
// loses their better-auth sessions in the same transaction (idempotent, on every run).
//
// Safety nets, all fail-closed: a non-blocking advisory lock ('already_running'); no users or no
// org units aborts ('empty_response', even forced); too many invalid rows fail the fetch
// ('invalid_response', schemas.ts); and unless forced, disabling or removing too much aborts
// ('removal_threshold'), judged on enabled users, all assignments and, apart (bruger rows
// dominate the total), ELEVATED assignments. Every run leaves a sync_runs row; failures are short
// codes, never messages.
//
// Claims mode runs the same pipeline with `orgOnly` (orgOnlyMirror): units and memberships only, with
// the ORG key. The roles come from the login there, so no role assignment is fetched or written, no
// user is disabled (or re-enabled) and no session is deleted; a person missing upstream (or disabled
// there) keeps their login and only loses their unit memberships. `synced_at` tells them apart: only the
// people Rollekatalog lists as active are stamped, and login matching (directory-match.ts) picks only
// from the latest stamp. The removal guard counts the people who would lose that stamp.
import { createRunner, errorLabel, type SqlQueryable } from '@/lib/authz/pg-runner';
import { createRollekatalogClient, type RollekatalogClient } from './client';
import { globalRoles, syncConfigIssue, syncMaxRemovalPercent } from './config';
import { errorCodeOf } from './errors';
import { mapToMirror, type MapperInput, type MirrorAssignment, type MirrorOrgUnit, type MirrorSet, type MirrorMember, type MirrorUser } from './mapper';
import {
  abandonStaleRuns,
  defaultSyncEnv,
  finishRun,
  queryOnce,
  recordFailedRun,
  startRun,
  tbl,
  type SyncEnv,
} from './sync-run';
import { emptySyncCounts, type RunSyncOptions, type SyncCounts, type SyncResult } from './types';

// ─── Planning (pure) ───────────────────────────────────────────────────────

/** What is in the mirror now, restricted to source='rollekatalog' data. */
export interface ExistingMirror {
  /** `listed`: stamped by the latest sync that stamped anybody. */
  users: Array<MirrorUser & { listed?: boolean }>;
  orgUnits: MirrorOrgUnit[];
  assignments: Array<{ id: string; directoryUserUuid: string; roleKey: string }>;
  members: MirrorMember[];
  /** Directory rows (any source) that hold the ext_uuid of a user in this fetch. */
  extHolders: Array<{ uuid: string; extUuid: string; source: string }>;
}

interface MirrorPlan {
  users: { insert: MirrorUser[]; update: MirrorUser[]; disable: string[]; releaseExt: string[] };
  orgUnits: { insert: MirrorOrgUnit[]; update: MirrorOrgUnit[] };
  members: { insert: MirrorMember[]; remove: MirrorMember[] };
  assignments: { insert: MirrorAssignment[]; remove: string[] };
  counts: SyncCounts;
  /** What the removal guard compares: how much would be taken away, out of how much there is. */
  removal: Record<'users' | 'assignments' | 'elevatedAssignments', { removed: number; base: number }>;
}

/** Every role but the baseline bruger, which dominates the total so that losing most administrators would hide in it. */
const isElevated = (roleKey: string): boolean => roleKey !== 'bruger';

const pairKey = (...parts: Array<string | null>): string => parts.map((p) => p ?? '\u0000').join('|');

/** removed / base > percent, in integers. An empty base can lose nothing. */
export function exceedsRemovalThreshold(removed: number, base: number, percent: number): boolean {
  // On a small base (1-2 elevated rows) any removal beyond the allowance trips: an admin has to force it.
  return base > 0 && removed * 100 > percent * base;
}

/**
 * The organisation-only view of a fetch (claims mode): no role assignments, every user enabled, and a
 * user Rollekatalog marks disabled keeps no unit membership. Pure.
 */
export function orgOnlyMirror(mirror: MirrorSet): MirrorSet {
  const disabledUpstream = new Set(mirror.users.filter((u) => u.disabled).map((u) => u.uuid));
  return {
    ...mirror,
    users: mirror.users.map((u) => (u.disabled ? { ...u, disabled: false } : u)),
    members: mirror.members.filter((m) => !disabledUpstream.has(m.directoryUserUuid)),
    assignments: [],
    listed: mirror.users.filter((u) => !u.disabled).map((u) => u.uuid),
  };
}

export function planMirror(existing: ExistingMirror, mirror: MirrorSet, opts: { orgOnly?: boolean } = {}): MirrorPlan {
  const orgOnly = opts.orgOnly === true;
  const counts: SyncCounts = { ...emptySyncCounts(), ...mirror.stats };

  // ── users ──
  const fetchedUsers = new Set(mirror.users.map((u) => u.uuid));
  const claimant = new Map<string, string>();
  for (const u of mirror.users) if (u.extUuid) claimant.set(u.extUuid, u.uuid);

  // ext_uuid is UNIQUE. A different row that holds the value would abort the whole
  // sync forever: a local row keeps it (the fetched user then has none), a
  // rollekatalog row (renamed or gone upstream) is released.
  const blocked = new Set<string>();
  const releaseExt: string[] = [];
  for (const h of existing.extHolders) {
    const owner = claimant.get(h.extUuid);
    if (!owner || owner === h.uuid) continue;
    if (h.source === 'rollekatalog') releaseExt.push(h.uuid);
    else blocked.add(h.extUuid);
  }
  const users = mirror.users.map((u) => (u.extUuid && blocked.has(u.extUuid) ? { ...u, extUuid: null } : u));

  const existingUsers = new Map(existing.users.map((u) => [u.uuid, u]));
  const userInsert: MirrorUser[] = [];
  const userUpdate: MirrorUser[] = [];
  for (const fetched of users) {
    const old = existingUsers.get(fetched.uuid);
    // Organisation only: a row somebody disabled (the operator's block) is never re-enabled by the sync.
    const u = orgOnly && old ? { ...fetched, disabled: old.disabled } : fetched;
    if (!old) {
      userInsert.push(u);
    } else if (
      old.extUuid !== u.extUuid ||
      old.extUserId !== u.extUserId ||
      old.name !== u.name ||
      old.email !== u.email ||
      old.disabled !== u.disabled
    ) {
      userUpdate.push(u);
      if (!old.disabled && u.disabled) counts.usersDisabled++;
    }
  }
  // 'Removed from Rollekatalog' and 'disabled in Rollekatalog' are deliberately not told apart.
  // Organisation only: a user missing upstream stays enabled (the login decides access) and just loses
  // their memberships below.
  const disable = orgOnly ? [] : existing.users.filter((u) => !u.disabled && !fetchedUsers.has(u.uuid)).map((u) => u.uuid);
  counts.usersDisabled += disable.length;
  counts.usersUpserted = userInsert.length + userUpdate.length;

  // ── org units (never deleted: the schema has no stale flag and templates may refer to them) ──
  const existingUnits = new Map(existing.orgUnits.map((u) => [u.uuid, u]));
  const unitInsert: MirrorOrgUnit[] = [];
  const unitUpdate: MirrorOrgUnit[] = [];
  for (const u of mirror.orgUnits) {
    const old = existingUnits.get(u.uuid);
    if (!old) unitInsert.push(u);
    else if (old.name !== u.name || old.parentUuid !== u.parentUuid) unitUpdate.push(u);
  }
  counts.orgUnitsUpserted = unitInsert.length + unitUpdate.length;

  // ── members (derived data: the fetch is the truth) ──
  const memberKey = (m: MirrorMember) => pairKey(m.directoryUserUuid, m.orgUnitUuid);
  const newMembers = new Set(mirror.members.map(memberKey));
  const oldMembers = new Set(existing.members.map(memberKey));

  // ── role assignments ──
  const aKey = (a: { directoryUserUuid: string; roleKey: string }) => pairKey(a.directoryUserUuid, a.roleKey);
  const existingKeys = new Set(existing.assignments.map(aKey));
  const newKeys = new Set(mirror.assignments.map(aKey));
  // Organisation only: role rows of an earlier rollekatalog-mode run are left alone (claims mode never counts them).
  const aInsert = orgOnly ? [] : mirror.assignments.filter((a) => !existingKeys.has(aKey(a)));
  const aRemove = orgOnly ? [] : existing.assignments.filter((a) => !newKeys.has(aKey(a))).map((a) => a.id);
  const removeIds = new Set(aRemove);
  counts.assignmentsUpserted = aInsert.length;
  counts.assignmentsRemoved = aRemove.length;

  return {
    users: { insert: userInsert, update: userUpdate, disable, releaseExt },
    orgUnits: { insert: unitInsert, update: unitUpdate },
    members: {
      insert: mirror.members.filter((m) => !oldMembers.has(memberKey(m))),
      remove: existing.members.filter((m) => !newMembers.has(memberKey(m))),
    },
    assignments: { insert: aInsert, remove: aRemove },
    counts,
    removal: {
      users: orgOnly
        ? // Nobody is disabled, but a truncated answer would empty the units: count who stops being listed.
          (() => {
            const listed = new Set(mirror.listed ?? []);
            const before = existing.users.filter((u) => u.listed);
            return { removed: before.filter((u) => !listed.has(u.uuid)).length, base: before.length };
          })()
        : {
            // Everything that goes from enabled to disabled, whichever way it got there.
            removed: disable.length + userUpdate.filter((u) => u.disabled && existingUsers.get(u.uuid)?.disabled === false).length,
            // Only enabled users can be taken away, so only they are the base (stricter than counting already disabled ones).
            base: existing.users.filter((u) => !u.disabled).length,
          },
      assignments: { removed: aRemove.length, base: orgOnly ? 0 : existing.assignments.length },
      elevatedAssignments: {
        // Rows skipped as invalid are never in the fetch, so they already count as removals here.
        removed: existing.assignments.filter((a) => isElevated(a.roleKey) && removeIds.has(a.id)).length,
        base: orgOnly ? 0 : existing.assignments.filter((a) => isElevated(a.roleKey)).length,
      },
    },
  };
}

// ─── Applying (SQL) ────────────────────────────────────────────────────────

/** A safety guard stopped the run before anything was written. */
class SyncAbort extends Error {
  constructor(readonly code: 'empty_response' | 'removal_threshold') {
    super(`sync aborted: ${code}`);
    this.name = 'SyncAbort';
  }
}

/** The apply transaction failed and rolled back ('db_error'). */
class SyncFailure extends Error {}

function chunk<T>(items: readonly T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function loadExisting(tx: SqlQueryable, env: SyncEnv, fetchedExtUuids: string[]): Promise<ExistingMirror> {
  const t = (name: string) => tbl(env, name);
  type Rows<K extends keyof ExistingMirror> = ExistingMirror[K][number];
  // One statement at a time: a pg client does not support overlapping queries.
  const users = await tx.query<Rows<'users'>>(
    `SELECT uuid::text AS uuid, ext_uuid::text AS "extUuid", ext_user_id AS "extUserId", name, email, disabled,
            COALESCE(synced_at = max(synced_at) OVER (), false) AS listed
       FROM ${t('directory_users')} WHERE source = 'rollekatalog'`,
  );
  const orgUnits = await tx.query<Rows<'orgUnits'>>(
    `SELECT uuid::text AS uuid, name, parent_uuid::text AS "parentUuid" FROM ${t('org_units')} WHERE source = 'rollekatalog'`,
  );
  const assignments = await tx.query<Rows<'assignments'>>(
    `SELECT id::text AS id, directory_user_uuid::text AS "directoryUserUuid", role_key AS "roleKey"
       FROM ${t('role_assignments')} WHERE source = 'rollekatalog'`,
  );
  // org_unit_members has no source column: a row is ours when its user is.
  const members = await tx.query<Rows<'members'>>(
    `SELECT m.directory_user_uuid::text AS "directoryUserUuid", m.org_unit_uuid::text AS "orgUnitUuid"
       FROM ${t('org_unit_members')} m JOIN ${t('directory_users')} d ON d.uuid = m.directory_user_uuid
      WHERE d.source = 'rollekatalog'`,
  );
  const extHolders = await tx.query<Rows<'extHolders'>>(
    `SELECT uuid::text AS uuid, ext_uuid::text AS "extUuid", source FROM ${t('directory_users')} WHERE ext_uuid = ANY($1::uuid[])`,
    [fetchedExtUuids],
  );
  return { users: users.rows, orgUnits: orgUnits.rows, assignments: assignments.rows, members: members.rows, extHolders: extHolders.rows };
}

/** Returns how many sessions were deleted. */
async function writePlan(tx: SqlQueryable, env: SyncEnv, plan: MirrorPlan, mirror: MirrorSet, now: Date, orgOnly: boolean): Promise<number> {
  const t = (name: string) => tbl(env, name);
  const userCols = (rows: MirrorUser[]) => [
    rows.map((u) => u.uuid),
    rows.map((u) => u.extUuid),
    rows.map((u) => u.extUserId),
    rows.map((u) => u.name),
    rows.map((u) => u.email),
    rows.map((u) => u.disabled),
  ];
  const UNNEST_USERS = `unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::boolean[]) AS v(uuid, ext_uuid, ext_user_id, name, email, disabled)`;

  // Users. A rollekatalog row that held an ext_uuid someone else now owns lets go of it first.
  if (plan.users.releaseExt.length > 0) {
    await tx.query(
      `UPDATE ${t('directory_users')} SET ext_uuid = NULL, updated_at = $2::timestamptz
        WHERE source = 'rollekatalog' AND uuid = ANY($1::uuid[])`,
      [plan.users.releaseExt, now],
    );
  }
  if (plan.users.disable.length > 0) {
    await tx.query(
      `UPDATE ${t('directory_users')} SET disabled = true, updated_at = $2::timestamptz
        WHERE source = 'rollekatalog' AND uuid = ANY($1::uuid[])`,
      [plan.users.disable, now],
    );
  }
  if (plan.users.insert.length > 0) {
    // DO NOTHING (not UPDATE): a uuid that already belongs to a local row is never ours to write.
    await tx.query(
      `INSERT INTO ${t('directory_users')} (uuid, ext_uuid, ext_user_id, name, email, disabled, source, synced_at)
       SELECT v.uuid, v.ext_uuid, v.ext_user_id, v.name, v.email, v.disabled, 'rollekatalog', $7::timestamptz
         FROM ${UNNEST_USERS}
       ON CONFLICT (uuid) DO NOTHING`,
      // Organisation only: a new row counts as listed only through the stamp below.
      [...userCols(plan.users.insert), orgOnly ? null : now],
    );
  }
  if (plan.users.update.length > 0) {
    // app_user_id is not in the SET list on purpose: links belong to login matching.
    await tx.query(
      `UPDATE ${t('directory_users')} d
          SET ext_uuid = v.ext_uuid, ext_user_id = v.ext_user_id, name = v.name,
              email = v.email, disabled = v.disabled, updated_at = $7::timestamptz
         FROM ${UNNEST_USERS}
        WHERE d.uuid = v.uuid AND d.source = 'rollekatalog'`,
      [...userCols(plan.users.update), now],
    );
  }
  await tx.query(
    `UPDATE ${t('directory_users')} SET synced_at = $2::timestamptz
      WHERE source = 'rollekatalog' AND uuid = ANY($1::uuid[])`,
    [mirror.listed ?? mirror.users.map((u) => u.uuid), now],
  );

  // Org units, parents first (the plan keeps the mapper's order), so a chunk never points at a later one.
  const unitCols = (rows: MirrorOrgUnit[]) => [
    rows.map((u) => u.uuid),
    rows.map((u) => u.name),
    rows.map((u) => u.parentUuid),
  ];
  for (const rows of chunk(plan.orgUnits.insert)) {
    await tx.query(
      `INSERT INTO ${t('org_units')} (uuid, name, parent_uuid, source, synced_at)
       SELECT v.uuid, v.name, v.parent_uuid, 'rollekatalog', $4::timestamptz
         FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS v(uuid, name, parent_uuid)
       ON CONFLICT (uuid) DO NOTHING`,
      [...unitCols(rows), now],
    );
  }
  for (const rows of chunk(plan.orgUnits.update)) {
    await tx.query(
      `UPDATE ${t('org_units')} o
          SET name = v.name, parent_uuid = v.parent_uuid, updated_at = $4::timestamptz
         FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS v(uuid, name, parent_uuid)
        WHERE o.uuid = v.uuid AND o.source = 'rollekatalog'`,
      [...unitCols(rows), now],
    );
  }
  await tx.query(
    `UPDATE ${t('org_units')} SET synced_at = $2::timestamptz WHERE source = 'rollekatalog' AND uuid = ANY($1::uuid[])`,
    [mirror.orgUnits.map((u) => u.uuid), now],
  );

  // Members (is_primary stays false: Rollekatalog has no such flag; title stays NULL).
  if (plan.members.remove.length > 0) {
    await tx.query(
      `DELETE FROM ${t('org_unit_members')} m
        USING unnest($1::uuid[], $2::uuid[]) AS v(u, o)
        WHERE m.directory_user_uuid = v.u AND m.org_unit_uuid = v.o`,
      [plan.members.remove.map((m) => m.directoryUserUuid), plan.members.remove.map((m) => m.orgUnitUuid)],
    );
  }
  if (plan.members.insert.length > 0) {
    await tx.query(
      `INSERT INTO ${t('org_unit_members')} (directory_user_uuid, org_unit_uuid, is_primary, title)
       SELECT v.u, v.o, false, NULL FROM unnest($1::uuid[], $2::uuid[]) AS v(u, o)
       ON CONFLICT DO NOTHING`,
      [plan.members.insert.map((m) => m.directoryUserUuid), plan.members.insert.map((m) => m.orgUnitUuid)],
    );
  }

  // Role assignments.
  if (plan.assignments.remove.length > 0) {
    await tx.query(`DELETE FROM ${t('role_assignments')} WHERE source = 'rollekatalog' AND id = ANY($1::uuid[])`, [
      plan.assignments.remove,
    ]);
  }
  if (plan.assignments.insert.length > 0) {
    await tx.query(
      `INSERT INTO ${t('role_assignments')}
         (directory_user_uuid, role_key, source, synced_at)
       SELECT v.u, v.r, 'rollekatalog', $3::timestamptz
         FROM unnest($1::uuid[], $2::text[]) AS v(u, r)
       ON CONFLICT ON CONSTRAINT role_assignments_user_role_source_unique DO NOTHING`,
      [plan.assignments.insert.map((a) => a.directoryUserUuid), plan.assignments.insert.map((a) => a.roleKey), now],
    );
  }
  // Organisation only: no role rows were read, so none may look fresh, and nobody is logged out.
  if (orgOnly) return 0;

  // Every rollekatalog row left now is in this fetch, so all of them are fresh. The
  // staleness rule (ROLE_STALE_MAX_SECONDS) reads this column, so it must advance on
  // every successful run even when nothing changed.
  await tx.query(`UPDATE ${t('role_assignments')} SET synced_at = $1::timestamptz WHERE source = 'rollekatalog'`, [now]);

  // Last, after the users are final: whoever is linked to an app account and disabled loses every session.
  const revoked = await tx.query(
    `DELETE FROM ${t('sessions')}
      WHERE user_id IN (
        SELECT app_user_id FROM ${t('directory_users')}
         WHERE source = 'rollekatalog' AND disabled = true AND app_user_id IS NOT NULL
      )`,
  );
  return revoked.rowCount ?? 0;
}

/** Reads, plans, applies the guards and writes, all in one transaction. Throws SyncAbort (nothing written) or SyncFailure. */
async function applyMirror(
  env: SyncEnv,
  mirror: MirrorSet,
  opts: { force: boolean; maxRemovalPercent: number; now: Date; orgOnly: boolean },
): Promise<SyncCounts> {
  const runner = createRunner({ query: (text, params) => queryOnce(env, text, params) }, () => env.connect());
  try {
    return await runner.transaction(async (tx) => {
      const existing = await loadExisting(tx, env, mirror.users.flatMap((u) => (u.extUuid ? [u.extUuid] : [])));
      const plan = planMirror(existing, mirror, { orgOnly: opts.orgOnly });

      if (!opts.force) {
        const { users, assignments, elevatedAssignments: elevated } = plan.removal;
        if (
          exceedsRemovalThreshold(users.removed, users.base, opts.maxRemovalPercent) ||
          exceedsRemovalThreshold(assignments.removed, assignments.base, opts.maxRemovalPercent) ||
          exceedsRemovalThreshold(elevated.removed, elevated.base, opts.maxRemovalPercent)
        ) {
          // Numbers only; the admin decides about force from the Rollekatalog side.
          console.warn(
            `[rollekatalog] sync aborted code=removal_threshold users=${users.removed}/${users.base} assignments=${assignments.removed}/${assignments.base} elevated=${elevated.removed}/${elevated.base}`,
          );
          throw new SyncAbort('removal_threshold');
        }
      }
      plan.counts.sessionsRevoked = await writePlan(tx, env, plan, mirror, opts.now, opts.orgOnly);
      return plan.counts;
    });
  } catch (err) {
    if (err instanceof SyncAbort) throw err;
    console.warn(`[rollekatalog] sync apply failed (${errorLabel(err)})`);
    throw new SyncFailure();
  }
}

// ─── Fetching ──────────────────────────────────────────────────────────────

type SyncClient = Pick<RollekatalogClient, 'getOrganisation' | 'getRoleAssignments'>;

/** Sequential on purpose: organisation v3 is a heavy, synchronized call on the Rollekatalog side. */
async function fetchAll(client: SyncClient, orgOnly: boolean): Promise<MapperInput> {
  const organisation = await client.getOrganisation();
  // Checked before the other calls: an empty answer must never become "everybody left".
  if (organisation.users.length === 0 || organisation.orgUnits.length === 0) throw new SyncAbort('empty_response');

  // Organisation only: the READ key may not even exist, and the roles come from the login.
  if (orgOnly) return { organisation, assignments: { rows: [], skipped: 0 } };
  const assignments = await client.getRoleAssignments();
  return { organisation, assignments };
}

// ─── Advisory lock ─────────────────────────────────────────────────────────

export interface Lock {
  release(): Promise<void>;
}

// One lock per schema, so the throwaway schemas of the Postgres test lane never block each other.
const lockKey = (env: SyncEnv): string => `os2taletiltekst.rollekatalog.sync:${env.schema}`;

/** Non-blocking. The lock lives on one dedicated connection that is held for the whole run. */
export async function tryAdvisoryLock(env: SyncEnv, key: string): Promise<Lock | null> {
  const client = await env.connect();
  let ok: boolean;
  try {
    const res = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS ok', [key]);
    ok = res.rows[0]?.ok === true;
  } catch (err) {
    client.release(true);
    throw err;
  }
  if (!ok) {
    client.release();
    return null;
  }
  return {
    async release() {
      let destroy = false;
      try {
        const res = await client.query<{ ok: boolean }>('SELECT pg_advisory_unlock(hashtext($1)::bigint) AS ok', [key]);
        if (res.rows[0]?.ok !== true) destroy = true;
      } catch {
        destroy = true;
      } finally {
        // Destroying the connection ends the session, which drops the lock as a last resort.
        client.release(destroy || undefined);
      }
    },
  };
}

// ─── Entry point ───────────────────────────────────────────────────────────

/** Test seams; production uses the app pool, schema `public` and a client configured from the environment. */
export interface SyncDeps {
  env?: SyncEnv;
  client?: SyncClient;
  now?: () => Date;
}

function classify(err: unknown): { status: 'aborted' | 'error'; code: string } {
  if (err instanceof SyncAbort) return { status: 'aborted', code: err.code };
  if (err instanceof SyncFailure) return { status: 'error', code: 'db_error' };
  return { status: 'error', code: errorCodeOf(err) };
}

/**
 * Runs one full sync. Never throws: every outcome is a SyncResult. Counts are
 * those of the applied run; a run that aborted or failed changed nothing, so its
 * counts stay zero.
 */
export async function runSync(opts: RunSyncOptions, deps: SyncDeps = {}): Promise<SyncResult> {
  const env = deps.env ?? defaultSyncEnv();
  const now = deps.now ?? (() => new Date());

  let lock: Lock | null = null;
  let runId: string | null = null;
  try {
    const orgOnly = opts.orgOnly === true;
    const issue = syncConfigIssue(orgOnly ? 'org_only' : 'full');
    if (issue) {
      runId = await recordFailedRun(env, issue, now()).catch(() => null);
      return { status: 'error', runId, counts: emptySyncCounts(), errorCode: issue };
    }

    lock = await tryAdvisoryLock(env, lockKey(env));
    if (!lock) {
      return { status: 'already_running', runId: null, counts: emptySyncCounts(), errorCode: 'already_running' };
    }

    await abandonStaleRuns(env, now());
    runId = await startRun(env, now());

    const client = deps.client ?? createRollekatalogClient();
    const fetched = await fetchAll(client, orgOnly);
    const mapped = mapToMirror(fetched, { globalRoles: globalRoles() });
    const mirror = orgOnly ? orgOnlyMirror(mapped) : mapped;
    const counts = await applyMirror(env, mirror, {
      force: opts.force === true,
      maxRemovalPercent: syncMaxRemovalPercent(),
      now: now(),
      orgOnly,
    });

    // The data is committed: a failure to close the row must not turn the run into an error.
    await finishRun(env, runId, 'success', counts, null, now()).catch(() => {});
    return { status: 'success', runId, counts, errorCode: null };
  } catch (err) {
    const { status, code } = classify(err);
    console.warn(`[rollekatalog] sync ${status} code=${code}`);
    if (runId) await finishRun(env, runId, 'failed', emptySyncCounts(), code, now()).catch(() => {});
    return { status, runId, counts: emptySyncCounts(), errorCode: code };
  } finally {
    if (lock) await lock.release().catch(() => {});
  }
}
