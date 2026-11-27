import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const rowsRef: { rows: unknown[] } = { rows: [] };
const whereSpy = vi.fn();

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        leftJoin: () => ({
          where: (cond: unknown) => {
            whereSpy(cond);
            return Promise.resolve(rowsRef.rows);
          },
        }),
      }),
    }),
  },
}));

import { dropStaleAssignments, resolvePrincipal, type AssignmentSourceRow } from './principal';

const DU = 'dddd0000-0000-4000-8000-000000000001';
const row = (over: Record<string, unknown> = {}) => ({
  directoryUserUuid: DU, disabled: false, roleKey: 'admin', startDate: null, stopDate: null, source: 'local', syncedAt: new Date(), ...over,
});
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

beforeEach(() => {
  rowsRef.rows = [];
  whereSpy.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('dropStaleAssignments (pure)', () => {
  const NOW = new Date('2026-01-10T12:00:00.000Z');
  const at = (ms: number) => new Date(NOW.getTime() - ms);
  const kept = (mode: 'local' | 'rollekatalog' | 'claims', source: string, syncedAt: Date | null | undefined) =>
    dropStaleAssignments([{ roleKey: 'admin', source, syncedAt } as AssignmentSourceRow], {
      now: NOW, mode, maxAgeSeconds: 100, claimsMaxAgeSeconds: mode === 'claims' ? 50 : undefined,
    }).length === 1;

  it.each([
    ['rollekatalog', 'fresh', at(10_000), true],
    ['rollekatalog', 'exactly at the limit', at(100_000), true],
    ['rollekatalog', 'one ms past the limit', at(100_001), false],
    ['rollekatalog', 'in the future (clock skew)', at(-5_000), true],
    ['rollekatalog', 'NULL synced_at', null, false],
    ['rollekatalog', 'missing synced_at', undefined, false],
    ['rollekatalog', 'unreadable date', new Date('nope'), false],
    ['claims', 'within ROLE_CLAIMS_MAX_SECONDS', at(50_000), true],
    ['claims', 'past ROLE_CLAIMS_MAX_SECONDS (not the Rollekatalog limit)', at(50_001), false],
  ] as const)('%s row, %s -> kept=%s', (mode, _l, syncedAt, expected) => {
    expect(kept(mode, mode, syncedAt)).toBe(expected);
  });

  it('local rows count in local mode whatever their synced_at', () => {
    expect(kept('local', 'local', null)).toBe(true);
  });

  it.each([
    ['local', ['rollekatalog', 'claims', 'other']],
    ['rollekatalog', ['local', 'claims', 'other']],
    ['claims', ['local', 'rollekatalog', 'other']],
  ] as const)('%s mode ignores rows of any other source, however fresh', (mode, sources) => {
    for (const source of sources) expect(kept(mode, source, NOW)).toBe(false);
  });
});

describe('resolvePrincipal', () => {
  it('gives a user with no directory row the bruger baseline, or nothing under REQUIRE_ROLE_TO_LOGIN', async () => {
    expect(await resolvePrincipal('u1')).toEqual({
      userId: 'u1', directoryUserUuid: null, roles: ['bruger'], capabilities: ['template.use'], disabled: false, source: 'baseline',
    });
    vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', 'true');
    expect(await resolvePrincipal('u1')).toMatchObject({ roles: [], capabilities: [] });
  });

  it('resolves a local grant and keeps the directory uuid of a linked user without grants', async () => {
    rowsRef.rows = [row()];
    expect(await resolvePrincipal('u1')).toMatchObject({ roles: ['bruger', 'admin'], source: 'local', directoryUserUuid: DU });
    rowsRef.rows = [row({ roleKey: null, source: null })];
    expect(await resolvePrincipal('u1')).toMatchObject({ roles: ['bruger'], source: 'baseline', directoryUserUuid: DU });
  });

  it('fails closed: disabled user, unknown role key, expired and not-yet-started grants give nothing', async () => {
    rowsRef.rows = [row({ disabled: true })];
    expect(await resolvePrincipal('u1')).toMatchObject({ disabled: true, roles: [], capabilities: [] });
    rowsRef.rows = [
      row({ roleKey: 'tt-administrator' }),
      row({ stopDate: new Date(Date.now() - 1000) }),
      row({ startDate: new Date(Date.now() + 60_000) }),
    ];
    expect((await resolvePrincipal('u1')).roles).toEqual(['bruger']);
  });

  it('queries live on every call (no cache)', async () => {
    await resolvePrincipal('u1');
    await resolvePrincipal('u1');
    expect(whereSpy).toHaveBeenCalledTimes(2);
  });

  it.each(['rolekatalog', 'ldap'])('throws ConfigError for ACCESS_SOURCE "%s" instead of resolving as local', async (v) => {
    vi.stubEnv('ACCESS_SOURCE', v);
    rowsRef.rows = [row()];
    await expect(resolvePrincipal('u1')).rejects.toMatchObject({ name: 'ConfigError' });
  });

  it('rollekatalog mode: drops stale and local rows, reads ROLE_STALE_MAX_SECONDS at call time, tags the source', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    vi.stubEnv('ROLE_STALE_MAX_SECONDS', '3600');
    rowsRef.rows = [row({ source: 'rollekatalog', syncedAt: hoursAgo(2) }), row({ source: 'local' }), row({ roleKey: 'bygger', source: 'rollekatalog' })];
    expect(await resolvePrincipal('u1')).toMatchObject({ roles: ['bruger', 'bygger'], source: 'rollekatalog' });
    vi.stubEnv('ROLE_STALE_MAX_SECONDS', '86400');
    expect((await resolvePrincipal('u1')).roles).toEqual(['bruger', 'bygger', 'admin']);
  });

  describe('claims mode', () => {
    beforeEach(() => {
      vi.stubEnv('ACCESS_SOURCE', 'claims');
      vi.stubEnv('ROLE_CLAIMS_MAX_SECONDS', '3600');
    });

    it('a fresh claims row resolves, tagged claims; local and rollekatalog rows next to it count for nothing', async () => {
      rowsRef.rows = [row({ source: 'local' }), row({ source: 'rollekatalog' }), row({ roleKey: 'bygger', source: 'claims' })];
      expect(await resolvePrincipal('u1')).toMatchObject({ roles: ['bygger'], capabilities: ['template.use', 'template.manage'], source: 'claims' });
    });

    it('a snapshot older than ROLE_CLAIMS_MAX_SECONDS (or the 8 h default for an unusable value) grants no role', async () => {
      rowsRef.rows = [row({ source: 'claims', syncedAt: hoursAgo(2) })];
      expect(await resolvePrincipal('u1')).toMatchObject({ roles: [], directoryUserUuid: DU });
      vi.stubEnv('ROLE_CLAIMS_MAX_SECONDS', 'forever');
      expect((await resolvePrincipal('u1')).roles).toEqual(['admin']);
      rowsRef.rows = [row({ source: 'claims', syncedAt: hoursAgo(9) })];
      expect((await resolvePrincipal('u1')).roles).toEqual([]);
    });

    it('requires a mapped role by default; only an explicit REQUIRE_ROLE_TO_LOGIN=false brings the baseline back', async () => {
      expect((await resolvePrincipal('u1')).roles).toEqual([]);
      vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', 'false');
      expect((await resolvePrincipal('u1')).roles).toEqual(['bruger']);
    });
  });
});
