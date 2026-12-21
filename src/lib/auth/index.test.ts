import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {}, pool: {} }));
const runLoginHooks = vi.fn();
const calls: string[] = [];
const auditLogin = vi.fn();
const auditAuthFailure = vi.fn();
const runSamlLoginHooks = vi.fn();
vi.mock('@/lib/authz/login-hook', () => ({
  runLoginHooks: (...a: unknown[]) => runLoginHooks(...a),
  runSamlLoginHooks: (...a: unknown[]) => runSamlLoginHooks(...a),
  auditLogin: (...a: unknown[]) => auditLogin(...a),
  auditAuthFailure: (...a: unknown[]) => auditAuthFailure(...a),
}));

beforeEach(() => {
  vi.resetModules();
  calls.length = 0;
  runLoginHooks.mockReset().mockImplementation(async () => void calls.push('hooks'));
  auditLogin.mockReset().mockImplementation(async () => void calls.push('audit'));
  auditAuthFailure.mockReset().mockResolvedValue(undefined);
  vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:3004');
  vi.stubEnv('AUTH_IP_HEADERS', '');
});

/** The parts of better-auth's options these tests read or call. */
interface AuthOptionsView {
  databaseHooks: { session: { create: { after(session: Record<string, unknown>, ctx: unknown): Promise<unknown> } } };
  hooks: { before?: unknown; after(ctx: unknown): Promise<{ response?: unknown } | undefined> };
  account: unknown;
  session?: unknown;
  advanced?: unknown;
  emailAndPassword?: unknown;
  disabledPaths: string[];
  socialProviders: { microsoft: { scope?: string[]; overrideUserInfoOnSignIn?: boolean; getUserInfo(token: { idToken: string }): Promise<{ user: unknown }> } };
  plugins: Array<{ id: string; options: { config: Array<{ providerId: string }>; defaultSSO: Array<{ providerId: string }>; provisionUser(args: object): Promise<void> } }>;
}

async function loadOptions(): Promise<AuthOptionsView> {
  const { auth } = await import('./index');
  return auth.options as unknown as AuthOptionsView;
}

describe('auth wiring', () => {
  it('runs the login hooks, then records auth.login, with the new session and the hook context', async () => {
    const options = await loadOptions();
    const session = { userId: 'u1', token: 'secret-token', ipAddress: '203.0.113.1' };
    const ctx = { path: '/sign-in/email' };
    await options.databaseHooks.session.create.after(session, ctx);
    expect(calls).toEqual(['hooks', 'audit']);
    expect(runLoginHooks).toHaveBeenCalledWith('u1', ctx);
    expect(auditLogin).toHaveBeenCalledWith(session, ctx);
  });

  it('feeds every request to the failed-login audit and never alters the response', async () => {
    const out = await (await loadOptions()).hooks.after({ path: '/sign-in/email', headers: new Headers(), context: { returned: { statusCode: 401 } }, returnHeaders: true });
    expect(auditAuthFailure).toHaveBeenCalledWith(expect.objectContaining({ path: '/sign-in/email' }));
    // returnHeaders:true wraps the handler result as { headers, response }; response must stay empty.
    expect(out?.response).toBeUndefined();
  });

  // OAuth tokens are encrypted at rest (the Teams refresh token is ~90 days of offline access), and account
  // linking stays at better-auth's defaults: user.id is the per-user schema key.
  it('adds no account linking, no cookie cache, and leaves the ip headers alone unless AUTH_IP_HEADERS is set', async () => {
    const options = await loadOptions();
    expect(options.account).toEqual({ encryptOAuthTokens: true });
    expect(options.session).toBeUndefined();
    expect(options.advanced).toBeUndefined();
    vi.resetModules();
    vi.stubEnv('AUTH_IP_HEADERS', ' X-Real-IP, ');
    expect((await loadOptions()).advanced).toEqual({ ipAddress: { ipAddressHeaders: ['x-real-ip'] } });
  });
});

describe('auth wiring from the config file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'auth-index-'));
    vi.stubEnv('EMAIL_PASSWORD_ENABLED', 'false');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function useConfig(content: unknown) {
    const file = path.join(dir, 'auth.json');
    writeFileSync(file, JSON.stringify(content));
    vi.stubEnv('AUTH_CONFIG_FILE', file);
  }
  const OIDC = (id: string, extra: object = {}) => ({ type: 'oidc', id, clientId: `${id}-client`, clientSecret: `${id}-secret`, discoveryUrl: `https://${id}.example/.well-known/openid-configuration`, ...extra });
  const SAML = { type: 'saml', id: 'kommune', entryPoint: 'https://idp.example/sso', idpEntityId: 'https://idp.example', cert: 'MIICcert' };
  const plugin = (options: AuthOptionsView, id: string) => options.plugins.find((p) => p.id === id)!;
  const names = (options: AuthOptionsView) => options.plugins.map((p) => p.id);
  const warnings = () => vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).join('\n');

  it('registers every OIDC provider of the file with its own scopes and pkce', async () => {
    useConfig({ providers: [OIDC('fka'), OIDC('authentik', { scopes: ['openid', 'groups'], pkce: false })] });
    const configs = plugin(await loadOptions(), 'generic-oauth').options.config;
    expect(configs).toEqual([
      expect.objectContaining({ providerId: 'fka', scopes: ['openid', 'profile', 'email'], pkce: true, clientSecret: 'fka-secret' }),
      expect.objectContaining({ providerId: 'authentik', scopes: ['openid', 'groups'], pkce: false }),
    ]);
  });

  it('keeps the legacy OIDC_* variables working when there is no file, as one provider', async () => {
    vi.stubEnv('OIDC_CLIENT_ID', 'legacy-id');
    vi.stubEnv('OIDC_CLIENT_SECRET', 'legacy-secret');
    vi.stubEnv('OIDC_DISCOVERY_URL', 'https://legacy.example/.well-known/openid-configuration');
    expect(plugin(await loadOptions(), 'generic-oauth').options.config).toEqual([expect.objectContaining({ providerId: 'oidc', clientId: 'legacy-id', pkce: true })]);
  });

  it('without SAML: no sso plugin or hook, but the account-link endpoints are closed (they would keep provider tokens past scrubAccountTokens)', async () => {
    useConfig({ providers: [OIDC('fka')] });
    const options = await loadOptions();
    expect(names(options)).not.toContain('sso');
    expect(options.hooks.before).toBeUndefined();
    expect(options.disabledPaths).toEqual(['/link-social', '/oauth2/link', '/unlink-account']);
  });

  it('registers the sso plugin for a SAML provider, closes its management endpoints, guards the ACS and feeds the SAML login hook', async () => {
    useConfig({ providers: [SAML] });
    const options = await loadOptions();
    expect(names(options).at(-1)).toBe('next-cookies');
    const sso = plugin(options, 'sso').options;
    expect(sso).toMatchObject({ providersLimit: 0, trustEmailVerified: false, provisionUserOnEveryLogin: true, saml: { requireTimestamps: true } });
    expect(sso.defaultSSO.map((d) => d.providerId)).toEqual(['kommune']);
    expect(options.disabledPaths).toEqual(expect.arrayContaining(['/sso/register', '/sso/update-provider', '/sso/delete-provider', '/oauth2/link', '/link-social']));
    expect(typeof options.hooks.before).toBe('function');
    await sso.provisionUser({ user: { id: 'u1' }, userInfo: { id: 'x', roles: ['r'] }, provider: { providerId: 'kommune' } });
    expect(runSamlLoginHooks).toHaveBeenCalledWith('u1', 'kommune', { id: 'x', roles: ['r'] });
  });

  it('skips a SAML provider that has no SP entity id (no BETTER_AUTH_URL) instead of failing the whole app', async () => {
    vi.stubEnv('BETTER_AUTH_URL', '');
    useConfig({ providers: [SAML, OIDC('fka')] });
    const options = await loadOptions();
    expect(names(options)).not.toContain('sso');
    expect(plugin(options, 'generic-oauth').options.config).toHaveLength(1);
  });

  it('passes the Entra tenant and scopes of the file to the Microsoft provider: explicit scopes, no offline_access', async () => {
    const tenant = '11111111-2222-3333-4444-555555555555';
    useConfig({ providers: [{ type: 'entra', clientId: 'e-id', clientSecret: 'e-secret', tenantId: tenant, scopes: ['User.Read', 'offline_access'] }] });
    expect((await loadOptions()).socialProviders.microsoft).toMatchObject({ clientId: 'e-id', tenantId: tenant, disableDefaultScope: true, scope: ['openid', 'profile', 'email', 'User.Read'] });
  });

  it('claims mode: nobody can register or sign in with a password, even with EMAIL_PASSWORD_ENABLED=true', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    for (const v of ['', 'true']) {
      vi.resetModules();
      vi.stubEnv('EMAIL_PASSWORD_ENABLED', v);
      expect((await loadOptions()).emailAndPassword).toEqual({ enabled: false, disableSignUp: true });
      const { auth } = await import('./index');
      const call = (p: string, body: unknown) =>
        auth.handler(new Request(`http://localhost:3004/api/auth${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:3004' }, body: JSON.stringify(body) }));
      expect((await call('/sign-up/email', { email: 'a@b.dk', password: 'correct horse battery', name: 'A' })).status, v).toBe(400);
      expect((await call('/sign-in/email', { email: 'a@b.dk', password: 'correct horse battery' })).status, v).toBe(400);
    }
    vi.resetModules();
    vi.stubEnv('ACCESS_SOURCE', 'local');
    vi.stubEnv('EMAIL_PASSWORD_ENABLED', 'true');
    expect((await loadOptions()).emailAndPassword).toEqual({ enabled: true });
  });

  it('warns at start, without values, about risky combinations', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('BETTER_AUTH_URL', 'https://referat.example');
    vi.stubEnv('ACCESS_SOURCE', 'local');
    useConfig({ providers: [OIDC('fka')], roles: { appRoleMap: { x: 'bruger' } } });
    await loadOptions();
    expect(warnings()).toContain('ACCESS_SOURCE=local in production');
    expect(warnings()).toContain('"roles" section but ACCESS_SOURCE is not claims');
    vi.resetModules();
    vi.mocked(console.warn).mockClear();
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', 'false');
    useConfig({ providers: [OIDC('fka')], roles: { appRoleMap: { x: 'tt-god' } } });
    await loadOptions();
    expect(warnings()).toContain('REQUIRE_ROLE_TO_LOGIN=false');
    expect(warnings()).toMatch(/ACCESS_SOURCE=claims but the config file has an invalid "roles" section/);
    expect(warnings()).not.toMatch(/bruger|tt-god|EMAIL_PASSWORD_ENABLED/);
  });

  it('claims mode: a session ends with the role snapshot (expiresIn = updateAge = ROLE_CLAIMS_MAX_SECONDS, default 8 h, never refreshed)', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    expect((await loadOptions()).session).toEqual({ expiresIn: 28_800, updateAge: 28_800, disableSessionRefresh: true });
    vi.resetModules();
    vi.stubEnv('ROLE_CLAIMS_MAX_SECONDS', '3600');
    expect((await loadOptions()).session).toEqual({ expiresIn: 3600, updateAge: 3600, disableSessionRefresh: true });
  });

  it.each(['local', 'rollekatalog', 'rolekatalog'])('leaves the session default alone with ACCESS_SOURCE=%s (an invalid one does not crash start)', async (mode) => {
    vi.stubEnv('ACCESS_SOURCE', mode);
    expect((await loadOptions()).session).toBeUndefined();
  });
});

describe('Microsoft login and the Teams / Graph integration', () => {
  const TENANT = '11111111-2222-3333-4444-555555555555';
  beforeEach(() => {
    vi.stubEnv('EMAIL_PASSWORD_ENABLED', 'false');
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'client-secret');
    vi.stubEnv('MICROSOFT_TENANT_ID', TENANT);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const microsoft = async () => (await loadOptions()).socialProviders.microsoft;

  // Some tenants have not granted admin consent for the *.Read.All scopes, and Entra answers "Need admin approval"
  // to any authorize request that names them, so requesting them unconditionally locks every Microsoft user out.
  it('keeps the legacy MICROSOFT_* variables working, and requests no Graph scope, User.Read or offline_access while Teams is disabled', async () => {
    expect(await microsoft()).toMatchObject({ clientId: 'client-id', clientSecret: 'client-secret', tenantId: TENANT, scope: ['openid', 'profile', 'email'] });
  });

  it('requests the Graph scopes once Teams is enabled (with User.Read and offline_access for the refresh token)', async () => {
    vi.stubEnv('TEAMS_GRAPH_ENABLED', 'true');
    expect((await microsoft()).scope).toEqual(['openid', 'profile', 'email', 'User.Read', 'offline_access',
      'OnlineMeetings.ReadWrite', 'OnlineMeetingTranscript.Read.All', 'OnlineMeetingRecording.Read.All', 'Files.ReadWrite']);
  });

  it('leaves the recording and files scopes out in transcript-only mode without recording deletion', async () => {
    vi.stubEnv('TEAMS_GRAPH_ENABLED', 'true');
    vi.stubEnv('TEAMS_ARTIFACT_MODE', 'transcript-only');
    vi.stubEnv('TEAMS_DELETE_RECORDING', 'false');
    expect((await microsoft()).scope).toEqual(['openid', 'profile', 'email', 'User.Read', 'offline_access', 'OnlineMeetings.ReadWrite', 'OnlineMeetingTranscript.Read.All']);
  });

  it('keeps the stored name and e-mail in step with Entra for one named tenant only', async () => {
    expect((await microsoft()).overrideUserInfoOnSignIn).toBe(true);
    vi.resetModules();
    vi.stubEnv('MICROSOFT_TENANT_ID', 'organizations');
    expect((await microsoft()).overrideUserInfoOnSignIn).toBeUndefined();
  });

  it('wires the stored-user overrides into the provider\'s own getUserInfo (better-auth never calls mapProfileToUser then)', async () => {
    const m = await microsoft();
    const claims = { iss: `https://login.microsoftonline.com/${TENANT}/v2.0`, aud: 'client-id', tid: TENANT, sub: 'oid-1', email: 'a@k.dk' };
    const idToken = `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    // The mocked db is `{}`: the lookup fails, which entraUserInfoOverrides answers with {} (better-auth's behaviour).
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await m.getUserInfo({ idToken })).user).toMatchObject({ id: 'oid-1', email: 'a@k.dk' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not check the Entra user info'), expect.anything());
  });
});
