// Unit level of oidc-config.ts; the real plugin round trip (issuer / audience / tenant refusals, userinfo
// merge, the claims hand-over) is in oidc.flow.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/db', () => ({ db: {} }));

import { entraUserInfoOverrides, type UserLookups } from './entra-user-info';
import { clearLoginClaimsStash, takeLoginClaims } from '@/lib/authz/claims-stash';
import { checkEntraIdToken, checkIdTokenClaims, entraSocialConfig, genericOAuthConfigFor, loadOidcProfile, mapOidcProfile, resetOidcDiscoveryCache } from './oidc-config';
import type { OidcProviderConfig } from './providers';

const ISS = 'https://idp.example';
const ROLES = { name: 'roles', format: 'array' as const, separator: ',' };
const provider = (over: Partial<OidcProviderConfig> = {}): OidcProviderConfig => ({
  providerId: 'fka', providerName: 'FKA', clientId: 'cid', clientSecret: 'secret',
  discoveryUrl: 'https://idp.example/.well-known/openid-configuration', issuer: ISS,
  scopes: ['openid', 'profile', 'email'], pkce: true, claims: {}, ...over,
});
/** An id token as the token endpoint would issue it: the right issuer and audience unless a test says otherwise. */
const jwt = (payload: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify({ iss: ISS, aud: 'cid', ...payload })).toString('base64url')}.s`;
const reply = (body: unknown) => ({ ok: true, headers: { get: () => null }, text: async () => JSON.stringify(body) });
const down = vi.fn(async () => {
  throw new Error('network');
});

beforeEach(() => {
  clearLoginClaimsStash();
  resetOidcDiscoveryCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('mapOidcProfile', () => {
  it('reads the e-mail from the configured claim, then mail, upn, preferred_username, never a bare username', () => {
    expect(mapOidcProfile(provider(), { sub: 's1', email: 'Ola@Kommune.dk', name: 'Ola Olsen' })).toEqual({ email: 'ola@kommune.dk', name: 'Ola Olsen' });
    expect(mapOidcProfile(provider({ claims: { email: 'workMail' } }), { workMail: 'a@k.dk', mail: 'b@k.dk' }).email).toBe('a@k.dk');
    expect(mapOidcProfile(provider(), { mail: 'b@k.dk', upn: 'c@k.dk' }).email).toBe('b@k.dk');
    expect(mapOidcProfile(provider(), { upn: 'c@k.dk', preferred_username: 'd@k.dk' }).email).toBe('c@k.dk');
    expect(mapOidcProfile(provider(), { preferred_username: 'ola01', upn: 'not-an-address' }).email).toBeUndefined();
  });

  it('builds a name from the usual places, and takes the configured user id claim as the account id', () => {
    expect(mapOidcProfile(provider({ claims: { name: 'displayName' } }), { displayName: 'Ola', name: 'x' }).name).toBe('Ola');
    expect(mapOidcProfile(provider(), { given_name: 'Ola', family_name: 'Olsen', email: 'o@k.dk' }).name).toBe('Ola Olsen');
    expect(mapOidcProfile(provider(), { preferred_username: 'ola01', email: 'o@k.dk' }).name).toBe('ola01');
    expect(mapOidcProfile(provider(), { email: 'o@k.dk' }).name).toBe('o@k.dk');
    expect(mapOidcProfile(provider({ claims: { userId: 'employeeId' } }), { sub: 's', employeeId: 4711 }).id).toBe('4711');
    expect(mapOidcProfile(provider(), { sub: 's', email: 'a@k.dk' }).id).toBeUndefined();
  });

  it.each([
    ['no claim configured', {}, { email: 'a@k.dk', email_verified: true }, undefined],
    ['a real true', { emailVerified: 'ev' }, { email: 'a@k.dk', ev: true }, true],
    ['the string "true"', { emailVerified: 'ev' }, { email: 'a@k.dk', ev: 'true' }, true],
    ['anything else', { emailVerified: 'ev' }, { email: 'a@k.dk', ev: 'yes' }, false],
    ['an address from a fallback claim', { emailVerified: 'ev' }, { upn: 'u@k.dk', ev: true }, false],
    ['a fallback address without a claim', {}, { upn: 'u@k.dk', email_verified: true }, false],
  ])('emailVerified (decides account linking) with %s', (_n, claims, profile, expected) => {
    expect(mapOidcProfile(provider({ claims }), profile).emailVerified).toBe(expected);
  });

  it('hands ONLY the role and group claims to the login hook, keyed by provider and account, in claims mode only', () => {
    const p = provider({ claims: { userId: 'employeeId' }, rolesClaim: ROLES, groupsClaim: { ...ROLES, name: 'a.b' } });
    const profile = { sub: 'sub-1', employeeId: 'e1', email: 'a@k.dk', roles: ['x'], a: { b: ['g'] }, secret: 'not-handed-over' };
    vi.stubEnv('ACCESS_SOURCE', 'local');
    mapOidcProfile(p, profile);
    expect(takeLoginClaims('fka', 'e1')).toBeNull();
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    mapOidcProfile(p, profile);
    expect(takeLoginClaims('fka', 'e1')).toEqual({ roles: ['x'], a: { b: ['g'] } });
    expect(takeLoginClaims('fka', 'e1')).toBeNull(); // taken once
    mapOidcProfile(provider(), { sub: 's2', email: 'a@k.dk', roles: ['x'] });
    expect(takeLoginClaims('fka', 's2')).toBeNull(); // the provider reads no role claims
  });
});

describe('loadOidcProfile', () => {
  const load = (p: OidcProviderConfig, payload: Record<string, unknown>, fetchFn: unknown = vi.fn(), accessToken: string | undefined = 'at') =>
    loadOidcProfile(p, { idToken: jwt(payload), accessToken }, fetchFn as never);
  const viaUserinfo = (over: Partial<OidcProviderConfig> = {}) => provider({ discoveryUrl: undefined, userInfoUrl: 'https://idp.example/ui', ...over });

  it('asks an explicit userInfoUrl for a missing role claim, and keeps the id token alone when userinfo fails', async () => {
    const fetchFn = vi.fn(async () => reply({ sub: 's1', roles: ['r'] }));
    expect(await load(viaUserinfo({ rolesClaim: ROLES }), { sub: 's1', email: 'a@k.dk' }, fetchFn)).toMatchObject({ roles: ['r'] });
    expect(fetchFn.mock.calls[0]).toEqual(['https://idp.example/ui', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer at' }) })]);
    const out = await load(viaUserinfo({ rolesClaim: ROLES }), { sub: 's1', email: 'a@k.dk' }, down);
    expect(out).toMatchObject({ id: 's1' });
    expect(out).not.toHaveProperty('roles');
  });

  it('asks userinfo for the e-mail when the id token has none, and gives up without a subject', async () => {
    const fetchFn = vi.fn(async () => reply({ sub: 's1', mail: 'm@k.dk' }));
    expect(await load(viaUserinfo(), { sub: 's1' }, fetchFn)).toMatchObject({ mail: 'm@k.dk' });
    expect(await load(viaUserinfo(), { email: 'a@k.dk' }, fetchFn, undefined)).toBeNull();
  });

  describe('a configured userId claim (the account key)', () => {
    const p = viaUserinfo({ claims: { userId: 'employeeId' }, rolesClaim: ROLES });

    it('is fetched from userinfo even when the id token has e-mail and roles, and not when the token carries it', async () => {
      const fetchFn = vi.fn(async () => reply({ sub: 's1', employeeId: 'E7' }));
      const out = await load(p, { sub: 's1', email: 'a@k.dk', roles: ['bruger'] }, fetchFn);
      expect(mapOidcProfile(p, out!).id).toBe('E7');
      const direct = vi.fn();
      expect(await load(p, { sub: 's1', email: 'a@k.dk', roles: ['b'], employeeId: 'E8' }, direct)).toMatchObject({ employeeId: 'E8' });
      expect(direct).not.toHaveBeenCalled();
    });

    it('refuses the login when the claim is absent everywhere or userinfo fails, never falling back to sub', async () => {
      expect(await load(p, { sub: 's1', email: 'a@k.dk' }, vi.fn(async () => reply({ sub: 's1' })))).toBeNull();
      expect(await load(p, { sub: 's1', email: 'a@k.dk' }, down)).toBeNull();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('userId claim missing'));
    });
  });

  it('with only a discoveryUrl the issuer is the discovery document\'s; a failed discovery refuses and is not remembered', async () => {
    const p = provider({ issuer: undefined });
    const ok = vi.fn(async () => reply({ issuer: ISS, userinfo_endpoint: 'https://idp.example/ui' }));
    expect(await load(p, { sub: 's', email: 'a@k.dk' }, down)).toBeNull();
    expect(await load(p, { sub: 's', email: 'a@k.dk' }, ok)).toMatchObject({ id: 's' });
    expect(await load(p, { sub: 's', email: 'a@k.dk', iss: 'https://evil.example' }, ok)).toBeNull();
    expect(ok).toHaveBeenCalledTimes(1); // remembered once it answered
  });

  it('with explicit endpoints and no issuer only the audience is checked; an undecodable token is refused', async () => {
    const p = provider({ issuer: undefined, discoveryUrl: undefined, authorizationUrl: 'https://i/a', tokenUrl: 'https://i/t' });
    expect(await load(p, { sub: 's', email: 'a@k.dk', iss: 'https://anything.example' })).toMatchObject({ id: 's' });
    expect(await load(p, { sub: 's', email: 'a@k.dk', aud: 'other' })).toBeNull();
    expect(await loadOidcProfile(provider(), { idToken: 'not-a-jwt', accessToken: 'at' }, vi.fn() as never)).toBeNull();
  });

  it('checkIdTokenClaims: audience among several, exact issuer, a minute of clock tolerance', () => {
    const now = 1_000_000_000_000;
    expect(checkIdTokenClaims({ aud: ['x', 'c'], iss: 'i' }, 'c', 'i')).toBe('ok');
    expect(checkIdTokenClaims({ aud: 'x', iss: 'i' }, 'c', 'i')).toBe('aud');
    expect(checkIdTokenClaims({ iss: 'i' }, 'c', 'i')).toBe('aud');
    expect(checkIdTokenClaims({ aud: 'c', iss: 'i/' }, 'c', 'i')).toBe('iss');
    expect(checkIdTokenClaims({ aud: 'c', iss: 'i', exp: now / 1000 - 30 }, 'c', 'i', now)).toBe('ok');
    expect(checkIdTokenClaims({ aud: 'c', iss: 'i', exp: now / 1000 - 90 }, 'c', 'i', now)).toBe('exp');
    expect(checkIdTokenClaims({ aud: 'c' }, 'c', undefined)).toBe('ok');
    // Regression: a token WITHOUT an iss is refused once an issuer is expected.
    expect(checkIdTokenClaims({ aud: 'c' }, 'c', 'i')).toBe('iss');
  });

  it('a refused id token is logged by provider and check only, never with a claim value', async () => {
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    const p = provider({ issuer: ISS });
    expect(await load(p, { sub: 's', email: 'a@k.dk', iss: 'https://evil.example', roles: ['top-secret-role'] })).toBeNull();
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('iss check failed');
    expect(logged).not.toMatch(/evil|top-secret|a@k\.dk/);
  });
});

it('genericOAuthConfigFor passes the endpoints, scopes, pkce, prompt and max_age on, with its own profile loader', () => {
  const cfg = genericOAuthConfigFor(provider({ scopes: ['openid', 'groups'], pkce: false, discoveryUrl: undefined, authorizationUrl: 'https://i/a', tokenUrl: 'https://i/t', userInfoUrl: 'https://i/u', prompt: 'login', maxAge: 0 }));
  expect(cfg).toMatchObject({ providerId: 'fka', scopes: ['openid', 'groups'], pkce: false, authorizationUrl: 'https://i/a', tokenUrl: 'https://i/t', userInfoUrl: 'https://i/u', issuer: ISS, prompt: 'login', authorizationUrlParams: { max_age: '0' } });
  expect(cfg).not.toHaveProperty('discoveryUrl');
  expect(typeof cfg.getUserInfo).toBe('function');
  expect(genericOAuthConfigFor(provider())).not.toHaveProperty('authorizationUrlParams');
});

describe('Microsoft Entra ID (built-in provider)', () => {
  const TENANT = '11111111-2222-3333-4444-555555555555';
  const m = { clientId: 'cid', clientSecret: 'secret', tenantId: TENANT };
  const good = { iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: 'cid', tid: TENANT };
  const token = (payload: Record<string, unknown>) => jwt({ ...good, sub: 'oid-1', email: 'a@k.dk', ...payload });

  it('checks audience, issuer and tenant for a single tenant, and only the audience for a multi-tenant authority', () => {
    expect(checkEntraIdToken(good, m)).toBe('ok');
    expect(checkEntraIdToken({ ...good, aud: 'x' }, m)).toBe('aud');
    expect(checkEntraIdToken({ ...good, tid: '99999999-2222-3333-4444-555555555555' }, m)).toBe('tid');
    expect(checkEntraIdToken({ aud: 'cid', iss: 'whatever', tid: 'foreign' }, { ...m, tenantId: 'common' })).toBe('ok');
  });

  it('asks for explicit scopes only (no offline_access, no User.Read), no photo, and takes no client-supplied id token', () => {
    expect(entraSocialConfig({ ...m, scopes: ['G.Read', 'offline_access', 'openid'], prompt: 'login' })).toMatchObject({ disableDefaultScope: true, disableProfilePhoto: true, disableIdTokenSignIn: true, prompt: 'login', scope: ['openid', 'profile', 'email', 'G.Read'] });
  });

  it('getUserInfo builds the login from the id token, stashes the tenant in claims mode only, and refuses a token without subject', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    expect(await entraSocialConfig(m).getUserInfo({ idToken: token({ name: 'Ola' }) })).toMatchObject({ user: { id: 'oid-1', email: 'a@k.dk', name: 'Ola' } });
    expect(takeLoginClaims('microsoft', 'oid-1')).toEqual({ tid: TENANT });
    vi.stubEnv('ACCESS_SOURCE', 'local');
    await entraSocialConfig(m).getUserInfo({ idToken: token({}) });
    expect(takeLoginClaims('microsoft', 'oid-1')).toBeNull();
    expect(await entraSocialConfig(m).getUserInfo({ idToken: token({ sub: undefined }) })).toBeNull();
    expect(await entraSocialConfig(m).getUserInfo({})).toBeNull();
  });

  // better-auth calls mapProfileToUser only inside its default getUserInfo, which entraSocialConfig replaces,
  // so the vetting of email and emailVerified (entra-user-info.ts) has to run inside getUserInfo.
  describe('with the stored-user overrides (overrideUserInfoOnSignIn)', () => {
    const lookups = (holders: Record<string, string> = {}): UserLookups => ({
      userForMicrosoftAccount: vi.fn(async (sub: string) => (sub === 'oid-1' ? { id: 'user-me', email: 'old@k.dk', emailVerified: true } : null)),
      userIdForEmail: vi.fn(async (email: string) => holders[email] ?? null),
    });
    const wired = (l: UserLookups) => entraSocialConfig(m, (p) => entraUserInfoOverrides(p, l));

    it('keeps the stored email when the new one belongs to another user; never downgrades a verified user', async () => {
      expect((await wired(lookups({ 'a@k.dk': 'user-other' })).getUserInfo({ idToken: token({ email_verified: false }) }))?.user).toMatchObject({ email: 'old@k.dk', emailVerified: true });
      expect((await wired(lookups()).getUserInfo({ idToken: token({}) }))?.user).toMatchObject({ email: 'a@k.dk', emailVerified: true });
      expect((await wired(lookups()).getUserInfo({ idToken: token({ sub: 'oid-new' }) }))?.user).toMatchObject({ email: 'a@k.dk', emailVerified: false });
    });

    it('does not run the overrides for a token that fails the checks', async () => {
      const l = lookups();
      expect(await wired(l).getUserInfo({ idToken: token({ aud: 'x' }) })).toBeNull();
      expect(l.userForMicrosoftAccount).not.toHaveBeenCalled();
    });
  });
});
