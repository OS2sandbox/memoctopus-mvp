import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';
import type { ClaimListSpec, RolesConfig } from '@/lib/auth/providers';

vi.mock('@/lib/db', () => ({ pool: {} }));

const state = {} as {
  roles: RolesConfig;
  specs: { claims: object; rolesClaim?: ClaimListSpec; groupsClaim?: ClaimListSpec } | null;
  catalogue: Array<{ kind: 'role' | 'group'; identifier: string; name: string; providers?: string[] }>;
};
vi.mock('@/lib/auth/providers', () => ({
  authRolesConfig: () => state.roles,
  providerClaimSpecs: () => state.specs,
  authConfigCatalogue: () => state.catalogue,
}));

import {
  applyClaimsLogin,
  applyClaimsLoginSafely,
  claimSubset,
  decideFromClaims,
  extractClaimValues,
  readClaim,
  roleMapsFor,
} from './claims-roles';

const arr = (name: string): ClaimListSpec => ({ name, format: 'array', separator: ',' });
const delim = (name: string, separator = ';'): ClaimListSpec => ({ name, format: 'delimited', separator });
const map = (m: Record<string, string>) => new Map(Object.entries(m).map(([k, role]) => [k, { role: role as never, global: true }]));
const rolesCfg = (app: Record<string, string>, group: Record<string, string> = {}): RolesConfig =>
  ({ state: 'ok', appRoleMap: map(app), groupRoleMap: map(group), byProvider: new Map(), providerCount: 1 });

beforeEach(() => {
  state.roles = rolesCfg({ admin: 'admin', su: 'bygger' }, { 'g-log': 'bruger' });
  state.specs = { claims: {}, rolesClaim: arr('roles'), groupsClaim: delim('memberOf') };
  state.catalogue = [];
  vi.stubEnv('ACCESS_SOURCE', 'claims');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('readClaim / extractClaimValues / claimSubset', () => {
  it('reads an exact key first (SAML attribute names are URLs), then a dotted path, never inherited properties', () => {
    const claims = { 'http://x.example/role': ['a'], realm_access: { roles: ['b'] }, 'a.b': 'exact', a: { b: 'nested' } };
    expect(readClaim(claims, 'http://x.example/role')).toEqual(['a']);
    expect(readClaim(claims, 'realm_access.roles')).toEqual(['b']);
    expect(readClaim(claims, 'a.b')).toBe('exact');
    expect(readClaim(claims, 'nope.nope')).toBeUndefined();
    expect(readClaim({}, '__proto__')).toBeUndefined();
    expect(readClaim({}, 'constructor.name')).toBeUndefined();
    expect(readClaim(JSON.parse('{"__proto__": {"roles": ["x"]}}'), 'roles')).toBeUndefined();
  });

  it.each([
    ['no spec', { roles: ['a'] }, undefined, { status: 'unconfigured' }],
    ['an absent claim', {}, arr('roles'), { status: 'ok', values: [] }],
    ['a null claim', { roles: null }, arr('roles'), { status: 'ok', values: [] }],
    ['an array (trimmed, deduplicated)', { roles: [' a ', 'b', 'a', ''] }, arr('roles'), { status: 'ok', values: ['a', 'b'] }],
    ['a lone string (never split)', { roles: 'a;b' }, arr('roles'), { status: 'ok', values: ['a;b'] }],
    ['a delimited string', { g: 'a; b ;;c' }, delim('g'), { status: 'ok', values: ['a', 'b', 'c'] }],
    ['an object', { roles: { a: 1 } }, arr('roles'), { status: 'invalid' }],
    ['a number', { roles: 5 }, arr('roles'), { status: 'invalid' }],
    ['an array with a non-string', { roles: ['a', 1] }, arr('roles'), { status: 'invalid' }],
    ['an array where a string is declared', { g: ['a'] }, delim('g'), { status: 'invalid' }],
    ['a value that is far too long', { roles: ['x'.repeat(513)] }, arr('roles'), { status: 'invalid' }],
    ['an absurd number of values', { roles: Array.from({ length: 1001 }, (_v, i) => `r${i}`) }, arr('roles'), { status: 'invalid' }],
  ])('extractClaimValues: %s', (_n, claims, spec, expected) => {
    expect(extractClaimValues(claims, spec)).toEqual(expected);
  });

  it('claimSubset keeps only what the specs read (the top-level key for a dotted path)', () => {
    expect(
      claimSubset({ roles: ['a'], realm_access: { roles: ['b'] }, name: 'secret person', email: 'x@y.dk' }, { rolesClaim: arr('roles'), groupsClaim: arr('realm_access.roles') }),
    ).toEqual({ roles: ['a'], realm_access: { roles: ['b'] } });
  });
});

describe('decideFromClaims', () => {
  const none = { roles: [], external: [] };

  it('maps roles via appRoleMap and groups via groupRoleMap (exact match); unknown values grant nothing', () => {
    const d = decideFromClaims({ roles: ['admin', 'nonsense', 'ADMIN'], memberOf: 'g-log;g-other' }, 'p');
    expect(d.roles.sort()).toEqual(['admin', 'bruger']);
    expect(d.external).toEqual([
      { kind: 'role', identifier: 'admin' },
      { kind: 'role', identifier: 'nonsense' },
      { kind: 'role', identifier: 'ADMIN' },
      { kind: 'group', identifier: 'g-log' },
      { kind: 'group', identifier: 'g-other' },
    ]);
    // A group value never grants through the roles map, nor the other way round.
    expect(decideFromClaims({ roles: [], memberOf: 'admin' }, 'p').roles).toEqual([]);
    expect(decideFromClaims({ roles: ['g-log'] }, 'p').roles).toEqual([]);
  });

  it('is empty without claims or provider spec, and one malformed claim poisons the whole login', () => {
    expect(decideFromClaims(null, 'p')).toEqual(none);
    expect(decideFromClaims({ roles: ['admin'], memberOf: ['not', 'a', 'string'] }, 'p')).toEqual(none);
    expect(decideFromClaims({ roles: { a: 1 }, memberOf: 'g-log' }, 'p')).toEqual(none);
    state.specs = null;
    expect(decideFromClaims({ roles: ['admin'] }, 'p')).toEqual(none);
    state.specs = { claims: {} };
    expect(decideFromClaims({ roles: ['admin'], memberOf: 'g-log' }, 'p')).toEqual(none);
  });

  it('an unusable roles section grants nothing, but still reports the values for the catalogue', () => {
    state.specs = { claims: {}, rolesClaim: arr('roles') }; // no groupsClaim: memberOf is not read
    for (const roles of [{ state: 'unset' }, { state: 'invalid' }] as RolesConfig[]) {
      state.roles = roles;
      expect(decideFromClaims({ roles: ['admin'], memberOf: 'g-log' }, 'p')).toEqual({ roles: [], external: [{ kind: 'role', identifier: 'admin' }] });
      expect(roleMapsFor(roles, 'p')).toBeNull();
    }
  });

  it('per-provider maps: a provider\'s own map ONLY; the global map only when the file has exactly one provider', () => {
    const multi = (providerCount = 2): RolesConfig => ({
      ...(rolesCfg({ admin: 'admin' }) as Extract<RolesConfig, { state: 'ok' }>),
      providerCount,
      byProvider: new Map([['a', { appRoleMap: map({ 'a-admin': 'admin' }), groupRoleMap: map({ 'a-grp': 'bygger' }) }]]),
    });
    expect(decideFromClaims({ roles: ['a-admin', 'admin'], memberOf: 'a-grp' }, 'a', multi()).roles.sort()).toEqual(['admin', 'bygger']);
    expect(decideFromClaims({ roles: ['admin'] }, 'a', multi()).roles).toEqual([]);
    expect(decideFromClaims({ roles: ['admin', 'a-admin'] }, 'b', multi())).toEqual({ roles: [], external: [{ kind: 'role', identifier: 'admin' }, { kind: 'role', identifier: 'a-admin' }] });
    expect(decideFromClaims({ roles: ['admin'] }, 'b', multi(1)).roles).toEqual(['admin']);
  });

  it('a catalogue entry scoped to other providers is not reported through this one (kind matters)', () => {
    state.catalogue = [
      { kind: 'role', identifier: 'r-a', name: 'A', providers: ['a'] },
      { kind: 'role', identifier: 'r-all', name: 'Alle' },
      { kind: 'group', identifier: 'r-a', name: 'B', providers: ['b'] },
    ];
    const ids = (p: string) => decideFromClaims({ roles: ['r-a', 'r-all'], memberOf: 'r-a' }, p).external.map((e) => `${e.kind}:${e.identifier}`);
    expect(ids('a')).toEqual(['role:r-a', 'role:r-all']);
    expect(ids('b')).toEqual(['role:r-all', 'group:r-a']);
  });
});

// The SQL itself is proven against Postgres in claims-roles.pg.test.ts.
describe('applyClaimsLogin / applyClaimsLoginSafely', () => {
  const input = { userId: 'u1', providerId: 'p', claims: { roles: ['admin', 'su'], memberOf: 'g-log' } as Record<string, unknown> | null };
  const directoryRows = (rows: Array<{ uuid: string; disabled: boolean }>) =>
    makeFakeRunner((sql) => (sql.includes('FROM public.directory_users WHERE app_user_id') ? rows : []));

  it('does nothing outside claims mode, and an invalid ACCESS_SOURCE fails closed', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'local');
    const { runner: r, calls } = directoryRows([]);
    expect((await applyClaimsLogin(input, r)).outcome).toBe('skipped_not_claims_mode');
    vi.stubEnv('ACCESS_SOURCE', 'bogus');
    await expect(applyClaimsLogin(input, r)).rejects.toMatchObject({ name: 'ConfigError' });
    expect(calls).toHaveLength(0);
  });

  it('writes nothing for a disabled person, and fails when the app user vanished', async () => {
    const { runner: r, calls } = directoryRows([{ uuid: 'D1', disabled: true }]);
    expect((await applyClaimsLogin(input, r)).outcome).toBe('skipped_disabled');
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO public.role_assignments'))).toBe(false);
    await expect(applyClaimsLogin(input, directoryRows([]).runner)).rejects.toThrow('vanished');
  });

  it('Safely never throws, logs only a label, and clears on failure (fail closed)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { runner: r, calls } = makeFakeRunner((sql) => {
      if (sql.includes('FROM public.directory_users WHERE app_user_id')) throw Object.assign(new Error('secret-claim-value'), { code: '08006' });
      return [];
    });
    await expect(applyClaimsLoginSafely({ userId: 'u1', providerId: 'p', claims: { roles: ['admin'] } }, r)).resolves.toBeUndefined();
    expect(calls.some((c) => c.sql.includes('DELETE FROM public.user_external_roles'))).toBe(true);
    const failing = makeFakeRunner(() => {
      throw new Error('down');
    });
    await expect(applyClaimsLoginSafely({ userId: 'u1', providerId: 'p', claims: null }, failing.runner)).resolves.toBeUndefined();
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('apply_claims');
    expect(logged).toContain('clear_claims');
    expect(logged).not.toContain('secret-claim-value');
  });
});
