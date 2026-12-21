// Read side of public.audit_events (viewer and CSV export). All SQL is parameterised; only the
// trusted table name is interpolated. There is no per-unit view: a reader sees every row.
import { pool } from '@/lib/db';
import { EVENT_TYPES } from './events';
import type { EventOutcome, EventSource } from './events/types';
import { UUID_RE } from '@/lib/ids';
import { TABLE_RE } from './record';

const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
const EXPORT_BATCH = 500;

const ID_RE = /^\d{1,18}$/;

export interface AuditQueryEnv {
  query: (text: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  /** Schema-qualified, trusted constant. */
  table: string;
}

function defaultEnv(): AuditQueryEnv {
  return { query: (text, params) => pool.query(text, params), table: 'public.audit_events' };
}

function checkedTable(env: AuditQueryEnv): string {
  if (!TABLE_RE.test(env.table)) throw new RangeError('invalid table');
  return env.table;
}

export interface AuditFilters {
  eventTypes?: string[];
  actorUserId?: string;
  /** A case-insensitive substring of the actor's name snapshot, or an exact actor_user_id. */
  q?: string;
  /** Matches the primary or the secondary entity. */
  entityId?: string;
  outcome?: EventOutcome;
  source?: EventSource;
  /** Inclusive bounds on occurred_at. */
  from?: Date;
  to?: Date;
}

/** One row as stored, camelCased. `id` is a string: bigint does not fit a JS number in general. */
export interface AuditEventRow {
  id: string;
  occurredAt: Date;
  source: EventSource;
  eventType: string;
  outcome: EventOutcome;
  actorUserId: string | null;
  actorName: string | null;
  actorOrgUnitUuid: string | null;
  entityType: string | null;
  entityId: string | null;
  secondaryEntityType: string | null;
  secondaryEntityId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string | null;
  details: Record<string, unknown>;
  clientOccurredAt: Date | null;
}

// Never SELECT *: a column added later must not flow to the viewer silently.
const COLUMNS = `id, occurred_at, source, event_type, outcome, actor_user_id, actor_name, actor_org_unit_uuid,
  entity_type, entity_id, secondary_entity_type, secondary_entity_id, ip_address, user_agent, request_id,
  details, client_occurred_at`;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const date = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));

function mapRow(r: Record<string, unknown>): AuditEventRow {
  return {
    id: String(r.id),
    occurredAt: date(r.occurred_at) as Date,
    source: r.source as EventSource,
    eventType: String(r.event_type),
    outcome: r.outcome as EventOutcome,
    actorUserId: str(r.actor_user_id),
    actorName: str(r.actor_name),
    actorOrgUnitUuid: str(r.actor_org_unit_uuid),
    entityType: str(r.entity_type),
    entityId: str(r.entity_id),
    secondaryEntityType: str(r.secondary_entity_type),
    secondaryEntityId: str(r.secondary_entity_id),
    ipAddress: str(r.ip_address),
    userAgent: str(r.user_agent),
    requestId: str(r.request_id),
    details: (r.details ?? {}) as Record<string, unknown>,
    clientOccurredAt: date(r.client_occurred_at),
  };
}

interface ListOptions {
  filters?: AuditFilters;
  /** The `nextCursor` of the previous page: rows with a lower id are returned. */
  cursor?: string;
  limit?: number;
}

interface AuditPage {
  rows: AuditEventRow[];
  /** Pass as `cursor` for the next page; null when this was the last one. */
  nextCursor: string | null;
}

function clampLimit(limit: number | undefined, max: number): number {
  if (limit === undefined) return Math.min(DEFAULT_PAGE_SIZE, max);
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
  return Math.min(limit, max);
}

/** LIKE pattern for a literal substring: backslash, % and _ are escaped so they match themselves. */
export function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, '\\$&')}%`;
}

/** The WHERE conditions (and their parameters) shared by the viewer and the export. */
function buildWhere(filters: AuditFilters, cursor: string | undefined, params: unknown[]): string[] {
  const where: string[] = [];
  const add = (sql: (p: string) => string, value: unknown) => {
    params.push(value);
    where.push(sql(`$${params.length}`));
  };

  if (cursor !== undefined) {
    if (!ID_RE.test(cursor)) throw new RangeError('invalid cursor');
    add((p) => `id < ${p}::bigint`, cursor);
  }
  if (filters.eventTypes && filters.eventTypes.length > 0) add((p) => `event_type = ANY(${p}::text[])`, filters.eventTypes);
  if (filters.actorUserId !== undefined) add((p) => `actor_user_id = ${p}`, filters.actorUserId);
  if (filters.entityId !== undefined) {
    if (!UUID_RE.test(filters.entityId)) throw new RangeError('invalid entity id');
    add((p) => `(entity_id = ${p} OR secondary_entity_id = ${p})`, filters.entityId.toLowerCase());
  }
  if (filters.outcome !== undefined) add((p) => `outcome = ${p}`, filters.outcome);
  if (filters.source !== undefined) add((p) => `source = ${p}`, filters.source);
  if (filters.from) add((p) => `occurred_at >= ${p}`, filters.from);
  if (filters.to) add((p) => `occurred_at <= ${p}`, filters.to);
  if (filters.q !== undefined) {
    params.push(likeContains(filters.q), filters.q);
    where.push(`(actor_name ILIKE $${params.length - 1} OR actor_user_id = $${params.length})`);
  }
  // Unknown types (another release wrote them) are shown, never hidden; only the removed access.* ones are.
  add((p) => `(event_type = ANY(${p}::text[]) OR event_type NOT LIKE 'access.%')`, EVENT_TYPES);
  return where;
}

async function selectPage(
  opts: ListOptions,
  limit: number,
  env: AuditQueryEnv,
): Promise<AuditPage> {
  const table = checkedTable(env);
  const params: unknown[] = [];
  const where = buildWhere(opts.filters ?? {}, opts.cursor, params);
  params.push(limit + 1);
  const { rows } = await env.query(
    `SELECT ${COLUMNS} FROM ${table}
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, limit).map(mapRow);
  const hasMore = rows.length > limit;
  return { rows: page, nextCursor: hasMore && page.length > 0 ? page[page.length - 1].id : null };
}

/** Newest first, keyset-paginated on id (stable while new rows arrive). `limit` is capped at 100. */
export async function listAuditEvents(opts: ListOptions, env: AuditQueryEnv = defaultEnv()): Promise<AuditPage> {
  return selectPage(opts, clampLimit(opts.limit, MAX_PAGE_SIZE), env);
}

/** Newest first, up to `maxRows`, in batches (the CSV export); `truncated` when more rows matched. */
export async function collectAuditEvents(
  opts: Omit<ListOptions, 'limit' | 'cursor'> & { maxRows: number },
  env: AuditQueryEnv = defaultEnv(),
): Promise<{ rows: AuditEventRow[]; truncated: boolean }> {
  const rows: AuditEventRow[] = [];
  let cursor: string | undefined;
  for (;;) {
    const room = opts.maxRows - rows.length;
    if (room <= 0) {
      // Cap reached exactly: is there anything left?
      const more = await selectPage({ ...opts, cursor }, 1, env);
      return { rows, truncated: more.rows.length > 0 };
    }
    const page = await selectPage({ ...opts, cursor }, Math.min(EXPORT_BATCH, room), env);
    rows.push(...page.rows);
    if (!page.nextCursor) return { rows, truncated: false };
    cursor = page.nextCursor;
  }
}
