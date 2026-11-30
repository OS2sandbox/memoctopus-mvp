// Which ACTIVE central templates a user RECEIVES: a member (via a non-disabled, linked directory user) of a
// target unit or, with include_descendants, of a descendant; or, in claims mode only, a holder of a targeted
// active catalogue role/group from a fresh login. Everybody else gets nothing (fail closed); the list and
// resolveCentralTemplate share the predicate, so a non-recipient gets the identical "not found". ONE query
// per call (cycle-safe, depth-capped). Only resolveCentralTemplate reads the prompt, into an internal type.
import { pool } from '@/lib/db';
import { claimsFreshnessSeconds } from '@/lib/authz/config';
import { MAX_ORG_DEPTH } from '@/lib/authz/scope';
import { UUID_RE } from '@/lib/ids';
import { heldRoleSql, qualifyTable } from './audience-sql';
import type { CentralSkabelonSummary } from './central-types';

export interface ResolveEnv {
  /** 'public' in production; a trusted constant, never request input. */
  schema: string;
  query: (text: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  /** Test seam: claims freshness in seconds, null = no role/group branch. Omitted: from the access mode. */
  claimsMaxSeconds?: number | null;
}

const defaultResolveEnv = (): ResolveEnv => ({ schema: 'public', query: (text, params) => pool.query(text, params) });

const qualified = (env: ResolveEnv) => (table: string) => qualifyTable(env.schema, table);

// Columns shared by both reads. `prompt` is deliberately NOT in this list.
const SUMMARY_COLUMNS = `ct.id, ct.name, ct.description, ct.include_deltagere, ct.include_beslutningspunkter,
       ct.include_dagsorden, ct.include_dato, ct.allow_user_instruction, ct.allow_toggle_overrides,
       ct.current_version`;

/**
 * The recipient predicate: $1 user id, $2 depth cap, $3 claims freshness (null = no role/group branch),
 * $4 template id when `byId`. Org units: mine (own units) -> chain (plus ancestors) -> cand (templates
 * targeting one of mine, or an ancestor when the target includes descendants).
 */
function audienceSql(t: (table: string) => string, byId: boolean): { cte: string; where: string } {
  return {
    cte: `WITH RECURSIVE mine(uuid) AS (
         SELECT DISTINCT m.org_unit_uuid
           FROM ${t('directory_users')} d
           JOIN ${t('org_unit_members')} m ON m.directory_user_uuid = d.uuid
          WHERE d.app_user_id = $1 AND d.disabled = false
       ),
       chain(uuid, parent_uuid, depth) AS (
         SELECT u.uuid, u.parent_uuid, 0
           FROM ${t('org_units')} u
          WHERE u.uuid IN (SELECT uuid FROM mine)
         UNION
         SELECT p.uuid, p.parent_uuid, c.depth + 1
           FROM ${t('org_units')} p
           JOIN chain c ON p.uuid = c.parent_uuid
          WHERE c.depth < $2::int
       ),
       cand(template_id) AS (
         SELECT DISTINCT tg.template_id
           FROM ${t('central_template_targets')} tg
           JOIN ${t('central_templates')} ct ON ct.id = tg.template_id
          WHERE ct.status = 'active'${byId ? ' AND ct.id = $4::uuid' : ''}
            AND (tg.org_unit_uuid IN (SELECT uuid FROM mine)
                 OR (tg.include_descendants AND tg.org_unit_uuid IN (SELECT uuid FROM chain)))
       )`,
    where: `ct.status = 'active'
        AND (
          ct.id IN (SELECT template_id FROM cand)
          OR ct.id IN (
            SELECT pt.template_id
              FROM ${t('central_template_principal_targets')} pt
              JOIN ${t('user_external_roles')} ur ON ur.kind = pt.kind AND ur.identifier = pt.identifier
              JOIN ${t('external_roles')} er ON er.kind = pt.kind AND er.identifier = pt.identifier AND er.active
             WHERE ur.user_id = $1
               AND ${heldRoleSql(t, 'ur', '$3')}
          )
        )`,
  };
}

const flagsOf = (r: Record<string, unknown>) => ({
  includeDeltagere: r.include_deltagere === true,
  includeBeslutningspunkter: r.include_beslutningspunkter === true,
  includeDagsorden: r.include_dagsorden === true,
  includeDato: r.include_dato === true,
  allowUserInstruction: r.allow_user_instruction === true,
  allowToggleOverrides: r.allow_toggle_overrides === true,
});

/** Server-internal: carries the prompt. Distinct from CentralSkabelonSummary on purpose. */
export type ResolvedCentralTemplate = { id: string; version: number; prompt: string } & ReturnType<typeof flagsOf>;

const summaryOf = (r: Record<string, unknown>): CentralSkabelonSummary =>
  ({ id: String(r.id), source: 'central', name: String(r.name), description: String(r.description ?? ''), ...flagsOf(r), locked: true, version: Number(r.current_version) });

export async function listCentralForUser(userId: string, env: ResolveEnv = defaultResolveEnv()): Promise<CentralSkabelonSummary[]> {
  if (!userId) return [];
  const t = qualified(env);
  const { cte, where } = audienceSql(t, false);
  const { rows } = await env.query(
    `${cte}
     SELECT ${SUMMARY_COLUMNS}
       FROM ${t('central_templates')} ct
      WHERE ${where}
      ORDER BY lower(ct.name), ct.id`,
    [userId, MAX_ORG_DEPTH, claimsFreshnessSeconds(env.claimsMaxSeconds)],
  );
  return rows.map(summaryOf);
}

/** The template the server generates with, or null (not a uuid, unknown, archived, not a recipient: answer all alike). */
export async function resolveCentralTemplate(userId: string, id: string, env: ResolveEnv = defaultResolveEnv()): Promise<ResolvedCentralTemplate | null> {
  if (!userId || typeof id !== 'string' || !UUID_RE.test(id)) return null;
  const t = qualified(env);
  const { cte, where } = audienceSql(t, true);
  const { rows } = await env.query(
    `${cte}
     SELECT ${SUMMARY_COLUMNS}, ct.prompt
       FROM ${t('central_templates')} ct
      WHERE ct.id = $4::uuid AND ${where}`,
    [userId, MAX_ORG_DEPTH, claimsFreshnessSeconds(env.claimsMaxSeconds), id.toLowerCase()],
  );
  const r = rows[0];
  return r ? { id: String(r.id), version: Number(r.current_version), prompt: String(r.prompt ?? ''), ...flagsOf(r) } : null;
}
