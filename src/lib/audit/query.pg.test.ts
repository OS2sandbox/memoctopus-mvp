// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// Proves what mocks cannot: keyset paging against real ids, the filters and pruning.
import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { createRunner, type SqlQueryable } from '@/lib/authz/pg-runner';
import { hasPg, withFreshSchema } from '@/test/pg';

// query.ts and prune.ts import the app pool, which does not exist in this lane.
vi.mock('@/lib/db', () => ({ pool: { query: vi.fn(), connect: vi.fn() }, db: {} }));

import { pruneAuditEvents } from './prune';
import { collectAuditEvents, listAuditEvents, type AuditFilters, type AuditQueryEnv } from './query';

const DAY = 24 * 3_600_000;
const agoMs = (ms: number) => new Date(Date.now() - ms);
const ENTITY = '11111111-1111-4111-8111-111111111111';
const OTHER_ENTITY = '22222222-2222-4222-8222-222222222222';

const queryEnv = (c: Client, schema: string): AuditQueryEnv => ({
  query: (text, params) => c.query(text, params),
  table: `"${schema}".audit_events`,
});

let seq = 0;
async function add(c: Client, over: Record<string, unknown> = {}): Promise<number> {
  const row = { source: 'server', event_type: 'auth.login', outcome: 'success', actor_user_id: `u${++seq}`, occurred_at: agoMs(2 * DAY), ...over };
  const cols = Object.keys(row);
  const r = await c.query(
    `INSERT INTO audit_events (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(row),
  );
  return Number(r.rows[0].id);
}

const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => Number(r.id)).sort((a, b) => a - b);

describe.skipIf(!hasPg)('audit query (real Postgres)', () => {
  it('pages newest first without duplicates or gaps, stable while new rows arrive; a full last page has no cursor', () =>
    withFreshSchema(async (c, schema) => {
      const env = queryEnv(c, schema);
      const ids: number[] = [];
      for (let i = 0; i < 20; i++) ids.push(await add(c));

      const seen: string[] = [];
      let page = await listAuditEvents({ limit: 10 }, env);
      seen.push(...page.rows.map((r) => r.id));
      expect(page.nextCursor).toBe(seen[9]);
      // New events arrive between page 1 and page 2: they have higher ids and must not shift page 2.
      for (let i = 0; i < 3; i++) await add(c);
      page = await listAuditEvents({ limit: 10, cursor: page.nextCursor! }, env);
      seen.push(...page.rows.map((r) => r.id));
      expect(page.nextCursor).toBeNull();
      expect(seen.map(Number)).toEqual([...ids].reverse());
    }));

  it('combines event type, outcome, source, actor, entity (primary or secondary) and date range; hostile values are data', () =>
    withFreshSchema(async (c, schema) => {
      const env = queryEnv(c, schema);
      const login = await add(c, { event_type: 'auth.login', actor_user_id: 'alice' });
      const denied = await add(c, { event_type: 'authz.denied', outcome: 'denied', actor_user_id: 'alice' });
      const client = await add(c, { event_type: 'meeting.delete', source: 'client', actor_user_id: 'bob', entity_type: 'meeting', entity_id: ENTITY });
      const second = await add(c, {
        event_type: 'minutes.generate',
        actor_user_id: 'bob',
        entity_type: 'meeting',
        entity_id: OTHER_ENTITY,
        secondary_entity_type: 'template',
        secondary_entity_id: ENTITY,
      });
      const old = await add(c, { event_type: 'auth.login', actor_user_id: 'alice', occurred_at: agoMs(30 * DAY) });
      const ids = async (filters: AuditFilters) => idsOf((await listAuditEvents({ filters }, env)).rows);

      expect(await ids({ eventTypes: ['auth.login', 'meeting.delete'] })).toEqual([login, client, old]);
      expect(await ids({ outcome: 'denied' })).toEqual([denied]);
      expect(await ids({ source: 'client' })).toEqual([client]);
      expect(await ids({ actorUserId: 'bob' })).toEqual([client, second]);
      expect(await ids({ entityId: ENTITY })).toEqual([client, second]);
      expect(await ids({ entityId: OTHER_ENTITY.toUpperCase() })).toEqual([second]);
      expect(await ids({ to: agoMs(10 * DAY) })).toEqual([old]);
      expect(await ids({ eventTypes: ['auth.login'], actorUserId: 'alice', from: agoMs(5 * DAY) })).toEqual([login]);
      expect(await ids({ actorUserId: "x' OR '1'='1", eventTypes: ["a'; DELETE FROM audit_events;--"] })).toEqual([]);
      expect((await c.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n).toBe(5);
    }));

  it('q matches the name snapshot case-insensitively or an exact user id; % _ and backslash are literal', () =>
    withFreshSchema(async (c, schema) => {
      const env = queryEnv(c, schema);
      const mette = await add(c, { actor_user_id: 'u-mette', actor_name: 'Mette Eksempelsen' });
      const metteB = await add(c, { actor_user_id: 'u-mette2', actor_name: 'Hr. METTE Hansen' });
      const percent = await add(c, { actor_name: '100% Bruger' });
      const under = await add(c, { actor_name: 'A_B' });
      await add(c, { actor_name: 'AxB' });
      const slash = await add(c, { actor_name: 'Back\\slash' });
      const noName = await add(c, { actor_user_id: 'u-noname', actor_name: null });
      const deniedMette = await add(c, { actor_name: 'Mette A', event_type: 'authz.denied', outcome: 'denied' });
      const ids = async (q: string) => idsOf((await listAuditEvents({ filters: { q } }, env)).rows);

      expect(await ids('mette')).toEqual([mette, metteB, deniedMette]);
      expect(await ids('u-noname')).toEqual([noName]); // exact id
      expect(await ids('u-nonam')).toEqual([]); // ids are not matched as substrings
      expect(await ids('%')).toEqual([percent]);
      expect(await ids('_')).toEqual([under]);
      expect(await ids('\\')).toEqual([slash]);
      expect(idsOf((await listAuditEvents({ filters: { q: 'mette', outcome: 'denied' } }, env)).rows)).toEqual([deniedMette]);
      expect((await collectAuditEvents({ filters: { q: 'mette' }, maxRows: 100 }, env)).rows).toHaveLength(3);
    }));

  it('the viewer and the export show unknown types but not the removed access.* ones; stored fields come back intact', () =>
    withFreshSchema(async (c, schema) => {
      const env = queryEnv(c, schema);
      const known = await add(c, { event_type: 'auth.login', ip_address: '10.0.0.9', user_agent: 'UA', details: JSON.stringify({ method: 'oidc' }) });
      await add(c, { event_type: 'access.role_grant' });
      const unknown = await add(c, { event_type: 'directory.sync' });
      expect(idsOf((await listAuditEvents({}, env)).rows)).toEqual([known, unknown]);
      const exported = await collectAuditEvents({ maxRows: 10 }, env);
      expect(idsOf(exported.rows)).toEqual([known, unknown]);
      expect(exported.rows[1]).toMatchObject({ ipAddress: '10.0.0.9', userAgent: 'UA', details: { method: 'oidc' } });
      expect(exported.rows[0].ipAddress).toBeNull();
    }));

  it('keeps working after a prune: the rest is listed, a cursor into the pruned range is empty, ids are never reused', () =>
    withFreshSchema(async (c, schema) => {
      const env = queryEnv(c, schema);
      const old: number[] = [];
      for (let i = 0; i < 4; i++) old.push(await add(c, { occurred_at: agoMs(100 * DAY) }));
      const keep: number[] = [];
      for (let i = 0; i < 3; i++) keep.push(await add(c));
      const q: SqlQueryable = { query: (t, p) => c.query(t, p as unknown[]) as never };
      const runner = createRunner(q, async () => ({ ...q, release: () => {} }));
      expect(await pruneAuditEvents({ olderThanDays: 30, runner, table: `"${schema}".audit_events`, emitEvent: false })).toBe(4);

      const viewer = await listAuditEvents({ limit: 10 }, env);
      expect(viewer.rows.map((r) => Number(r.id))).toEqual([...keep].reverse());
      expect(viewer.nextCursor).toBeNull();
      expect((await listAuditEvents({ cursor: String(old[2]) }, env)).rows).toEqual([]);
      expect(await add(c)).toBeGreaterThan(keep[2]);
    }));
});
