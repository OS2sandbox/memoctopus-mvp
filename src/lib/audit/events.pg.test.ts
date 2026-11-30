// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// Proves what mocks cannot: the immutability triggers, the check constraints,
// the idempotency index and the prune bypass.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { createRunner, type SqlQueryable } from '@/lib/authz/pg-runner';
import { hasPg, withFreshSchema } from '@/test/pg';

// recordEvent's actor snapshot reads through the app's Drizzle pool, which does not
// exist in this lane: an empty result is "unknown actor", which the code tolerates.
vi.mock('@/lib/db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'leftJoin', 'where', 'limit']) chain[m] = () => chain;
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve);
  return { db: { select: () => chain }, pool: { query: vi.fn(), connect: vi.fn() } };
});

import { recordEvent } from './record';
import { pruneAuditEvents } from './prune';

const RAISE_EXCEPTION = '55000';
const MEETING = '99999999-2222-4333-8444-555555555555';
const CID = '11111111-2222-4333-8444-555555555555';

/** SQLSTATE of the error a statement raises, or undefined if it succeeds. */
async function sqlState(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

const insert = (c: Client, over: Partial<Record<string, unknown>> = {}) => {
  const row = { source: 'server', event_type: 'auth.login', outcome: 'success', actor_user_id: 'u1', ...over };
  const cols = Object.keys(row);
  return c.query(`INSERT INTO audit_events (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
};
const count = async (c: Client) => Number((await c.query('SELECT count(*) AS n FROM audit_events')).rows[0].n);
const asTx = (c: Client): SqlQueryable => ({ query: (t, p) => c.query(t, p as unknown[]) as never });
/** Runs `sql` in a transaction that set the prune flag to `value`, then rolls back. */
async function withPruneFlag(c: Client, value: string, sql: string) {
  await c.query('BEGIN');
  await c.query(`SELECT set_config('audit.allow_prune', $1, true)`, [value]);
  const state = await sqlState(c.query(sql));
  await c.query('ROLLBACK');
  return state;
}

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(!hasPg)('audit_events (real Postgres)', () => {
  it('has no foreign keys (a row survives its actor) and applies the defaults', () =>
    withFreshSchema(async (c) => {
      const fks = await c.query(`SELECT 1 FROM pg_constraint WHERE conrelid = 'audit_events'::regclass AND contype = 'f'`);
      expect(fks.rowCount).toBe(0);
      await c.query(`INSERT INTO audit_events (source, event_type, outcome) VALUES ('system', 'audit.prune', 'success')`);
      const r = (await c.query(`SELECT occurred_at, details, actor_user_id FROM audit_events`)).rows[0];
      expect(r).toMatchObject({ details: {}, actor_user_id: null });
      expect(Math.abs(Date.now() - new Date(r.occurred_at).getTime())).toBeLessThan(60_000);
    }));

  it('rejects an unknown source and an unknown outcome', () =>
    withFreshSchema(async (c) => {
      expect(await sqlState(insert(c, { source: 'browser' }))).toBe('23514');
      expect(await sqlState(insert(c, { outcome: 'maybe' }))).toBe('23514');
      for (const source of ['server', 'client', 'system']) await insert(c, { source });
      for (const outcome of ['success', 'denied', 'error']) await insert(c, { outcome });
      expect(await count(c)).toBe(6);
    }));

  it('is append-only: UPDATE, DELETE and TRUNCATE are refused; only a prune transaction may DELETE, never UPDATE or TRUNCATE', () =>
    withFreshSchema(async (c) => {
      await insert(c);
      await insert(c);
      expect(await sqlState(c.query(`UPDATE audit_events SET outcome = 'error'`))).toBe(RAISE_EXCEPTION);
      expect(await sqlState(c.query(`DELETE FROM audit_events`))).toBe(RAISE_EXCEPTION);
      expect(await sqlState(c.query(`TRUNCATE audit_events`))).toBe(RAISE_EXCEPTION);
      expect(await withPruneFlag(c, 'on', `UPDATE audit_events SET outcome = 'error'`)).toBe(RAISE_EXCEPTION);
      expect(await withPruneFlag(c, 'on', `TRUNCATE audit_events`)).toBe(RAISE_EXCEPTION);
      expect(await withPruneFlag(c, 'yes', `DELETE FROM audit_events`)).toBe(RAISE_EXCEPTION);
      expect(await count(c)).toBe(2);

      await c.query('BEGIN');
      await c.query(`SELECT set_config('audit.allow_prune', 'on', true)`);
      await c.query(`DELETE FROM audit_events WHERE id = (SELECT min(id) FROM audit_events)`);
      await c.query('COMMIT');
      expect(await count(c)).toBe(1);
      // Transaction-local: the next statement is back to refusing.
      expect(await sqlState(c.query(`DELETE FROM audit_events`))).toBe(RAISE_EXCEPTION);
      expect((await c.query(`SELECT outcome FROM audit_events`)).rows[0].outcome).toBe('success');
    }));

  it('pruneAuditEvents deletes only rows older than the cutoff, in batches, and the flag does not leak', () =>
    withFreshSchema(async (c, schema) => {
      for (let i = 0; i < 5; i++) await insert(c, { occurred_at: new Date(Date.now() - 100 * 86_400_000) });
      for (let i = 0; i < 2; i++) await insert(c, { occurred_at: new Date(Date.now() - 86_400_000) });
      const runner = createRunner(asTx(c), async () => ({ ...asTx(c), release: () => {} }));
      const opts = { olderThanDays: 30, batchSize: 2, runner, table: `"${schema}".audit_events`, emitEvent: false };
      expect(await pruneAuditEvents(opts)).toBe(5);
      expect(await count(c)).toBe(2);
      expect(await pruneAuditEvents(opts)).toBe(0);
      expect(await sqlState(c.query(`DELETE FROM audit_events`))).toBe(RAISE_EXCEPTION);
    }));

  it('client events are idempotent per (actor, client_event_id); rows without one are not', () =>
    withFreshSchema(async (c) => {
      const clientRow = (actor: string, cid: string | null) =>
        insert(c, { source: 'client', event_type: 'meeting.recording_start', actor_user_id: actor, client_event_id: cid });
      await clientRow('u1', CID);
      expect(await sqlState(clientRow('u1', CID))).toBe('23505');
      await clientRow('u2', CID);
      await clientRow('u1', null);
      await clientRow('u1', null);
      expect(await count(c)).toBe(4);
    }));

  it('recordEvent stores a client event once and reports the redelivery as duplicate', () =>
    withFreshSchema(async (c, schema) => {
      const event = {
        type: 'meeting.recording_start',
        source: 'client',
        actorUserId: 'u1',
        entityId: MEETING,
        clientEventId: CID,
        clientOccurredAt: new Date('2026-10-05T09:00:00Z'),
        details: {},
      } as const;
      const opts = { tx: asTx(c), table: `"${schema}".audit_events` };
      expect(await recordEvent(event, opts)).toEqual({ status: 'stored' });
      expect(await recordEvent(event, opts)).toEqual({ status: 'duplicate' });
      const rows = (await c.query(`SELECT source, entity_type, entity_id, client_event_id, client_occurred_at FROM audit_events`)).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ source: 'client', entity_type: 'meeting', entity_id: MEETING, client_event_id: CID });
      expect(new Date(rows[0].client_occurred_at).toISOString()).toBe('2026-10-05T09:00:00.000Z');
    }));

  it('recordEvent writes ip, user agent and request id, and honours AUDIT_STORE_IP=false', () =>
    withFreshSchema(async (c, schema) => {
      const opts = { tx: asTx(c), table: `"${schema}".audit_events`, context: { ip: '203.0.113.9', userAgent: 'UA/1', requestId: 'req-1' } };
      const event = { type: 'export.download', actorUserId: 'u1', entityId: MEETING, details: { format: 'pdf' } } as const;
      await recordEvent(event, opts);
      vi.stubEnv('AUDIT_STORE_IP', 'false');
      await recordEvent(event, opts);
      const rows = (await c.query(`SELECT ip_address, user_agent, request_id, details FROM audit_events ORDER BY id`)).rows;
      expect(rows.map((r) => r.ip_address)).toEqual(['203.0.113.9', null]);
      expect(rows.every((r) => r.user_agent === 'UA/1' && r.request_id === 'req-1')).toBe(true);
      expect(rows[0].details).toEqual({ format: 'pdf' });
    }));
});
