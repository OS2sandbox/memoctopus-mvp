// ACCESS_SOURCE=claims: at every SSO login, in ONE transaction, the user's source='claims' role_assignments and
// user_external_roles are REPLACED by what the claims say now. Fail closed: a malformed claim keeps nothing,
// unknown values grant nothing, only catalogue values are stored. Claim values are never logged or audited.
import { authConfigCatalogue, authRolesConfig, providerClaimSpecs, type ClaimListSpec, type RolesConfig } from '@/lib/auth/providers';
import { accessSource } from './config';
import { defaultRunner, errorLabel, type SqlQueryable, type SqlRunner } from './pg-runner';
import type { RoleKey } from './types';

type ClaimValues =
  | { status: 'unconfigured' }
  | { status: 'invalid' }
  | { status: 'ok'; values: string[] };

const MAX_VALUES = 1000;
const MAX_VALUE_LENGTH = 512;

/** An own property of a plain object, never an inherited one (`__proto__`, `constructor`, ...). */
function own(obj: unknown, key: string): { found: boolean; value?: unknown } {
  if (obj !== null && typeof obj === 'object' && !Array.isArray(obj) && Object.hasOwn(obj, key)) {
    return { found: true, value: (obj as Record<string, unknown>)[key] };
  }
  return { found: false };
}

/** The exact key first (SAML attribute names are URLs full of dots), then a dotted path (`realm_access.roles`). */
export function readClaim(claims: Record<string, unknown>, name: string): unknown {
  const exact = own(claims, name);
  if (exact.found) return exact.value;
  if (!name.includes('.')) return undefined;
  let cur: unknown = claims;
  for (const part of name.split('.')) {
    const next = own(cur, part);
    if (!next.found) return undefined;
    cur = next.value;
  }
  return cur;
}

/** One role/group claim as trimmed, deduplicated values: absent = none, a wrong shape = invalid. */
export function extractClaimValues(claims: Record<string, unknown>, spec: ClaimListSpec | undefined): ClaimValues {
  if (!spec) return { status: 'unconfigured' };
  const raw = readClaim(claims, spec.name);
  if (raw === undefined || raw === null) return { status: 'ok', values: [] };

  let list: unknown[];
  if (spec.format === 'delimited') {
    if (typeof raw !== 'string') return { status: 'invalid' };
    list = raw.split(spec.separator);
  } else if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    list = [raw]; // a single value is often sent as a bare string
  } else {
    return { status: 'invalid' };
  }
  if (list.length > MAX_VALUES) return { status: 'invalid' };

  const values = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'string') return { status: 'invalid' };
    const v = item.trim();
    if (v === '') continue;
    if (v.length > MAX_VALUE_LENGTH) return { status: 'invalid' };
    values.add(v);
  }
  return { status: 'ok', values: [...values] };
}

/** Only the claims the role/group specs read (the top-level key of a dotted path), for the in-memory hand-over. */
export function claimSubset(
  claims: Record<string, unknown>,
  specs: { rolesClaim?: ClaimListSpec; groupsClaim?: ClaimListSpec },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const spec of [specs.rolesClaim, specs.groupsClaim]) {
    if (!spec) continue;
    for (const key of [spec.name, spec.name.split('.')[0]]) {
      const hit = own(claims, key);
      if (hit.found) {
        out[key] = hit.value;
        break;
      }
    }
  }
  return out;
}

type RoleMap = ReadonlyMap<string, { role: RoleKey }>;

/** The provider's own `byProvider` maps, else the global ones only when the file has exactly one provider. */
export function roleMapsFor(
  config: RolesConfig,
  providerId: string,
): { appRoleMap: RoleMap; groupRoleMap: RoleMap } | null {
  if (config.state !== 'ok') return null;
  const own = config.byProvider.get(providerId);
  if (own) return own;
  return config.providerCount === 1 ? config : null;
}

/** Roles that the mapping grants for these claim values. Unknown values grant nothing. */
function mapClaimRoles(values: readonly string[], map: RoleMap): RoleKey[] {
  const roles = new Set<RoleKey>();
  for (const v of values) {
    const hit = map.get(v);
    if (hit) roles.add(hit.role);
  }
  return [...roles];
}

interface ClaimsDecision {
  roles: RoleKey[];
  /** Role/group values the IdP claimed, to be filtered through the catalogue. */
  external: Array<{ kind: 'role' | 'group'; identifier: string }>;
}

/** Pure: what one login's claims mean. No claims, no spec or a malformed claim give nothing. */
export function decideFromClaims(
  claims: Record<string, unknown> | null,
  providerId: string,
  rolesConfig: RolesConfig = authRolesConfig(),
  specs = providerClaimSpecs(providerId),
  catalogue: ReadonlyArray<{ kind: 'role' | 'group'; identifier: string; providers?: readonly string[] }> = authConfigCatalogue(),
): ClaimsDecision {
  const none: ClaimsDecision = { roles: [], external: [] };
  if (!claims || !specs) return none;

  const roleValues = extractClaimValues(claims, specs.rolesClaim);
  const groupValues = extractClaimValues(claims, specs.groupsClaim);
  // One malformed claim poisons the whole login: half of an IdP's statement is not safe to act on.
  if (roleValues.status === 'invalid' || groupValues.status === 'invalid') return none;

  const roles = new Set<RoleKey>();
  const maps = roleMapsFor(rolesConfig, providerId);
  if (maps) {
    if (roleValues.status === 'ok') mapClaimRoles(roleValues.values, maps.appRoleMap).forEach((r) => roles.add(r));
    if (groupValues.status === 'ok') mapClaimRoles(groupValues.values, maps.groupRoleMap).forEach((r) => roles.add(r));
  }

  // A catalogue entry that names providers only matches values that arrive through one of them.
  const forbidden = new Set(
    catalogue
      .filter((e) => e.providers && !e.providers.includes(providerId))
      .map((e) => `${e.kind}\u0000${e.identifier}`),
  );
  const external: ClaimsDecision['external'] = [];
  const add = (kind: 'role' | 'group', identifier: string) => {
    if (!forbidden.has(`${kind}\u0000${identifier}`)) external.push({ kind, identifier });
  };
  if (roleValues.status === 'ok') roleValues.values.forEach((identifier) => add('role', identifier));
  if (groupValues.status === 'ok') groupValues.values.forEach((identifier) => add('group', identifier));
  return { roles: [...roles], external };
}

interface ApplyResult {
  outcome: 'applied' | 'skipped_not_claims_mode' | 'skipped_disabled';
  rolesWritten: number;
  externalStored: number;
}

/** The user's directory row (created on the first claims login), locked; null when the person is disabled. */
async function lockDirectoryUser(tx: SqlQueryable, userId: string): Promise<string | null> {
  const find = () =>
    tx.query<{ uuid: string; disabled: boolean }>(
      'SELECT uuid, disabled FROM public.directory_users WHERE app_user_id = $1 FOR UPDATE',
      [userId],
    );
  let row = (await find()).rows[0];
  if (!row) {
    // ON CONFLICT: a concurrent login created the row between our SELECT and INSERT.
    await tx.query(
      `INSERT INTO public.directory_users (name, email, source, app_user_id)
       SELECT name, email, 'claims', id FROM public.users WHERE id = $1
       ON CONFLICT (app_user_id) DO NOTHING`,
      [userId],
    );
    row = (await find()).rows[0];
  }
  if (!row) throw new Error('claims: app user vanished');
  return row.disabled ? null : row.uuid;
}

async function replaceExternalRoles(
  tx: SqlQueryable,
  userId: string,
  external: ClaimsDecision['external'],
): Promise<number> {
  await tx.query('DELETE FROM public.user_external_roles WHERE user_id = $1', [userId]);
  if (external.length === 0) return 0;
  // Only values in the active catalogue are stored (the composite FK enforces it for any other writer).
  const stored = await tx.query(
    `INSERT INTO public.user_external_roles (user_id, kind, identifier, seen_at)
     SELECT $1, e.kind, e.identifier, now()
       FROM public.external_roles e
       JOIN unnest($2::text[], $3::text[]) AS c(kind, identifier)
         ON c.kind = e.kind AND c.identifier = e.identifier
      WHERE e.active
     RETURNING 1`,
    [userId, external.map((e) => e.kind), external.map((e) => e.identifier)],
  );
  return stored.rows.length;
}

/** Replaces the claims rows with what this login's claims decide (null claims clear). Throws on a DB error. */
export async function applyClaimsLogin(
  input: { userId: string; providerId: string; claims: Record<string, unknown> | null },
  runner: SqlRunner = defaultRunner(),
): Promise<ApplyResult> {
  if (accessSource() !== 'claims') return { outcome: 'skipped_not_claims_mode', rolesWritten: 0, externalStored: 0 };
  const decision = decideFromClaims(input.claims, input.providerId);

  return runner.transaction(async (tx) => {
    const directoryUuid = await lockDirectoryUser(tx, input.userId);
    if (directoryUuid === null) {
      await clearTx(tx, input.userId);
      return { outcome: 'skipped_disabled' as const, rolesWritten: 0, externalStored: 0 };
    }
    await tx.query(`DELETE FROM public.role_assignments WHERE directory_user_uuid = $1 AND source = 'claims'`, [
      directoryUuid,
    ]);
    for (const role of decision.roles) {
      await tx.query(
        `INSERT INTO public.role_assignments
           (directory_user_uuid, role_key, source, synced_at, created_by_user_id)
         VALUES ($1, $2, 'claims', now(), NULL)`,
        [directoryUuid, role],
      );
    }
    const externalStored = await replaceExternalRoles(tx, input.userId, decision.external);
    return { outcome: 'applied' as const, rolesWritten: decision.roles.length, externalStored };
  });
}

async function clearTx(tx: SqlQueryable, userId: string): Promise<void> {
  await tx.query(
    `DELETE FROM public.role_assignments ra USING public.directory_users du
      WHERE ra.directory_user_uuid = du.uuid AND du.app_user_id = $1 AND ra.source = 'claims'`,
    [userId],
  );
  await tx.query('DELETE FROM public.user_external_roles WHERE user_id = $1', [userId]);
}

/** Removes everything claims gave this user (a password sign-in, a failed apply). Safe in every mode. */
export async function clearClaimsRoles(userId: string, runner: SqlRunner = defaultRunner()): Promise<void> {
  await runner.transaction((tx) => clearTx(tx, userId));
}

/** applyClaimsLogin that never throws: on any error it logs a label and best-effort clears (fail closed). */
export async function applyClaimsLoginSafely(
  input: { userId: string; providerId: string; claims: Record<string, unknown> | null },
  runner: SqlRunner = defaultRunner(),
): Promise<void> {
  try {
    await applyClaimsLogin(input, runner);
  } catch (err) {
    console.error(`[authz] login step failed: apply_claims (${errorLabel(err)})`);
    try {
      await clearClaimsRoles(input.userId, runner);
    } catch (clearErr) {
      console.error(`[authz] login step failed: clear_claims (${errorLabel(clearErr)})`);
    }
  }
}
