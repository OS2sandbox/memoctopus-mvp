// The filters, paging and the catalogue restriction run against real SQL in query.pg.test.ts;
// this file covers input validation, the page-size rules, truncation and the row mapping.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const poolQuery = vi.fn();
vi.mock('@/lib/db', () => ({ pool: { query: (...a: unknown[]) => poolQuery(...a) } }));

import { MAX_PAGE_SIZE, collectAuditEvents, likeContains, listAuditEvents, type AuditQueryEnv } from './query';

const dbRow = (id: number) => ({ id: String(id), occurred_at: new Date('2026-10-05T09:00:00Z'), event_type: 'export.download', actor_name: 'Anne', details: { format: 'pdf' } });

function fakeEnv(pages: Array<Array<Record<string, unknown>>> = [[]]) {
  const query = vi.fn(async (..._a: [string, unknown[]]) => ({ rows: pages.shift() ?? [] }));
  const env: AuditQueryEnv = { query, table: 'public.audit_events' };
  return { env, query, limit: () => query.mock.calls.at(-1)![1].at(-1) };
}

beforeEach(() => poolQuery.mockReset());

describe('listAuditEvents', () => {
  it('escapes backslash, % and _ in the name search so they match themselves', () => {
    expect(likeContains('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });

  it('binds every filter as a parameter, never as SQL text', async () => {
    const f = fakeEnv();
    const filters = { eventTypes: ["x'; DROP TABLE t;--"], actorUserId: "u1' OR '1'='1", entityId: '11111111-1111-4111-8111-111111111111', outcome: 'denied', source: 'client', from: new Date(0), to: new Date(1), q: 'Mette_%' } as const;
    await listAuditEvents({ cursor: '500', filters: { ...filters, eventTypes: [...filters.eventTypes] } }, f.env);
    const [sql, params] = f.query.mock.calls[0];
    expect(sql).not.toMatch(/DROP|'1'='1|Mette/);
    expect(params.slice(0, 10)).toEqual(['500', filters.eventTypes, filters.actorUserId, filters.entityId, 'denied', 'client', filters.from, filters.to, '%Mette\\_\\%%', 'Mette_%']);
  });

  it('asks for one extra row to know about a next page, caps the page at 100 and defaults to 50', async () => {
    const f = fakeEnv([[dbRow(30), dbRow(29), dbRow(28)], [], []]);
    const page = await listAuditEvents({ limit: 2 }, f.env);
    expect(f.limit()).toBe(3);
    expect(page).toMatchObject({ nextCursor: '29' });
    await listAuditEvents({ limit: 5000 }, f.env);
    expect(f.limit()).toBe(MAX_PAGE_SIZE + 1);
    await listAuditEvents({}, f.env);
    expect(f.limit()).toBe(51);
  });

  it.each([
    ['limit 0', { limit: 0 }],
    ['limit 1.5', { limit: 1.5 }],
    ['limit NaN', { limit: Number.NaN }],
    ['a non-numeric cursor', { cursor: '1; DROP' }],
    ['a negative cursor', { cursor: '-5' }],
    ['an empty cursor', { cursor: '' }],
    ['an over-long cursor', { cursor: '9'.repeat(30) }],
    ['a malformed entity id', { filters: { entityId: 'x' } }],
  ])('rejects %s before any query', async (_label, opts) => {
    const f = fakeEnv();
    await expect(listAuditEvents(opts, f.env)).rejects.toThrow(RangeError);
    expect(f.query).not.toHaveBeenCalled();
  });

  it('refuses a table name that is not a plain identifier', async () => {
    const f = fakeEnv();
    f.env.table = 'public.audit_events; DROP TABLE x';
    await expect(listAuditEvents({}, f.env)).rejects.toThrow('invalid table');
  });

  it('uses the app pool by default, maps rows to camelCase and keeps ids as strings', async () => {
    poolQuery.mockResolvedValue({ rows: [{ ...dbRow(1), id: '9007199254740993' }] });
    const { rows } = await listAuditEvents({});
    expect(String(poolQuery.mock.calls[0][0])).toContain('public.audit_events');
    expect(rows[0]).toMatchObject({ id: '9007199254740993', actorName: 'Anne', eventType: 'export.download', details: { format: 'pdf' }, entityId: null });
  });
});

describe('collectAuditEvents', () => {
  it.each([
    ['more rows than the cap', [[dbRow(5), dbRow(4), dbRow(3)], [dbRow(2)]], 2, ['5', '4'], true],
    ['exactly the cap', [[dbRow(2), dbRow(1)], []], 2, ['2', '1'], false],
    ['fewer rows than the cap', [[dbRow(1)]], 10, ['1'], false],
  ])('%s', async (_label, pages, maxRows, ids, truncated) => {
    const r = await collectAuditEvents({ maxRows }, fakeEnv(pages).env);
    expect(r.rows.map((x) => x.id)).toEqual(ids);
    expect(r.truncated).toBe(truncated);
  });
});
