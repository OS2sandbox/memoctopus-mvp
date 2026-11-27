// A real OIDC login through the real better-auth genericOAuth plugin (and the built-in Microsoft
// provider) against a local mock IdP and an in-memory database: the profile loader is what the plugin
// calls, the claims reach the hook, and a foreign issuer / audience / tenant creates no user or session.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { genericOAuth } from 'better-auth/plugins';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideFromClaims } from '@/lib/authz/claims-roles';
import { clearLoginClaimsStash, takeLoginClaims } from '@/lib/authz/claims-stash';
import { entraSocialConfig, genericOAuthConfigFor } from './oidc-config';
import type { RolesConfig } from './config-file';
import type { OidcProviderConfig } from './providers';

vi.mock('@/lib/db', () => ({ pool: {} }));

const TENANT = '11111111-2222-3333-4444-555555555555';
const role = (m: Record<string, string>) => new Map(Object.entries(m).map(([k, r]) => [k, { role: r as never, global: true }]));
const ROLES: RolesConfig = { state: 'ok', appRoleMap: role({ 'referat-admin': 'admin', 'referat-bruger': 'bruger' }), groupRoleMap: role({}), byProvider: new Map(), providerCount: 1 };
const SPECS = { claims: {}, rolesClaim: { name: 'roles', format: 'array' as const, separator: ',' } };

/** The id token claims the token endpoint issues for a code, and what userinfo answers for it. */
interface Issued {
  idToken: Record<string, unknown>;
  userinfo?: Record<string, unknown>;
}

describe('OIDC login through the real plugins', () => {
  let idp: http.Server;
  let base: string;
  const issued = new Map<string, Issued>();
  const userinfoCalls: string[] = [];
  let db: { user: unknown[]; session: unknown[]; account: Array<{ userId: string; providerId: string; accountId: string }>; verification: unknown[] };
  let auth: ReturnType<typeof makeAuth>;
  let logins: Array<{ providerId: string | undefined; claims: Record<string, unknown> | null; roles: string[] }>;

  const jwt = (payload: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
  const tokenClaims = (over: Record<string, unknown> = {}) =>
    ({ iss: base, aud: 'cid', sub: 'person-1', email: 'ola@kommune.dk', name: 'Ola Olsen', exp: Math.floor(Date.now() / 1000) + 3600, ...over });

  beforeAll(async () => {
    idp = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const json = (body: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === '/.well-known/openid-configuration') {
        return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, userinfo_endpoint: `${base}/userinfo` });
      }
      if (req.method === 'POST' && (url.pathname === '/token' || url.pathname.endsWith('/oauth2/v2.0/token'))) {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const code = new URLSearchParams(body).get('code') ?? '';
          const grant = issued.get(code);
          if (!grant) return json({ error: 'invalid_grant' }, 400);
          json({ access_token: `at-${code}`, refresh_token: `rt-${code}`, token_type: 'Bearer', expires_in: 3600, id_token: jwt(grant.idToken) });
        });
        return;
      }
      if (url.pathname === '/userinfo') {
        const code = (req.headers.authorization ?? '').replace('Bearer at-', '');
        userinfoCalls.push(code);
        const grant = issued.get(code);
        return grant?.userinfo ? json(grant.userinfo) : json({ error: 'invalid_token' }, 401);
      }
      json({ error: 'not_found' }, 404);
    });
    await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => idp.close(() => resolve())));

  const provider = (): OidcProviderConfig => ({
    providerId: 'fka', providerName: 'FKA', clientId: 'cid', clientSecret: 'secret',
    discoveryUrl: `${base}/.well-known/openid-configuration`, scopes: ['openid', 'profile', 'email'], pkce: true, claims: {}, rolesClaim: SPECS.rolesClaim,
  });

  function makeAuth(opts: { oidc?: OidcProviderConfig; entra?: boolean } = {}) {
    const entra = opts.entra ? { ...entraSocialConfig({ clientId: 'cid', clientSecret: 'secret', tenantId: TENANT }), authority: base } : null;
    return betterAuth({
      baseURL: 'http://localhost:3004',
      secret: 'x'.repeat(40),
      database: memoryAdapter(db),
      advanced: { disableOriginCheck: false },
      // What the login hook would see: the account, the handed-over claims and the roles they decide.
      databaseHooks: { session: { create: { after: async (session) => {
        const account = db.account.find((a) => a.userId === session.userId);
        const claims = account ? takeLoginClaims(account.providerId, account.accountId) : null;
        logins.push({ providerId: account?.providerId, claims, roles: account ? decideFromClaims(claims, account.providerId, ROLES, SPECS, []).roles : [] });
      } } } },
      ...(entra ? { socialProviders: { microsoft: entra as never } } : {}),
      plugins: opts.oidc ? [genericOAuth({ config: [genericOAuthConfigFor(opts.oidc)] })] : [],
    });
  }

  beforeEach(() => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('MICROSOFT_TENANT_ID', TENANT);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db = { user: [], session: [], account: [], verification: [] };
    logins = [];
    issued.clear();
    userinfoCalls.length = 0;
    clearLoginClaimsStash();
    auth = makeAuth({ oidc: provider() });
  });

  const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const hasSession = (res: Response) => /session_token=[^;\s]/.test(res.headers.get('set-cookie') ?? '');

  /** Sign-in redirect, then the callback the IdP sends the browser back to. */
  async function login(code: string, grant: Issued, via: 'oauth2' | 'microsoft' = 'oauth2') {
    issued.set(code, grant);
    const start = await auth.handler(
      new Request(`http://localhost:3004/api/auth/sign-in/${via === 'oauth2' ? 'oauth2' : 'social'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3004' },
        body: JSON.stringify({ ...(via === 'oauth2' ? { providerId: 'fka' } : { provider: 'microsoft' }), callbackURL: '/dashboard' }),
      }),
    );
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get('state')!;
    const path = via === 'oauth2' ? '/api/auth/oauth2/callback/fka' : '/api/auth/callback/microsoft';
    return auth.handler(
      new Request(`http://localhost:3004${path}?code=${code}&state=${state}`, { headers: { cookie: cookiesOf(start) } }),
    );
  }

  /** Nothing was created: no user, account or session, and no claims were handed over. */
  const nothingCreated = () => {
    expect([db.user, db.account, db.session, logins]).toEqual([[], [], [], []]);
    expect(takeLoginClaims('fka', 'person-1')).toBeNull();
  };

  describe('generic OIDC provider', () => {
    it('logs a person in and hands the roles of THIS login to the hook; a second login hands over the NEW roles', async () => {
      const res = await login('c1', { idToken: tokenClaims({ roles: ['referat-admin', 'noise'] }) });
      expect(res.headers.get('location')).toBe('/dashboard');
      expect(hasSession(res)).toBe(true);
      expect(db.account).toEqual([expect.objectContaining({ providerId: 'fka', accountId: 'person-1' })]);
      expect(logins).toEqual([{ providerId: 'fka', claims: { roles: ['referat-admin', 'noise'] }, roles: ['admin'] }]);
      await login('c2', { idToken: tokenClaims({ roles: ['referat-bruger'] }) });
      expect(db.user).toHaveLength(1);
      expect(logins.map((l) => l.roles)).toEqual([['admin'], ['bruger']]);
      expect(takeLoginClaims('fka', 'person-1')).toBeNull(); // single use
    });

    it.each([
      ['only at userinfo', {}, 'person-1', ['c'], ['admin']],
      ['in the id token (userinfo not asked)', { roles: ['referat-bruger'] }, 'person-1', [], ['bruger']],
      ['at userinfo for another subject (ignored)', {}, 'someone-else', ['c'], []],
    ])('reads a role claim %s', async (_n, token, sub, calls, roles) => {
      await login('c', { idToken: tokenClaims(token), userinfo: { sub, roles: ['referat-admin'] } });
      expect(userinfoCalls).toEqual(calls);
      expect(logins[0].roles).toEqual(roles);
    });

    it.each([
      ['a foreign issuer', { iss: 'https://evil.example' }],
      ['a foreign audience', { aud: 'another-client' }],
      ['no audience', { aud: undefined }],
      ['an expired token', { exp: Math.floor(Date.now() / 1000) - 7200 }],
      ['no e-mail address (and logs no claim)', { email: undefined, roles: ['top-secret-role'] }],
    ])('refuses %s: nothing is created', async (_n, over) => {
      const res = await login('bad', { idToken: tokenClaims({ roles: ['referat-admin'], ...over }) });
      expect(hasSession(res)).toBe(false);
      nothingCreated();
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('top-secret-role');
    });
  });

  describe('Microsoft Entra ID (built-in provider)', () => {
    beforeEach(() => {
      auth = makeAuth({ entra: true });
    });
    const entraToken = (over: Record<string, unknown> = {}) =>
      tokenClaims({ iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, tid: TENANT, sub: 'oid-1', ...over });

    it('logs in a person of the configured tenant, and hands over the tenant for the hook to re-check', async () => {
      expect(hasSession(await login('e1', { idToken: entraToken() }, 'microsoft'))).toBe(true);
      expect(logins[0].claims).toEqual({ tid: TENANT });
      expect(db.account[0]).toMatchObject({ providerId: 'microsoft', accountId: 'oid-1' });
    });

    it('refuses an id token posted straight to /sign-in/social: nothing is created', async () => {
      const res = await auth.handler(new Request('http://localhost:3004/api/auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'microsoft', idToken: { token: entraToken(), accessToken: 'attacker-graph-token' } }),
      }));
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(hasSession(res)).toBe(false);
      nothingCreated();
    });

    it.each([
      ['another tenant (tid)', { tid: '99999999-2222-3333-4444-555555555555' }],
      ['another tenant (issuer)', { iss: 'https://login.microsoftonline.com/99999999-2222-3333-4444-555555555555/v2.0' }],
      ['another application (audience)', { aud: 'another-app' }],
      ['no tenant claim', { tid: undefined }],
    ])('refuses a token from %s: nothing is created', async (_n, over) => {
      expect(hasSession(await login('e2', { idToken: entraToken(over) }, 'microsoft'))).toBe(false);
      nothingCreated();
    });
  });
});
