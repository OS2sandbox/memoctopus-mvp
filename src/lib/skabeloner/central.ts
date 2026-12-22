// Manager-side service for central (locked) templates: the only code that writes central_templates,
// their targets and the changelog central_template_versions (rules: docs/central-access/templates.md).
//  - A template belongs to its creator (created_by_user_id): a bygger manages their own, template.manage_all
//    every one. Anybody else's template is NotFound (existence is not revealed), also without template.manage.
//  - The audience: org units and catalogue roles/groups. With template.manage_all (admin) any existing unit,
//    and roles/groups, which can only be ADDED in claims mode and must then be active entries. Once
//    Rollekatalog supplies the organisation (organisationFromRollekatalog) a bygger may only ADD their own
//    units (org_unit_members of their directory row) and units below them, and no roles/groups at all (a role
//    such as "bruger" would reach past their part of the organisation). Without it a bygger picks as an admin.
//  - Every write is ONE transaction (row, targets, version with the mandatory note, audit event via
//    recordEvent with `tx`). Optimistic concurrency: the row is locked FOR UPDATE, a stale baseVersion is a
//    409; the UPDATE also filters on current_version as a tripwire (a miss is a bug, 500).
//  - A refused manager (not_owner, principal_targets_need_claims, principal_targets_admin_only,
//    target_outside_own_units, version_conflict) leaves an authz.denied
//    row written AFTER the rollback, ids and codes only; the answer is unchanged.
// Every function returns the prompt: call them from manager-scoped routes only. Inputs are the PARSED
// bodies (http.ts parseBody). Raw SQL through the SqlRunner seam with a configurable schema, so the
// *.pg.test.ts lane runs this code in a throwaway schema.
import type { z } from 'zod';
import type { AuditEventOf, EventType } from '@/lib/audit/events';
import { recordAuthzDenied } from '@/lib/audit/authz-denied';
import { recordEvent } from '@/lib/audit/record';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, VersionConflictError } from '@/lib/authz/access-errors';
import { hasCapability } from '@/lib/authz/permissions';
import { defaultRunner, type SqlQueryable, type SqlRunner } from '@/lib/authz/pg-runner';
import { accessSource, claimsFreshnessSeconds, type AccessSource } from '@/lib/authz/config';
import type { Principal } from '@/lib/authz/types';
import { organisationFromRollekatalog } from '@/lib/rollekatalog/config';
import { isUuid } from '@/lib/ids';
import { MAX_ORG_DEPTH } from '@/lib/authz/scope';
import { heldRoleSql, qualifyTable } from './audience-sql';
import type { centralStateChangeSchema, createCentralTemplateSchema, updateCentralTemplateSchema, CentralStatusFilter } from './central-schemas';
import { CENTRAL_CONTENT_FIELDS, principalKey, principalsEqual, sortPrincipal } from './central-types';
import type {
  CentralChangeType, CentralContentField, CentralCatalogueEntry, CentralPrincipalTarget, CentralPrincipalTargetSnapshot, CentralPrincipalTargetView,
  CentralScopeOrgUnit, CentralStatus, CentralTarget, CentralTargetView, CentralTemplateAdmin, CentralTemplateContent, CentralTemplateListItem, CentralTemplateVersion,
} from './central-types';

export interface CentralEnv {
  /** 'public' in production; a trusted constant, never request input. */
  schema: string;
  runner: SqlRunner;
  /** Test seams; omitted: ACCESS_SOURCE and ROLE_CLAIMS_MAX_SECONDS (claims mode only), read at call time. */
  accessSource?: AccessSource;
  claimsMaxSeconds?: number | null;
  /** Test seam: does Rollekatalog supply the organisation. Omitted: from the environment, read at call time. */
  rollekatalogOrganisation?: boolean;
}

const sourceOf = (env: CentralEnv): AccessSource => env.accessSource ?? accessSource();

/** Is this manager bound to their own units: a bygger, once Rollekatalog says who sits where. */
const ownUnitsOnly = (env: CentralEnv, principal: Principal): boolean =>
  !hasCapability(principal, 'template.manage_all') && (env.rollekatalogOrganisation ?? organisationFromRollekatalog(sourceOf(env)));

const claimsMaxOf = (env: CentralEnv): number | null => claimsFreshnessSeconds(env.claimsMaxSeconds, sourceOf(env));

/** How many people hold the role/group `pt`, on resolve.ts's terms (heldRoleSql): a COUNT, never who. */
const holdersSql = (env: CentralEnv, pt: string, param: string): string =>
  `(SELECT count(*)::int FROM ${tbl(env, 'user_external_roles')} ur
     WHERE ur.kind = ${pt}.kind AND ur.identifier = ${pt}.identifier
       AND ${heldRoleSql((table) => tbl(env, table), 'ur', param)})`;

const defaultCentralEnv = (): CentralEnv => ({ schema: 'public', runner: defaultRunner() });

const tbl = (env: CentralEnv, table: string): string => qualifyTable(env.schema, table);

const NOT_FOUND = 'Skabelonen findes ikke';

/** The DB column of a content field (camelCase to snake_case). */
const column = (f: CentralContentField): string => f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Another person's template: the same 404 as an unknown one; the subclass only tells the audit log. */
class NotOwnerError extends NotFoundError {}

/** The refusals the log records; everything else is a validation or state problem. */
const AUDITED_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'principal_targets_need_claims',
  'principal_targets_admin_only',
  'target_outside_own_units',
  'version_conflict',
]);

function refusalReason(err: unknown): string | null {
  if (err instanceof NotOwnerError) return 'not_owner';
  if ((err instanceof ForbiddenError || err instanceof ConflictError) && AUDITED_REFUSAL_CODES.has(err.code)) return err.code;
  return null;
}

/** Who was refused and for which template (only a well-formed uuid becomes the entity). */
interface RefusalAudit {
  principal: Principal;
  entityId?: string;
}

async function inTx<T>(env: CentralEnv, fn: (tx: SqlQueryable) => Promise<T>, refusal?: RefusalAudit): Promise<T> {
  try {
    return await env.runner.transaction(fn);
  } catch (err) {
    // The transaction has rolled back; the denial is its own best-effort write (never throws).
    const reason = refusal ? refusalReason(err) : null;
    if (refusal && reason) {
      await recordAuthzDenied({
        actorUserId: refusal.principal.userId,
        required: 'template.manage',
        reason,
        ...(refusal.entityId && isUuid(refusal.entityId) ? { entityType: 'central_template', entityId: refusal.entityId.toLowerCase() } : {}),
      });
    }
    // A concurrent change tripped an FK / unique / check constraint after our own checks passed.
    const code = (err as { code?: unknown } | null)?.code;
    if (code === '23001' || code === '23503' || code === '23505') {
      throw new ConflictError('Ændringen kolliderede med en samtidig ændring. Prøv igen.', 'concurrent_change');
    }
    // NUL (22021/22P05) or a lone surrogate (22P02): the schemas reject both first; defence in depth.
    if (code === '23514' || code === '22021' || code === '22P05' || code === '22P02') throw new ValidationError('Ugyldige værdier', 'invalid');
    throw err;
  }
}

const iso = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d));

const sortTargets = <T extends CentralTarget>(targets: readonly T[]): T[] =>
  [...targets].sort((a, b) => (a.orgUnitUuid < b.orgUnitUuid ? -1 : a.orgUnitUuid > b.orgUnitUuid ? 1 : 0));

const sameTargets = (a: readonly CentralTarget[], b: readonly CentralTarget[]): boolean =>
  JSON.stringify(sortTargets(a)) === JSON.stringify(sortTargets(b));

const snapshotOf = (views: readonly CentralPrincipalTargetView[]): CentralPrincipalTargetSnapshot[] =>
  views.map((v) => ({ kind: v.kind, identifier: v.identifier, name: v.name }));

interface TemplateRow {
  id: string;
  created_by_user_id: string | null;
  name: string;
  description: string;
  prompt: string;
  include_deltagere: boolean;
  include_beslutningspunkter: boolean;
  include_dagsorden: boolean;
  include_dato: boolean;
  allow_user_instruction: boolean;
  allow_toggle_overrides: boolean;
  status: string;
  current_version: number;
  created_at: Date | string;
  updated_at: Date | string;
  created_by_name: string | null;
  last_edited_by_name: string | null;
  last_edited_at: Date | string | null;
}

const contentOf = (r: TemplateRow): CentralTemplateContent =>
  Object.fromEntries(CENTRAL_CONTENT_FIELDS.map((f) => [f, r[column(f) as keyof TemplateRow]])) as unknown as CentralTemplateContent;

/** The list fields; the names are snapshots of the version rows, so they survive a rename or deletion of the user. */
const summaryOf = (r: TemplateRow, targets: CentralTargetView[], principalTargets: CentralPrincipalTargetView[]): CentralTemplateListItem => ({
  id: r.id, name: r.name, description: r.description, status: r.status as CentralStatus, currentVersion: r.current_version,
  targets: sortTargets(targets), principalTargets, updatedAt: iso(r.updated_at), createdByName: r.created_by_name ?? null,
  lastEditedByName: r.last_edited_by_name ?? null, lastEditedAt: iso(r.last_edited_at ?? r.updated_at),
});

const adminView = (r: TemplateRow, targets: CentralTargetView[], principalTargets: CentralPrincipalTargetView[]): CentralTemplateAdmin =>
  ({ ...summaryOf(r, targets, principalTargets), ...contentOf(r), createdAt: iso(r.created_at) });

async function selectRow(env: CentralEnv, q: SqlQueryable, id: string, lock: boolean): Promise<TemplateRow | null> {
  const { rows } = await q.query<TemplateRow>(
    `SELECT ct.id, ct.created_by_user_id, ct.name, ct.description, ct.prompt,
            ct.include_deltagere, ct.include_beslutningspunkter, ct.include_dagsorden, ct.include_dato,
            ct.allow_user_instruction, ct.allow_toggle_overrides, ct.status, ct.current_version,
            ct.created_at, ct.updated_at,
            v1.changed_by_name AS created_by_name,
            vc.changed_by_name AS last_edited_by_name, vc.changed_at AS last_edited_at
       FROM ${tbl(env, 'central_templates')} ct
       LEFT JOIN ${tbl(env, 'central_template_versions')} v1 ON v1.template_id = ct.id AND v1.version = 1
       LEFT JOIN ${tbl(env, 'central_template_versions')} vc ON vc.template_id = ct.id AND vc.version = ct.current_version
      WHERE ct.id = $1::uuid${lock ? ' FOR UPDATE OF ct' : ''}`,
    [id],
  );
  return rows[0] ?? null;
}

interface TargetRow { org_unit_uuid: string; include_descendants: boolean; name: string }
const targetView = (r: TargetRow): CentralTargetView => ({ orgUnitUuid: r.org_unit_uuid, includeDescendants: r.include_descendants, name: r.name });

async function selectTargets(env: CentralEnv, q: SqlQueryable, id: string): Promise<CentralTargetView[]> {
  const { rows } = await q.query<TargetRow>(
    `SELECT tg.org_unit_uuid, tg.include_descendants, u.name
       FROM ${tbl(env, 'central_template_targets')} tg
       JOIN ${tbl(env, 'org_units')} u ON u.uuid = tg.org_unit_uuid
      WHERE tg.template_id = $1::uuid ORDER BY tg.org_unit_uuid`,
    [id],
  );
  return rows.map(targetView);
}

interface PrincipalRow {
  kind: string;
  identifier: string;
  name: string | null;
  active: boolean | null;
  holders?: number | null;
}

const principalView = (r: PrincipalRow): CentralPrincipalTargetView => ({
  kind: r.kind as CentralPrincipalTarget['kind'],
  identifier: r.identifier,
  name: r.name ?? r.identifier, // only a hand-edited database lacks the catalogue row
  status: r.active === null ? 'unknown' : r.active ? 'active' : 'inactive',
  holders: Number(r.holders ?? 0),
});

/** Role/group targets with the catalogue's CURRENT name and state; holders only `withHolders` (else 0). */
async function selectPrincipalTargets(env: CentralEnv, q: SqlQueryable, id: string, withHolders: boolean): Promise<CentralPrincipalTargetView[]> {
  const { rows } = await q.query<PrincipalRow>(
    `SELECT pt.kind, pt.identifier, er.name, er.active${withHolders ? `, ${holdersSql(env, 'pt', '$2')} AS holders` : ''}
       FROM ${tbl(env, 'central_template_principal_targets')} pt
       LEFT JOIN ${tbl(env, 'external_roles')} er ON er.kind = pt.kind AND er.identifier = pt.identifier
      WHERE pt.template_id = $1::uuid
      ORDER BY pt.kind, pt.identifier`,
    withHolders ? [id, claimsMaxOf(env)] : [id],
  );
  return rows.map(principalView);
}

async function replacePrincipalTargets(env: CentralEnv, q: SqlQueryable, id: string, targets: readonly CentralPrincipalTarget[]): Promise<void> {
  await q.query(`DELETE FROM ${tbl(env, 'central_template_principal_targets')} WHERE template_id = $1::uuid`, [id]);
  if (targets.length === 0) return;
  await q.query(
    `INSERT INTO ${tbl(env, 'central_template_principal_targets')} (template_id, kind, identifier)
     SELECT $1::uuid, x.k, x.i FROM unnest($2::text[], $3::text[]) AS x(k, i)`,
    [id, targets.map((t) => t.kind), targets.map((t) => t.identifier)],
  );
}

/**
 * NEWLY added role/group targets: never by a bygger bound to their own units, claims mode only, and active
 * catalogue entries (a kept one may be inactive).
 */
async function assertPrincipalTargetsAllowed(
  env: CentralEnv,
  q: SqlQueryable,
  principal: Principal,
  added: readonly CentralPrincipalTarget[],
): Promise<void> {
  if (added.length === 0) return;
  if (ownUnitsOnly(env, principal)) {
    throw new ForbiddenError('Kun en administrator kan gøre en skabelon tilgængelig for roller og grupper', 'principal_targets_admin_only');
  }
  if (sourceOf(env) !== 'claims') {
    throw new ConflictError(
      'Roller og grupper kan kun vælges, når rollerne kommer fra brugernes login (ACCESS_SOURCE=claims)',
      'principal_targets_need_claims',
    );
  }
  const { rows } = await q.query(
    `SELECT 1 FROM ${tbl(env, 'external_roles')} e
       JOIN unnest($1::text[], $2::text[]) AS x(k, i) ON x.k = e.kind AND x.i = e.identifier
      WHERE e.active`,
    [added.map((t) => t.kind), added.map((t) => t.identifier)],
  );
  if (rows.length !== added.length) {
    throw new ValidationError('En valgt rolle eller gruppe findes ikke i kataloget', 'principal_target_unknown');
  }
}

/** Checked here too, so the service fails closed without the route guard. */
function assertManager(principal: Principal): void {
  if (!hasCapability(principal, 'template.manage')) throw new ForbiddenError('Du har ikke adgang til centrale skabeloner');
}

/** A template the principal may manage (FOR UPDATE with `lock`), else NotFound. */
async function loadManageable(env: CentralEnv, q: SqlQueryable, principal: Principal, id: string, lock: boolean): Promise<TemplateRow> {
  if (!isUuid(id) || !hasCapability(principal, 'template.manage')) throw new NotFoundError(NOT_FOUND);
  const row = await selectRow(env, q, id.toLowerCase(), lock);
  if (!row) throw new NotFoundError(NOT_FOUND);
  if (!hasCapability(principal, 'template.manage_all') && row.created_by_user_id !== principal.userId) {
    throw new NotOwnerError(NOT_FOUND);
  }
  return row;
}

/** Every target must be an existing org unit. */
async function assertTargetsExist(env: CentralEnv, q: SqlQueryable, targets: readonly CentralTarget[]): Promise<void> {
  if (targets.length === 0) return;
  // FOR SHARE: a concurrent deleteOrgUnit (FOR UPDATE) waits for us instead of racing the targets FK.
  const { rows } = await q.query(`SELECT uuid FROM ${tbl(env, 'org_units')} WHERE uuid = ANY($1::uuid[]) FOR SHARE`, [
    targets.map((t) => t.orgUnitUuid),
  ]);
  if (rows.length !== new Set(targets.map((t) => t.orgUnitUuid.toLowerCase())).size) {
    throw new ValidationError('En valgt enhed findes ikke', 'target_unknown');
  }
}

/**
 * The org units a person may share with as a bygger: the units their (enabled) directory row is a member of,
 * and every unit below them. Walks down at most MAX_ORG_DEPTH levels; UNION stops a cyclic tree.
 */
async function ownUnitTree(env: CentralEnv, q: SqlQueryable, userId: string): Promise<Set<string>> {
  const { rows } = await q.query<{ uuid: string }>(
    `WITH RECURSIVE tree(uuid, depth) AS (
       SELECT m.org_unit_uuid, 0
         FROM ${tbl(env, 'directory_users')} d
         JOIN ${tbl(env, 'org_unit_members')} m ON m.directory_user_uuid = d.uuid
        WHERE d.app_user_id = $1 AND d.disabled = false
       UNION
       SELECT c.uuid, t.depth + 1
         FROM ${tbl(env, 'org_units')} c
         JOIN tree t ON c.parent_uuid = t.uuid
        WHERE t.depth < $2::int
     )
     SELECT DISTINCT uuid::text AS uuid FROM tree`,
    [userId, MAX_ORG_DEPTH],
  );
  return new Set(rows.map((r) => r.uuid.toLowerCase()));
}

/** Targets in `next` that reach someone `current` did not: a new unit, or "inkl. underenheder" switched on. */
function widenedTargets(current: readonly CentralTarget[], next: readonly CentralTarget[]): CentralTarget[] {
  return next.filter(
    (t) =>
      !current.some(
        (c) => c.orgUnitUuid.toLowerCase() === t.orgUnitUuid.toLowerCase() && (c.includeDescendants || !t.includeDescendants),
      ),
  );
}

/** A bygger bound to their own units may only widen the audience within that tree; everybody else may target any unit. */
async function assertTargetsWithinOwnUnits(
  env: CentralEnv,
  q: SqlQueryable,
  principal: Principal,
  added: readonly CentralTarget[],
): Promise<void> {
  if (added.length === 0 || !ownUnitsOnly(env, principal)) return;
  const own = await ownUnitTree(env, q, principal.userId);
  if (added.some((t) => !own.has(t.orgUnitUuid.toLowerCase()))) {
    throw new ForbiddenError('Du kan kun gøre skabelonen tilgængelig for din egen enhed og enhederne under den', 'target_outside_own_units');
  }
}

async function replaceTargets(env: CentralEnv, q: SqlQueryable, id: string, targets: readonly CentralTarget[]): Promise<void> {
  await q.query(`DELETE FROM ${tbl(env, 'central_template_targets')} WHERE template_id = $1::uuid`, [id]);
  if (targets.length === 0) return;
  await q.query(
    `INSERT INTO ${tbl(env, 'central_template_targets')} (template_id, org_unit_uuid, include_descendants)
     SELECT $1::uuid, x.u, x.d FROM unnest($2::uuid[], $3::boolean[]) AS x(u, d)`,
    [id, targets.map((t) => t.orgUnitUuid), targets.map((t) => t.includeDescendants)],
  );
}

async function actorName(env: CentralEnv, q: SqlQueryable, userId: string): Promise<string | null> {
  const { rows } = await q.query<{ name: string }>(`SELECT name FROM ${tbl(env, 'users')} WHERE id = $1`, [userId]);
  return rows[0]?.name ?? null;
}

interface VersionInsert {
  templateId: string;
  version: number;
  changeType: CentralChangeType;
  changeNote: string;
  actor: Principal;
  content: CentralTemplateContent;
  targets: readonly CentralTarget[];
  principalTargets: readonly CentralPrincipalTargetSnapshot[];
}

async function appendVersion(env: CentralEnv, q: SqlQueryable, v: VersionInsert): Promise<void> {
  const name = await actorName(env, q, v.actor.userId);
  await q.query(
    `INSERT INTO ${tbl(env, 'central_template_versions')}
       (template_id, version, change_type, change_note, changed_by_user_id, changed_by_name, content, targets, principal_targets)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)`,
    [v.templateId, v.version, v.changeType, v.changeNote, v.actor.userId, name,
      JSON.stringify(v.content), JSON.stringify(sortTargets(v.targets).map(({ orgUnitUuid, includeDescendants }) => ({ orgUnitUuid, includeDescendants }))), JSON.stringify(sortPrincipal(v.principalTargets))],
  );
}

/** On the SAME transaction: throws on failure, so the whole change rolls back. */
const audit = async <T extends EventType>(env: CentralEnv, tx: SqlQueryable, event: AuditEventOf<T>) =>
  void (await recordEvent(event, { tx, table: tbl(env, 'audit_events') }));

async function reload(env: CentralEnv, q: SqlQueryable, id: string): Promise<CentralTemplateAdmin> {
  const row = await selectRow(env, q, id, false);
  if (!row) throw new NotFoundError(NOT_FOUND);
  return adminView(row, await selectTargets(env, q, id), await selectPrincipalTargets(env, q, id, true));
}

// ─── Create ────────────────────────────────────────────────────────────────

export async function createCentralTemplate(principal: Principal, input: z.output<typeof createCentralTemplateSchema>, env: CentralEnv = defaultCentralEnv()): Promise<CentralTemplateAdmin> {
  const { targets: rawTargets, principalTargets: rawPrincipal, changeNote, ...content } = input;
  const targets = sortTargets(rawTargets);
  const principalTargets = sortPrincipal(rawPrincipal);

  return inTx(env, async (tx) => {
    assertManager(principal);
    await assertTargetsExist(env, tx, targets);
    await assertTargetsWithinOwnUnits(env, tx, principal, targets);
    await assertPrincipalTargetsAllowed(env, tx, principal, principalTargets);

    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO ${tbl(env, 'central_templates')}
         (created_by_user_id, ${CENTRAL_CONTENT_FIELDS.map(column).join(', ')}, status, current_version)
       VALUES ($1, ${CENTRAL_CONTENT_FIELDS.map((_, i) => `$${i + 2}`).join(', ')}, 'active', 1)
       RETURNING id`,
      [principal.userId, ...CENTRAL_CONTENT_FIELDS.map((f) => content[f])],
    );
    const id = inserted.rows[0].id;

    await replaceTargets(env, tx, id, targets);
    await replacePrincipalTargets(env, tx, id, principalTargets);
    await appendVersion(env, tx, {
      templateId: id, version: 1, changeType: 'create', changeNote, actor: principal, content, targets,
      principalTargets: snapshotOf(await selectPrincipalTargets(env, tx, id, false)),
    });
    await audit(env, tx, {
      type: 'central_template.create', actorUserId: principal.userId, entityId: id,
      details: { version: 1, targetCount: targets.length, principalTargetCount: principalTargets.length },
    });
    return reload(env, tx, id);
  }, { principal });
}

// ─── Update (content and/or targets) ───────────────────────────────────────

export async function updateCentralTemplate(principal: Principal, id: string, input: z.output<typeof updateCentralTemplateSchema>, env: CentralEnv = defaultCentralEnv()): Promise<CentralTemplateAdmin> {
  return inTx(env, async (tx) => {
    const row = await loadManageable(env, tx, principal, id, true);
    if (row.current_version !== input.baseVersion) throw new VersionConflictError(row.current_version);
    if (row.status !== 'active') {
      throw new ConflictError('Skabelonen er arkiveret. Genopret den, før den kan ændres.', 'template_archived');
    }

    const current = contentOf(row);
    const changedFields = CENTRAL_CONTENT_FIELDS.filter((f) => input[f] !== undefined && input[f] !== current[f]);
    const next: CentralTemplateContent = { ...current };
    for (const f of changedFields) (next as unknown as Record<string, unknown>)[f] = input[f];

    const currentTargets = await selectTargets(env, tx, row.id);
    const nextTargets = input.targets === undefined ? currentTargets : sortTargets(input.targets);
    const targetsChanged = input.targets !== undefined && !sameTargets(currentTargets, nextTargets);

    const currentPrincipal = await selectPrincipalTargets(env, tx, row.id, false);
    const nextPrincipal = input.principalTargets === undefined ? currentPrincipal : sortPrincipal(input.principalTargets);
    const principalChanged = input.principalTargets !== undefined && !principalsEqual(currentPrincipal, nextPrincipal);

    if (changedFields.length === 0 && !targetsChanged && !principalChanged) {
      throw new ValidationError('Der er ingen ændringer at gemme', 'no_changes');
    }
    if (targetsChanged) {
      await assertTargetsExist(env, tx, nextTargets);
      await assertTargetsWithinOwnUnits(env, tx, principal, widenedTargets(currentTargets, nextTargets));
    }
    if (principalChanged) {
      const had = new Set(currentPrincipal.map(principalKey));
      await assertPrincipalTargetsAllowed(env, tx, principal, nextPrincipal.filter((t) => !had.has(principalKey(t))));
    }

    const newVersion = row.current_version + 1;
    const params: unknown[] = [row.id, row.current_version];
    const sets = changedFields.map((f) => {
      params.push(next[f]);
      return `${column(f)} = $${params.length}`;
    });
    const updated = await tx.query<{ current_version: number }>(
      `UPDATE ${tbl(env, 'central_templates')}
          SET ${[...sets, 'current_version = current_version + 1', 'updated_at = now()'].join(', ')}
        WHERE id = $1::uuid AND current_version = $2
        RETURNING current_version`,
      params,
    );
    if (updated.rows.length !== 1) throw new Error('central template row lock violated');

    if (targetsChanged) await replaceTargets(env, tx, row.id, nextTargets);
    if (principalChanged) await replacePrincipalTargets(env, tx, row.id, nextPrincipal);
    const principalSnapshot = principalChanged ? snapshotOf(await selectPrincipalTargets(env, tx, row.id, false)) : snapshotOf(currentPrincipal);

    const retargetOnly = changedFields.length === 0;
    await appendVersion(env, tx, {
      templateId: row.id, version: newVersion, changeType: retargetOnly ? 'retarget' : 'update', changeNote: input.changeNote,
      actor: principal, content: next, targets: nextTargets, principalTargets: principalSnapshot,
    });
    const changed = [...changedFields, ...(targetsChanged ? (['targets'] as const) : []), ...(principalChanged ? (['principalTargets'] as const) : [])];
    await audit(env, tx, retargetOnly
        ? { type: 'central_template.retarget', actorUserId: principal.userId, entityId: row.id, details: { version: newVersion, targetCount: nextTargets.length, principalTargetCount: nextPrincipal.length } }
        : { type: 'central_template.update', actorUserId: principal.userId, entityId: row.id, details: { version: newVersion, changedFields: changed } },
    );
    return reload(env, tx, row.id);
  }, { principal, entityId: id });
}

// ─── Archive / restore ─────────────────────────────────────────────────────

async function changeStatus(principal: Principal, id: string, input: StateInput, to: CentralStatus, env: CentralEnv): Promise<CentralTemplateAdmin> {
  const archiving = to === 'archived';

  return inTx(env, async (tx) => {
    const row = await loadManageable(env, tx, principal, id, true);
    if (row.current_version !== input.baseVersion) throw new VersionConflictError(row.current_version);
    if (row.status === to) {
      throw archiving
        ? new ConflictError('Skabelonen er allerede arkiveret', 'already_archived')
        : new ConflictError('Skabelonen er ikke arkiveret', 'not_archived');
    }

    const newVersion = row.current_version + 1;
    const updated = await tx.query<{ current_version: number }>(
      `UPDATE ${tbl(env, 'central_templates')}
          SET status = $3, current_version = current_version + 1, updated_at = now()
        WHERE id = $1::uuid AND current_version = $2
        RETURNING current_version`,
      [row.id, row.current_version, to],
    );
    if (updated.rows.length !== 1) throw new Error('central template row lock violated');

    const targets = await selectTargets(env, tx, row.id);
    const principalTargets = await selectPrincipalTargets(env, tx, row.id, false);
    await appendVersion(env, tx, {
      templateId: row.id, version: newVersion, changeType: archiving ? 'archive' : 'restore', changeNote: input.changeNote,
      actor: principal, content: contentOf(row), targets, principalTargets: snapshotOf(principalTargets),
    });
    await audit(env, tx, {
      type: archiving ? 'central_template.archive' : 'central_template.restore', actorUserId: principal.userId, entityId: row.id, details: { version: newVersion },
    });
    return reload(env, tx, row.id);
  }, { principal, entityId: id });
}

type StateInput = z.output<typeof centralStateChangeSchema>;
export const archiveCentralTemplate = (principal: Principal, id: string, input: StateInput, env = defaultCentralEnv()) =>
  changeStatus(principal, id, input, 'archived', env);
export const restoreCentralTemplate = (principal: Principal, id: string, input: StateInput, env = defaultCentralEnv()) =>
  changeStatus(principal, id, input, 'active', env);

// ─── Reads ─────────────────────────────────────────────────────────────────

/** The templates the caller manages (own, or all with template.manage_all); active only by default. */
export async function listManageableTemplates(principal: Principal, opts: { status?: CentralStatusFilter } = {}, env: CentralEnv = defaultCentralEnv()): Promise<CentralTemplateListItem[]> {
  const q = env.runner;
  if (!hasCapability(principal, 'template.manage')) return [];
  const all = hasCapability(principal, 'template.manage_all');

  const status = opts.status ?? 'active';
  const { rows } = await q.query<TemplateRow>(
    `SELECT ct.id, ct.name, ct.description, ct.status, ct.current_version, ct.updated_at,
            v1.changed_by_name AS created_by_name,
            vc.changed_by_name AS last_edited_by_name, vc.changed_at AS last_edited_at
       FROM ${tbl(env, 'central_templates')} ct
       LEFT JOIN ${tbl(env, 'central_template_versions')} v1 ON v1.template_id = ct.id AND v1.version = 1
       LEFT JOIN ${tbl(env, 'central_template_versions')} vc ON vc.template_id = ct.id AND vc.version = ct.current_version
      WHERE ($1::text IS NULL OR ct.status = $1)
        AND ($2::text IS NULL OR ct.created_by_user_id = $2)
      ORDER BY ct.updated_at DESC, ct.id`,
    [status === 'all' ? null : status, all ? null : principal.userId],
  );
  // The audience of every listed template, two statements for the whole page.
  const ids = rows.map((r) => r.id);
  const orgTargets = new Map<string, CentralTargetView[]>();
  const principalTargets = new Map<string, CentralPrincipalTargetView[]>();
  const add = <T>(m: Map<string, T[]>, key: string, v: T) => m.set(key, [...(m.get(key) ?? []), v]);
  if (ids.length > 0) {
    const org = await q.query<TargetRow & { template_id: string }>(
      `SELECT tg.template_id, tg.org_unit_uuid, tg.include_descendants, u.name
         FROM ${tbl(env, 'central_template_targets')} tg
         JOIN ${tbl(env, 'org_units')} u ON u.uuid = tg.org_unit_uuid
        WHERE tg.template_id = ANY($1::uuid[]) ORDER BY tg.org_unit_uuid`,
      [ids],
    );
    for (const t of org.rows) add(orgTargets, t.template_id, targetView(t));
    const pr = await q.query<PrincipalRow & { template_id: string }>(
      `SELECT pt.template_id, pt.kind, pt.identifier, er.name, er.active, ${holdersSql(env, 'pt', '$2')} AS holders
         FROM ${tbl(env, 'central_template_principal_targets')} pt
         LEFT JOIN ${tbl(env, 'external_roles')} er ON er.kind = pt.kind AND er.identifier = pt.identifier
        WHERE pt.template_id = ANY($1::uuid[]) ORDER BY pt.kind, pt.identifier`,
      [ids, claimsMaxOf(env)],
    );
    for (const t of pr.rows) add(principalTargets, t.template_id, principalView(t));
  }
  return rows.map((r) => summaryOf(r, orgTargets.get(r.id) ?? [], principalTargets.get(r.id) ?? []));
}

export async function getManageableTemplate(principal: Principal, id: string, env: CentralEnv = defaultCentralEnv()): Promise<CentralTemplateAdmin> {
  const row = await loadManageable(env, env.runner, principal, id, false);
  return adminView(row, await selectTargets(env, env.runner, row.id), await selectPrincipalTargets(env, env.runner, row.id, true));
}

/** The changelog, newest first. Same rule as the template itself. */
export async function listVersions(principal: Principal, id: string, env: CentralEnv = defaultCentralEnv()): Promise<CentralTemplateVersion[]> {
  const row = await loadManageable(env, env.runner, principal, id, false);
  const { rows } = await env.runner.query<{
    version: number; change_type: string; change_note: string; changed_by_name: string | null; changed_at: Date | string;
    content: CentralTemplateContent; targets: CentralTarget[]; principal_targets: CentralPrincipalTargetSnapshot[] | null;
  }>(
    `SELECT version, change_type, change_note, changed_by_name, changed_at, content, targets, principal_targets
       FROM ${tbl(env, 'central_template_versions')}
      WHERE template_id = $1::uuid
      ORDER BY version DESC`,
    [row.id],
  );
  return rows.map((r) => ({
    version: r.version, changeType: r.change_type as CentralChangeType, changeNote: r.change_note, changedByName: r.changed_by_name ?? null,
    changedAt: iso(r.changed_at), content: r.content, targets: r.targets, principalTargets: r.principal_targets ?? [],
  }));
}

/**
 * The org units for the audience picker: every unit, or for a bygger bound to their own units only those and
 * the ones below them, the same set the writes accept. A parent outside the set becomes null, so the
 * bygger's own units are the roots of their tree.
 */
export async function listAudienceOrgUnits(principal: Principal, env: CentralEnv = defaultCentralEnv()): Promise<CentralScopeOrgUnit[]> {
  if (!hasCapability(principal, 'template.manage')) return [];
  const all = await env.runner.query<{ uuid: string; name: string; parent_uuid: string | null }>(
    `SELECT uuid, name, parent_uuid FROM ${tbl(env, 'org_units')} ORDER BY lower(name), uuid`,
    [],
  );
  let rows = all.rows;
  if (ownUnitsOnly(env, principal)) {
    const own = await ownUnitTree(env, env.runner, principal.userId);
    rows = rows.filter((r) => own.has(String(r.uuid).toLowerCase()));
  }
  const known = new Set(rows.map((r) => r.uuid));
  return rows.map((r) => ({ uuid: r.uuid, name: r.name, parentUuid: r.parent_uuid !== null && known.has(r.parent_uuid) ? r.parent_uuid : null }));
}

/** The whole role/group catalogue for the picker (inactive entries too), names and identifiers only; callers hold template.manage. */
export async function listCatalogue(env: CentralEnv = defaultCentralEnv()): Promise<{ entries: CentralCatalogueEntry[]; lastRefreshedAt: string | null }> {
  const { rows } = await env.runner.query<{
    kind: string; identifier: string; name: string; source: string; active: boolean; synced_at: Date | string; holders: number;
  }>(
    `WITH held AS (
       SELECT ur.kind, ur.identifier, count(*)::int AS holders
         FROM ${tbl(env, 'user_external_roles')} ur
        WHERE ${heldRoleSql((table) => tbl(env, table), 'ur', '$1')}
        GROUP BY ur.kind, ur.identifier
     )
     SELECT er.kind, er.identifier, er.name, er.source, er.active, er.synced_at, COALESCE(h.holders, 0) AS holders
       FROM ${tbl(env, 'external_roles')} er
       LEFT JOIN held h ON h.kind = er.kind AND h.identifier = er.identifier
      ORDER BY er.active DESC, er.kind, lower(er.name), er.identifier`,
    [claimsMaxOf(env)],
  );
  const refreshed = rows.filter((r) => r.source === 'rollekatalog').map((r) => iso(r.synced_at));
  return {
    entries: rows.map((r) => ({
      kind: r.kind as CentralCatalogueEntry['kind'], identifier: r.identifier, name: r.name,
      source: r.source as CentralCatalogueEntry['source'], active: r.active, holders: Number(r.holders ?? 0),
    })),
    lastRefreshedAt: refreshed.length > 0 ? refreshed.reduce((a, b) => (a > b ? a : b)) : null,
  };
}
