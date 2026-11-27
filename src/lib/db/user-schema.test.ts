import { describe, it, expect, beforeEach, vi } from 'vitest';

const { mockConnect } = vi.hoisted(() => ({ mockConnect: vi.fn() }));

vi.mock('./index', () => ({ pool: { connect: mockConnect } }));

import { queryUserSchema, queryUserSchemaOne, withUserSchemaTx } from './user-schema';

const USER = '1234-abcd';
const SCHEMA = 'u_1234_abcd';

// Fake pooled client; `events` records every statement and the release, in order.
function makeClient(handler: (sql: string) => unknown = () => ({ rows: [] })) {
  const events: string[] = [];
  const client = {
    query: vi.fn(async (sql: string) => {
      events.push(`query:${sql.trim().split('\n')[0]}`);
      return handler(sql);
    }),
    release: vi.fn((arg?: unknown) => void events.push(`release:${String(arg)}`)),
  };
  mockConnect.mockResolvedValue(client);
  return { client, events };
}

const initialized = () => (globalThis as unknown as { initializedSchemas: Set<string> }).initializedSchemas;
const ddlOf = (c: ReturnType<typeof makeClient>) => c.client.query.mock.calls.map(([sql]) => String(sql));

beforeEach(() => {
  mockConnect.mockReset();
  initialized().clear();
});

describe('queryUserSchema', () => {
  beforeEach(() => void initialized().add(USER));

  it('sets the quoted search_path, runs the query and resets the search_path before release', async () => {
    const { client, events } = makeClient((sql) => (sql === 'SELECT 1' ? { rows: [{ id: 'm1' }] } : { rows: [] }));

    expect(await queryUserSchema(USER, 'SELECT 1', ['m1'])).toEqual([{ id: 'm1' }]);
    expect(client.query).toHaveBeenCalledWith('SELECT 1', ['m1']);
    expect(events).toEqual([`query:SET search_path TO "${SCHEMA}", public`, 'query:SELECT 1', 'query:RESET search_path', 'release:false']);
  });

  it('resets and releases even when the query throws, and the original error propagates', async () => {
    const boom = new Error('query failed');
    const { events } = makeClient((sql) => {
      if (sql === 'SELECT broken') throw boom;
      return { rows: [] };
    });
    await expect(queryUserSchema(USER, 'SELECT broken')).rejects.toBe(boom);
    expect(events.slice(-2)).toEqual(['query:RESET search_path', 'release:false']);
  });

  it.each([
    ['result', 'SELECT 1'],
    ['original query error', 'SELECT broken'],
  ])('destroys the connection when RESET fails, without masking the %s', async (_n, sql) => {
    const queryErr = new Error('query failed');
    const { client } = makeClient((s) => {
      if (s === 'SELECT broken') throw queryErr;
      if (s === 'RESET search_path') throw new Error('reset failed');
      return { rows: [{ ok: true }] };
    });
    const run = queryUserSchema(USER, sql);
    if (sql === 'SELECT broken') await expect(run).rejects.toBe(queryErr);
    else await expect(run).resolves.toEqual([{ ok: true }]);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('queryUserSchemaOne returns the first row, or null when there are none', async () => {
    makeClient((sql) => (sql === 'SELECT some' ? { rows: [{ a: 1 }, { a: 2 }] } : { rows: [] }));
    await expect(queryUserSchemaOne(USER, 'SELECT some')).resolves.toEqual({ a: 1 });
    await expect(queryUserSchemaOne(USER, 'SELECT none')).resolves.toBeNull();
  });
});

describe('ensureUserSchema (through queryUserSchema)', () => {
  it('runs once per user per process and never sets search_path on its own client', async () => {
    const first = makeClient();
    await queryUserSchema(USER, 'SELECT 1');
    await queryUserSchema(USER, 'SELECT 2');
    const ddl = ddlOf(first);
    expect(ddl.filter((q) => q.includes('CREATE SCHEMA IF NOT EXISTS'))).toHaveLength(1);
    expect(mockConnect).toHaveBeenCalledTimes(3); // the DDL, then one per query
    // The DDL is schema-qualified: only the two queries' SET/RESET touch search_path.
    expect(ddl.filter((q) => /search_path/i.test(q))).toHaveLength(4);

    await queryUserSchema('other-user', 'SELECT 3');
    expect(ddlOf(first).filter((q) => q.includes('CREATE SCHEMA IF NOT EXISTS'))).toHaveLength(2);
  });

  it('relaxes a NOT NULL snapshot column left by an older version, and does nothing otherwise', async () => {
    const legacy = makeClient((sql) => (sql.includes('information_schema.columns') ? { rows: [{ '?column?': 1 }] } : { rows: [] }));
    await queryUserSchema(USER, 'SELECT 1');
    expect(ddlOf(legacy)).toContain(`ALTER TABLE "${SCHEMA}".skabelon_versions ALTER COLUMN snapshot DROP NOT NULL`);

    initialized().clear();
    const fresh = makeClient();
    await queryUserSchema(USER, 'SELECT 1');
    expect(ddlOf(fresh).some((q) => q.includes('DROP NOT NULL'))).toBe(false);
  });

  it('does not tie onboarding_progress.meeting_id to a server-side meetings table, and drops an old foreign key', async () => {
    // Meetings live in the browser's IndexedDB; a foreign key would reject every per-meeting hint.
    const c = makeClient();
    await queryUserSchema(USER, 'SELECT 1');
    const ddl = ddlOf(c);
    expect(ddl.find((q) => /CREATE TABLE IF NOT EXISTS\s+"[^"]+"\.onboarding_progress\s*\(/.test(q))).not.toMatch(/REFERENCES/i);
    expect(ddl.some((q) => /DROP CONSTRAINT IF EXISTS\s+onboarding_progress_meeting_id_fkey/i.test(q))).toBe(true);
  });
});

describe('withUserSchemaTx', () => {
  beforeEach(() => void initialized().add(USER));

  it('scopes the search_path to the transaction (BEGIN, then SET LOCAL) and needs no RESET', async () => {
    const { events } = makeClient();
    await withUserSchemaTx(USER, async (q) => void (await q('SELECT 1')));
    expect(events).toEqual([
      'query:BEGIN',
      `query:SET LOCAL search_path TO "${SCHEMA}", public`,
      'query:SELECT 1',
      'query:COMMIT',
      'release:false',
    ]);
  });

  it('rolls back, releases and rethrows when the callback fails; a failed ROLLBACK destroys the connection', async () => {
    const boom = new Error('boom');
    const { events } = makeClient();
    await expect(withUserSchemaTx(USER, async () => Promise.reject(boom))).rejects.toBe(boom);
    expect(events.slice(-2)).toEqual(['query:ROLLBACK', 'release:false']);

    const failing = makeClient((sql) => {
      if (sql === 'ROLLBACK') throw new Error('rollback failed');
      return { rows: [] };
    });
    await expect(withUserSchemaTx(USER, async () => Promise.reject(boom))).rejects.toBe(boom);
    expect(failing.events.at(-1)).toBe('release:true');
  });
});
