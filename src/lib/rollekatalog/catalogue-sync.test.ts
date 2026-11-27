// The catalogue refresh against a scripted connection and a faked client: the guards, what is never
// written, and that only short codes come out. Real SQL, RESTRICT and the lock: catalogue-sync.pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeSyncEnv, type FakeReply } from '@/test/fake-sync-env';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));

import { runCatalogueRefresh, emptyCatalogueCounts } from './catalogue-sync';
import { RollekatalogError } from './errors';
import type { RkRoleCatalogue } from './client';

const rows = (r: Array<Record<string, unknown>>): FakeReply => ({ rows: r, rowCount: r.length });
const ACTIVE_BY_KIND = 'SELECT kind, count(*)::int AS cnt';

/** Lock, a base of `base` active entries of which `gone` would leave, three upserted rows (one new). */
function script({ base = 4, gone = 0, over = (_s: string): FakeReply => undefined } = {}) {
  return (sql: string): FakeReply => {
    const o = over(sql);
    if (o !== undefined) return o;
    if (sql.includes('advisory')) return rows([{ ok: true }]);
    if (sql.includes('SELECT count(*)::int AS n')) return rows([{ n: base }]);
    if (sql.startsWith('SELECT e.kind, e.identifier')) return rows(Array.from({ length: gone }, (_, i) => ({ kind: 'role', identifier: `gone${i}` })));
    if (sql.includes('RETURNING (xmax = 0) AS inserted')) return rows([{ inserted: true }, { inserted: false }, { inserted: false }]);
    return undefined;
  };
}
const catalogue = (roles: string[], groups: string[] = [], read?: RkRoleCatalogue['read']): RkRoleCatalogue => ({
  roles: { entries: roles.map((i) => ({ kind: 'role' as const, identifier: i, name: `Navn ${i}` })), skipped: 2 },
  groups: { entries: groups.map((i) => ({ kind: 'group' as const, identifier: i, name: `Gruppe ${i}` })), skipped: 0 },
  ...(read ? { read } : {}),
});
const clientOf = (c: RkRoleCatalogue | Error) => ({ getRoleCatalogue: vi.fn(async () => (c instanceof Error ? Promise.reject(c) : c)) });
async function refresh(c: RkRoleCatalogue | Error, opts: { force?: boolean; base?: number; gone?: number; over?: (s: string) => FakeReply } = {}) {
  const f = makeFakeSyncEnv(script(opts));
  const client = clientOf(c);
  const r = await runCatalogueRefresh({ trigger: 'cron', force: opts.force }, { env: f.env, client });
  const tx = f.log.filter((l) => l.conn === 2).map((l) => l.sql);
  return { r, f, client, tx, wrote: f.sqls().some((s) => /^(INSERT|UPDATE|DELETE)/.test(s)) };
}
const aborted = (errorCode: string) => ({ status: 'aborted', counts: emptyCatalogueCounts(), errorCode });

beforeEach(() => {
  vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'read-key-value');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const warned = () => JSON.stringify(vi.mocked(console.warn).mock.calls);

describe('runCatalogueRefresh', () => {
  it('locks, writes in one transaction on its own connection, never deletes, unlocks, and reports counts', async () => {
    const { r, f, tx } = await refresh(catalogue(['a', 'b'], ['g']));
    expect(r).toEqual({ status: 'success', counts: { fetched: 3, added: 1, updated: 2, deactivated: 0, skipped: 2 }, errorCode: null });
    expect([tx[0], tx.at(-1)]).toEqual(['BEGIN', 'COMMIT']);
    expect(f.sqls().at(-1)).toContain('pg_advisory_unlock');
    const writes = f.log.filter((l) => /^(INSERT|UPDATE|DELETE)/.test(l.sql));
    expect(writes.map((w) => w.sql.split(' ')[0])).toEqual(['INSERT', 'UPDATE']);
    for (const w of writes) expect(w.sql).toContain("source = 'rollekatalog'");
  });

  it('an empty answer, or an empty list of ONE kind while active entries of it exist, aborts before any write even when forced', async () => {
    const activeGroups = (s: string) => (s.startsWith(ACTIVE_BY_KIND) ? rows([{ kind: 'group', cnt: 2 }]) : undefined);
    for (const force of [false, true]) {
      const empty = await refresh(catalogue([], []), { force });
      expect([empty.r, empty.wrote, empty.tx]).toEqual([aborted('empty_response'), false, []]);
      const oneKind = await refresh(catalogue(['a'], []), { force, over: activeGroups });
      expect([oneKind.r, oneKind.wrote, oneKind.tx.at(-1)]).toEqual([aborted('empty_response'), false, 'ROLLBACK']);
    }
    // A kind switched off (path none) is not read, so neither judged nor deactivated.
    const off = await refresh(catalogue(['a'], [], { roles: true, groups: false }), { over: activeGroups });
    expect(off.r.status).toBe('success');
    expect(off.f.log.find((l) => l.sql.startsWith('UPDATE'))!.params?.[2]).toEqual(['role']);
  });

  it('leaves a key that exists as a config row out of the upsert (config wins), and values travel as parameters', async () => {
    const { r, f } = await refresh(catalogue(['a', 'b'], ['g']), { over: (s) => (s.includes("WHERE source = 'config'") ? rows([{ kind: 'role', identifier: 'a' }]) : undefined) });
    const insert = f.log.find((l) => l.sql.startsWith('INSERT'))!;
    expect(insert.params).toEqual([['role', 'group'], ['b', 'g'], ['Navn b', 'Gruppe g']]);
    expect(insert.sql).not.toContain('Navn');
    expect(r.counts.fetched).toBe(3);
  });

  it.each([
    [20, 8, false, 'aborted'],
    [20, 8, true, 'success'],
    [20, 5, false, 'success'],
    [5, 3, false, 'success'], // within the absolute allowance of 3
    [5, 4, false, 'aborted'],
  ])('removal threshold: %i active, %i leaving, force=%s: %s', async (base, gone, force, status) => {
    const { r, wrote, tx } = await refresh(catalogue(['a']), { base, gone, force });
    expect(r.status).toBe(status);
    if (status === 'aborted') expect([r.errorCode, wrote, tx.at(-1)]).toEqual(['removal_threshold', false, 'ROLLBACK']);
    else expect(r.counts.deactivated).toBe(gone);
  });

  it('honours ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT', async () => {
    vi.stubEnv('ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT', '50');
    expect((await refresh(catalogue(['a']), { base: 20, gone: 8 })).r.status).toBe('success');
  });

  it.each([
    ['ROLLEKATALOG_READ_API_KEY', '', 'not_configured'],
    ['ROLLEKATALOG_URL', 'http://rk.example.dk', 'insecure_url'],
  ])('%s=%j: error %s, and nothing is connected or fetched', async (name, value, code) => {
    vi.stubEnv(name, value);
    const { r, f, client } = await refresh(catalogue(['a']));
    expect(r).toEqual({ status: 'error', counts: emptyCatalogueCounts(), errorCode: code });
    expect(f.log).toHaveLength(0);
    expect(client.getRoleCatalogue).not.toHaveBeenCalled();
  });

  it('an overlapping run answers already_running without fetching or writing', async () => {
    const { r, f, client } = await refresh(catalogue(['a']), { over: (s) => (s.includes('pg_try_advisory_lock') ? rows([{ ok: false }]) : undefined) });
    expect(r).toMatchObject({ status: 'already_running', errorCode: 'already_running' });
    expect(client.getRoleCatalogue).not.toHaveBeenCalled();
    expect(f.released).toEqual([{ conn: 1, destroy: false }]);
  });

  it('a fetch failure is its short code; an unexpected throw is unexpected; neither leaks a message; the lock is released', async () => {
    const fetchFail = await refresh(new RollekatalogError('timeout'));
    expect([fetchFail.r, fetchFail.tx]).toEqual([{ status: 'error', counts: emptyCatalogueCounts(), errorCode: 'timeout' }, []]);
    expect(fetchFail.f.sqls().at(-1)).toContain('pg_advisory_unlock');
    const odd = await refresh(new Error('boom read-key-value https://rk.example.dk'));
    expect(odd.r.errorCode).toBe('unexpected');
    expect(JSON.stringify(odd.r) + warned()).not.toMatch(/boom|read-key-value|rk\.example/);
  });

  it('a database failure rolls back and reports db_error, logging a label only', async () => {
    const { r, tx } = await refresh(catalogue(['a']), { over: (s) => (s.includes('RETURNING (xmax = 0)') ? new Error('relation "x" does not exist') : undefined) });
    expect([r, tx.at(-1)]).toEqual([{ status: 'error', counts: emptyCatalogueCounts(), errorCode: 'db_error' }, 'ROLLBACK']);
    expect(warned()).not.toContain('relation');
  });
});
