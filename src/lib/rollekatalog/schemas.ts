// WHITELIST schemas for the Rollekatalog responses (shapes from the OS2rollekatalog 2026r4 source).
// Every object is `.strip()`ped, so an unnamed field never enters our types: the privacy boundary
// that keeps cpr, nemloginUuid, phone and KLE out. Adding a field is a privacy decision.
//
// Arrays are parsed ROW BY ROW: Rollekatalog's uuids are free varchar(36), so one legacy row must
// not fail a 50,000-user answer. A bad row is DROPPED and COUNTED (never stored or logged); a
// payload-level shape error, or more bad rows than max(3, 5 %) in one array, fails the whole
// payload as invalid_response before anything is written.
import { z } from 'zod';
import { UUID_RE } from '@/lib/ids';
import { RollekatalogError } from './errors';
import { isOrgUnitConstraintType, type ScopeConstraint } from './types';

const lower = (s: string) => s.trim().toLowerCase();

/** A uuid, normalised to lower case. Anything else is a malformed payload. */
const uuidStr = z.string().trim().regex(UUID_RE).transform(lower);

/** Optional uuid: absent, null or NOT a uuid all become null (e.g. an AD-style extUuid; the row is then keyed on `uuid`). */
const lenientUuid = z
  .unknown()
  .transform((v) => (typeof v === 'string' && UUID_RE.test(v.trim()) ? lower(v) : null));

const INVALID_ROWS_MIN_ALLOWANCE = 3;
const INVALID_ROWS_MAX_PERCENT = 5;

/** Fails the payload (invalid_response) when an array of `total` rows has more bad rows than max(3, 5 %, rounded down). */
function guardInvalidRows(bad: number, total: number, ctx: z.RefinementCtx): void {
  const allowance = Math.max(INVALID_ROWS_MIN_ALLOWANCE, Math.floor((total * INVALID_ROWS_MAX_PERCENT) / 100));
  if (bad > allowance) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'too many invalid rows' });
}

/** Optional string: absent, null or blank all become null. */
const optStr = z
  .string()
  .nullish()
  .transform((v) => {
    const t = v?.trim();
    return t ? t : null;
  });

// ─── organisation v3 ───────────────────────────────────────────────────────

const positionSchema = z
  .object({
    orgUnitUuid: lenientUuid,
    titleUuid: optStr,
    doNotInherit: z.boolean().nullish().transform((v) => v === true),
  })
  .strip();

// `positions` stays raw here: each entry is validated on its own, so one broken position
// costs that position only, never the user.
const orgUserRowSchema = z
  .object({
    uuid: uuidStr,
    extUuid: lenientUuid,
    userId: optStr,
    name: optStr,
    email: optStr,
    // Required on purpose: a missing flag must not be read as "enabled".
    disabled: z.boolean(),
    positions: z.array(z.unknown()).nullish(),
  })
  .strip();

const orgUnitSchema = z.object({ uuid: uuidStr, name: z.string(), parentOrgUnitUuid: lenientUuid }).strip();

type RkPosition = { orgUnitUuid: string } & Omit<z.output<typeof positionSchema>, 'orgUnitUuid'>;
type RkUser = Omit<z.output<typeof orgUserRowSchema>, 'name' | 'positions'> & { name: string; positions: RkPosition[] };

export interface RkOrganisation {
  users: RkUser[];
  orgUnits: z.output<typeof orgUnitSchema>[];
  /**
   * Rows dropped for failing their schema (counts only). `positions` counts entries with a wrong
   * SHAPE; a position whose orgUnitUuid is merely not a uuid is dropped quietly (that unit is
   * itself a skipped unit, already counted under `orgUnits`).
   */
  skipped: { users: number; orgUnits: number; positions: number };
}

function toUser(row: z.output<typeof orgUserRowSchema>): { user: RkUser; skippedPositions: number } {
  const positions: RkPosition[] = [];
  let skippedPositions = 0;
  for (const raw of row.positions ?? []) {
    const p = positionSchema.safeParse(raw);
    if (!p.success) {
      skippedPositions++;
      continue;
    }
    // A position without a (valid) unit says nothing about membership.
    if (p.data.orgUnitUuid) {
      positions.push({ orgUnitUuid: p.data.orgUnitUuid, titleUuid: p.data.titleUuid, doNotInherit: p.data.doNotInherit });
    }
  }
  return { user: { ...row, name: row.name ?? row.userId ?? row.uuid, positions }, skippedPositions };
}

export const organisationSchema = z
  .object({
    users: z.array(z.unknown()),
    orgUnits: z.array(z.unknown()),
  })
  .strip()
  .transform((raw, ctx): RkOrganisation => {
    const users: RkUser[] = [];
    let skippedUsers = 0;
    let skippedPositions = 0;
    for (const row of raw.users) {
      const parsed = orgUserRowSchema.safeParse(row);
      if (!parsed.success) {
        skippedUsers++;
        continue;
      }
      const { user, skippedPositions: sp } = toUser(parsed.data);
      skippedPositions += sp;
      users.push(user);
    }

    const orgUnits: RkOrganisation['orgUnits'] = [];
    let skippedUnits = 0;
    for (const row of raw.orgUnits) {
      const parsed = orgUnitSchema.safeParse(row);
      if (parsed.success) orgUnits.push(parsed.data);
      else skippedUnits++;
    }

    guardInvalidRows(skippedUsers, raw.users.length, ctx);
    guardInvalidRows(skippedUnits, raw.orgUnits.length, ctx);
    return { users, orgUnits, skipped: { users: skippedUsers, orgUnits: skippedUnits, positions: skippedPositions } };
  });

// ─── role assignments with constraints ─────────────────────────────────────

const listOf = <T extends z.ZodTypeAny>(item: T) => z.array(item).nullish().transform((v) => v ?? []);

// constraintType is the type's entityId (a URL), never its name or uuid.
const constraintValueSchema = z.object({ constraintType: z.string(), constraintValues: listOf(z.string()) }).strip();

// Only the two org-unit constraint types survive parsing: KLE and every other type are dropped
// HERE. All we keep of them is one bit (a non-empty constraint of a type we do not recognise),
// which the scope derivation needs to fail closed.
const assignmentSchema = z
  .object({ roleIdentifier: z.string(), roleName: optStr, roleConstraintValues: listOf(constraintValueSchema) })
  .strip()
  .transform((a) => {
    const orgUnitConstraints: ScopeConstraint[] = [];
    let hasUnrecognisedConstraints = false;
    for (const c of a.roleConstraintValues) {
      if (isOrgUnitConstraintType(c.constraintType)) {
        orgUnitConstraints.push({ constraintType: c.constraintType.trim(), constraintValues: c.constraintValues });
      } else if (c.constraintValues.some((v) => v.trim() !== '')) {
        hasUnrecognisedConstraints = true;
      }
    }
    return { roleIdentifier: a.roleIdentifier, roleName: a.roleName, roleConstraintValues: orgUnitConstraints, hasUnrecognisedConstraints };
  });
type RkAssignment = z.output<typeof assignmentSchema>;

// Each entry of `assignments` is validated on its own. A failing entry is dropped and the role it
// named (when readable) goes into `invalidRoles`: the mapper then drops the WHOLE (user, role)
// group, so a dropped scoped entry cannot leave an unconstrained sibling that widens to global.
const userAssignmentsRowSchema = z
  .object({ extUuid: lenientUuid, userId: optStr, assignments: z.array(z.unknown()).nullish() })
  .strip();

export interface RkUserAssignments {
  extUuid: string | null;
  userId: string | null;
  assignments: RkAssignment[];
  /** Trimmed roleIdentifiers of entries that failed validation and were dropped (only when readable). */
  invalidRoles: string[];
}

export interface RkRoleAssignments {
  rows: RkUserAssignments[];
  /** Dropped rows plus dropped assignment entries inside valid rows. Counts only. */
  skipped: number;
}

/** The roleIdentifier of an entry that failed its schema, when it is still readable. */
function readableRole(entry: unknown): string | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const id = (entry as Record<string, unknown>).roleIdentifier;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

export const roleAssignmentsSchema = z.array(z.unknown()).transform((raw, ctx): RkRoleAssignments => {
  const rows: RkUserAssignments[] = [];
  let skippedRows = 0;
  let skippedEntries = 0;
  let totalEntries = 0;
  for (const row of raw) {
    const parsed = userAssignmentsRowSchema.safeParse(row);
    if (!parsed.success) {
      skippedRows++;
      continue;
    }
    const assignments: RkAssignment[] = [];
    const invalidRoles = new Set<string>();
    for (const entry of parsed.data.assignments ?? []) {
      totalEntries++;
      const a = assignmentSchema.safeParse(entry);
      if (a.success) {
        assignments.push(a.data);
      } else {
        skippedEntries++;
        const role = readableRole(entry);
        if (role) invalidRoles.add(role);
      }
    }
    rows.push({ extUuid: parsed.data.extUuid, userId: parsed.data.userId, assignments, invalidRoles: [...invalidRoles].sort() });
  }
  guardInvalidRows(skippedRows, raw.length, ctx);
  guardInvalidRows(skippedEntries, totalEntries, ctx);
  return { rows, skipped: skippedRows + skippedEntries };
});

// ─── role catalogue (user roles and role groups) ───────────────────────────
// Names and identifiers ONLY, by decision (itSystemName and description are dropped).

const CATALOGUE_VALUE_MAX = 200;

interface RkCatalogueEntry {
  kind: 'role' | 'group';
  identifier: string;
  name: string;
}

export interface RkCatalogue {
  entries: RkCatalogueEntry[];
  /** Rows dropped for failing the schema, and duplicates dropped (first wins). Counts only. */
  skipped: number;
}

const catalogueText = z.string().trim().min(1).max(CATALOGUE_VALUE_MAX);
// The numeric database id of a user role / role group, as a number or a digit string.
const numericId = z
  .union([z.number().int().nonnegative(), z.string().trim().regex(/^\d{1,18}$/)])
  .transform((v) => String(v));

// A user role carries a string `identifier` when the endpoint lists it; the id is the fallback key.
const userRoleRowSchema = z
  .object({ id: numericId.nullish(), identifier: z.string().nullish(), name: catalogueText })
  .strip()
  .transform((r, ctx) => {
    const ident = r.identifier?.trim();
    const identifier = ident ? ident : r.id ?? '';
    if (identifier === '' || identifier.length > CATALOGUE_VALUE_MAX) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'no usable identifier' });
      return z.NEVER;
    }
    return { identifier, name: r.name };
  });

const roleGroupRowSchema = z
  .object({ id: numericId, name: catalogueText })
  .strip()
  .transform((r) => ({ identifier: r.id, name: r.name }));

function catalogueSchema(kind: RkCatalogueEntry['kind'], row: z.ZodType<{ identifier: string; name: string }, z.ZodTypeDef, unknown>) {
  return z.array(z.unknown()).transform((raw, ctx): RkCatalogue => {
    const seen = new Set<string>();
    const entries: RkCatalogueEntry[] = [];
    let skipped = 0;
    let invalid = 0;
    for (const item of raw) {
      const parsed = row.safeParse(item);
      if (!parsed.success) {
        invalid++;
        skipped++;
        continue;
      }
      if (seen.has(parsed.data.identifier)) {
        skipped++;
        continue;
      }
      seen.add(parsed.data.identifier);
      entries.push({ kind, ...parsed.data });
    }
    guardInvalidRows(invalid, raw.length, ctx);
    return { entries, skipped };
  });
}

export const userRolesCatalogueSchema = catalogueSchema('role', userRoleRowSchema);
export const roleGroupsCatalogueSchema = catalogueSchema('group', roleGroupRowSchema);

/** Parses a response body; a mismatch is `invalid_response` and never echoes the data. */
export function parseOrThrow<S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const res = schema.safeParse(data);
  if (!res.success) throw new RollekatalogError('invalid_response');
  return res.data;
}
