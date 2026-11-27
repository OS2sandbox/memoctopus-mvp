import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/db', () => ({ pool: { connect: async () => fake.client } }));
vi.mock('@/lib/audit/safe-log', () => ({ safeLogError: vi.fn() }));

import { safeLogError } from '@/lib/audit/safe-log';
import { defaultSyncEnv, parseCounts, tbl } from './sync-run';

function makeClient() {
  const client = Object.assign(new EventEmitter(), { query: vi.fn(async () => ({ rows: [], rowCount: 0 })), release: vi.fn() });
  fake.client = client;
  return client;
}

describe('defaultSyncEnv().connect()', () => {
  it('survives an error on the checked-out connection (logged, not thrown) and destroys it on release', async () => {
    const client = makeClient();
    const conn = await defaultSyncEnv().connect();
    expect(() => client.emit('error', new Error('secret detail'))).not.toThrow();
    expect(safeLogError).toHaveBeenCalledTimes(1);
    conn.release();
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('removes its listener on release so pooled clients do not accumulate them', async () => {
    const client = makeClient();
    const conn = await defaultSyncEnv().connect();
    expect(client.listenerCount('error')).toBe(1);
    conn.release();
    expect(client.listenerCount('error')).toBe(0);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
});

describe('helpers', () => {
  it('parseCounts keeps only the known numeric counters (0 for older rows), never other JSON', () => {
    for (const bad of [null, [1, 2], 'x']) expect(parseCounts(bad)).toBeNull();
    const counts = parseCounts({ usersUpserted: 4, assignmentsRemoved: 'x', extra: { cpr: '0000000000' }, usersDisabled: Infinity });
    expect(counts).toMatchObject({ usersUpserted: 4, assignmentsRemoved: 0, usersDisabled: 0, membershipsSkippedInvalid: 0 });
    expect(JSON.stringify(counts)).not.toContain('cpr');
  });

  it('tbl qualifies with the schema and rejects anything that is not a plain identifier', () => {
    const env = (schema: string) => ({ schema, connect: vi.fn() });
    expect(tbl(env('t_abc_123'), 'sync_runs')).toBe('"t_abc_123".sync_runs');
    for (const bad of ['', 'a"b', 'a;drop', 'a b', '1abc', 'a.b']) expect(() => tbl(env(bad), 'org_units')).toThrow();
  });
});
