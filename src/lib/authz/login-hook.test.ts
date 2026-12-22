import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: {} }));
// A configured SAML provider 'kommune' next to the ones the env below configures.
vi.mock('@/lib/auth/providers', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/providers')>();
  return { ...real, enabledAuthProviders: () => [...real.enabledAuthProviders(), { id: 'kommune' } as never] };
});
const capture = vi.fn();
const captureAttrs = vi.fn();
const bootstrap = vi.fn();
const match = vi.fn();
const applyClaims = vi.fn();
const clearClaims = vi.fn();
const accountQuery = vi.fn();
vi.mock('./identity', () => ({
  captureExternalIdentity: (...a: unknown[]) => capture(...a),
  captureIdentityFromAttributes: (...a: unknown[]) => captureAttrs(...a),
}));
vi.mock('./claims-roles', () => ({
  applyClaimsLoginSafely: (...a: unknown[]) => applyClaims(...a),
  clearClaimsRoles: (...a: unknown[]) => clearClaims(...a),
}));
vi.mock('./pg-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pg-runner')>()),
  defaultRunner: () => ({ query: (...a: unknown[]) => accountQuery(...a) }),
}));
vi.mock('./bootstrap', () => ({ maybeBootstrapAdmin: (...a: unknown[]) => bootstrap(...a) }));
vi.mock('./directory-match', () => ({ matchDirectoryUser: (...a: unknown[]) => match(...a) }));
const recordEvent = vi.fn();
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordEvent: (...a: unknown[]) => recordEvent(...a),
}));

import {
  allowLoginFailureEvent,
  auditAuthFailure,
  auditLogin,
  authMethodOf,
  classifyAuthFailure,
  emailHmac,
  LOGIN_FAILURE_GLOBAL_LIMIT_PER_MINUTE,
  LOGIN_FAILURE_LIMIT_PER_MINUTE,
  resetLoginFailureThrottles,
  runLoginHooks,
  runSamlLoginHooks,
} from './login-hook';
import { clearLoginClaimsStash, stashLoginClaims } from './claims-stash';
import { validateEvent } from '@/lib/audit/record';

const ID = { userId: 'u1', providerId: 'oidc', subject: 's', claims: { sub: 's', email: 'secret@example.dk' } };
const SECRET = 'x'.repeat(40);
const errorsLogged = () => JSON.stringify(vi.mocked(console.error).mock.calls);

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'local');
  vi.stubEnv('BETTER_AUTH_SECRET', SECRET);
  // Configured sign-in providers: the only provider ids the audit log will record.
  vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-id');
  vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-secret');
  vi.stubEnv('OIDC_CLIENT_ID', 'oidc-id');
  vi.stubEnv('OIDC_CLIENT_SECRET', 'oidc-secret');
  vi.stubEnv('OIDC_DISCOVERY_URL', 'https://idp.example/.well-known/openid-configuration');
  vi.stubEnv('OIDC_PROVIDER_ID', 'keycloak');
  capture.mockReset().mockResolvedValue([ID]);
  captureAttrs.mockReset().mockResolvedValue(ID);
  applyClaims.mockReset().mockResolvedValue(undefined);
  clearClaims.mockReset().mockResolvedValue(undefined);
  accountQuery.mockReset().mockResolvedValue({ rows: [] });
  clearLoginClaimsStash();
  bootstrap.mockReset().mockResolvedValue({ granted: false, reason: 'no_allowlist' });
  match.mockReset().mockResolvedValue({ status: 'linked' });
  recordEvent.mockReset().mockResolvedValue({ status: 'stored' });
  resetLoginFailureThrottles();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runLoginHooks', () => {
  it('local mode: captures, bootstraps, matches nothing, then scrubs the tokens', async () => {
    const order: string[] = [];
    capture.mockImplementation(async () => (order.push('capture'), [ID]));
    accountQuery.mockImplementation(async () => (order.push('scrub'), { rows: [] }));
    await runLoginHooks('u1', { path: '/oauth2/callback/:providerId', params: { providerId: 'keycloak' } });
    expect(order).toEqual(['capture', 'scrub']);
    expect(bootstrap).toHaveBeenCalledWith('u1');
    for (const fn of [match, applyClaims, clearClaims]) expect(fn).not.toHaveBeenCalled();
  });

  it('rollekatalog mode matches every captured identity, after the capture', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    const order: string[] = [];
    capture.mockImplementation(async () => (order.push('capture'), [ID]));
    match.mockImplementation(async () => (order.push('match'), { status: 'linked' }));
    await runLoginHooks('u1');
    expect(order).toEqual(['capture', 'match']);
    expect(match).toHaveBeenCalledWith(ID);
    expect(applyClaims).not.toHaveBeenCalled();
    expect(clearClaims).not.toHaveBeenCalled();
  });

  it('never throws: every failing step is logged as a label and class only, and the scrub still runs', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    capture.mockRejectedValue(new Error('db down: secret@example.dk'));
    bootstrap.mockRejectedValue(Object.assign(new TypeError('x secret@example.dk'), { code: '08006' }));
    accountQuery.mockRejectedValue(new Error('secret-value'));
    await expect(runLoginHooks('u1')).resolves.toBeUndefined();
    expect(accountQuery).toHaveBeenCalledTimes(1);
    expect(errorsLogged()).toContain('capture_identity');
    expect(errorsLogged()).toContain('TypeError/08006');
    expect(errorsLogged()).toContain('scrub_tokens');
    expect(errorsLogged()).not.toMatch(/secret@example\.dk|secret-value/);

    capture.mockResolvedValue([ID]);
    match.mockRejectedValue(new Error('boom'));
    await expect(runLoginHooks('u1')).resolves.toBeUndefined();
    expect(errorsLogged()).toContain('match_directory_user');
  });

  it('an invalid ACCESS_SOURCE is logged by class and skips the mode step', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rolekatalog');
    await expect(runLoginHooks('u1')).resolves.toBeUndefined();
    expect(bootstrap).toHaveBeenCalled(); // bootstrap itself fails closed on the same ConfigError
    expect(match).not.toHaveBeenCalled();
    expect(errorsLogged()).toContain('access_source (ConfigError)');
    expect(errorsLogged()).not.toContain('rolekatalog');
  });
});

const apiError = (statusCode: number) => Object.assign(new Error('boom'), { statusCode });
const passwordCtx = (returned: unknown, email: unknown = 'Secret.Person@Example.dk', ip = '203.0.113.7') => ({
  path: '/sign-in/email',
  body: { email, password: 'hunter2-secret' },
  headers: new Headers({ 'x-forwarded-for': ip, 'user-agent': 'UA/1' }),
  context: { returned, responseHeaders: undefined },
});
const oauthCtx = (path: string, params: Record<string, string>, location: string | null, ip = '203.0.113.7') => ({
  path,
  params,
  headers: new Headers({ 'x-forwarded-for': ip }),
  context: { returned: apiError(302), responseHeaders: location ? new Headers({ location }) : new Headers() },
});

describe('authMethodOf', () => {
  it.each([
    [{ path: '/sign-in/email' }, 'password', 'password'],
    [{ path: '/sign-up/email' }, 'password', 'password'],
    [{ path: '/oauth2/callback/:providerId', params: { providerId: 'keycloak' } }, 'oidc', 'keycloak'],
    [{ path: '/callback/:id', params: { id: 'microsoft' } }, 'microsoft', 'microsoft'],
    // Only configured provider ids are recorded: anything else from the URL is unknown.
    [{ path: '/callback/:id', params: { id: 'github' } }, 'unknown', 'unknown'],
    [{ path: '/oauth2/callback/:providerId', params: { providerId: 'oidc' } }, 'oidc', 'unknown'],
    [{ path: '/oauth2/callback/:providerId', params: { providerId: 'a provider name' } }, 'oidc', 'unknown'],
    [{ path: '/verify-email' }, 'unknown', 'unknown'],
    [null, 'unknown', 'unknown'],
  ])('%j => %s / %s', (ctx, method, provider) => {
    expect(authMethodOf(ctx)).toEqual({ method, provider });
  });

  it('a disabled Microsoft provider is not recorded either', () => {
    vi.stubEnv('MICROSOFT_ENABLED', 'false');
    expect(authMethodOf({ path: '/callback/:id', params: { id: 'microsoft' } })).toEqual({ method: 'unknown', provider: 'unknown' });
  });
});

describe('auditLogin', () => {
  const session = { userId: 'u1', token: 'session-token-secret', ipAddress: '198.51.100.4', userAgent: 'UA/9' };

  it('records one valid auth.login with method/provider and the session ip/ua, never the token', async () => {
    await auditLogin(session, { path: '/oauth2/callback/:providerId', params: { providerId: 'keycloak' } });
    await auditLogin(session, null);
    const [[event, opts], [unknown]] = recordEvent.mock.calls;
    expect(event).toEqual({ type: 'auth.login', actorUserId: 'u1', details: { method: 'oidc', provider: 'keycloak' } });
    expect(validateEvent(event).ok).toBe(true);
    expect(opts.context).toMatchObject({ ip: '198.51.100.4', userAgent: 'UA/9' });
    expect(unknown.details).toEqual({ method: 'unknown', provider: 'unknown' });
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain('session-token-secret');
  });

  it('resolves when the audit write rejects or throws, and does not wait for a hung one', async () => {
    recordEvent.mockRejectedValueOnce(new Error('db down: secret@example.dk')).mockImplementationOnce(() => {
      throw new Error('sync boom');
    });
    await expect(auditLogin(session, null)).resolves.toBeUndefined();
    await expect(auditLogin(session, null)).resolves.toBeUndefined();
    expect(errorsLogged()).not.toContain('secret@example.dk');

    vi.useFakeTimers();
    recordEvent.mockReturnValue(new Promise(() => {}));
    const done = vi.fn();
    const p = auditLogin(session, null).then(done);
    await vi.advanceTimersByTimeAsync(1500);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    await p;
    expect(done).toHaveBeenCalled();
  });
});

describe('emailHmac', () => {
  it('is the first 16 hex chars of HMAC-SHA256 over the trimmed lower-cased email; null without secret or email', () => {
    const expected = createHmac('sha256', SECRET).update('secret.person@example.dk').digest('hex').slice(0, 16);
    expect(emailHmac('  Secret.Person@Example.dk ')).toBe(expected);
    for (const v of [undefined, '', 42]) expect(emailHmac(v)).toBeNull();
    vi.stubEnv('BETTER_AUTH_SECRET', '');
    expect(emailHmac('a@b.dk')).toBeNull();
  });
});

describe('classifyAuthFailure', () => {
  it('a rejected password sign-in carries an emailHmac, never the email', () => {
    const f = classifyAuthFailure(passwordCtx(apiError(401)));
    expect(f).toEqual({ reason: 'invalid_credentials', method: 'password', provider: 'password', emailHmac: emailHmac('secret.person@example.dk') });
    expect(JSON.stringify(f)).not.toMatch(/secret\.person|example\.dk|hunter2/i);
    expect(classifyAuthFailure(passwordCtx(apiError(401), null))).not.toHaveProperty('emailHmac');
  });

  it.each([
    [passwordCtx(apiError(429)), 'rate_limited'],
    [passwordCtx(apiError(400)), 'unknown'],
    [oauthCtx('/oauth2/callback/:providerId', { providerId: 'keycloak' }, 'http://localhost:3004/?error=unable_to_create_session'), 'oauth_error'],
    [oauthCtx('/callback/:id', { id: 'microsoft' }, '/?error=account_not_linked'), 'account_not_linked'],
  ])('classifies %# as %s', (ctx, reason) => {
    expect(classifyAuthFailure(ctx)?.reason).toBe(reason);
  });

  it.each([
    ['a successful sign-in', passwordCtx({ token: 't', user: {} })],
    ['an unrelated path', { ...passwordCtx(apiError(401)), path: '/get-session' }],
    ['a successful OAuth redirect', oauthCtx('/callback/:id', { id: 'microsoft' }, 'http://localhost:3004/dashboard')],
    ['an OAuth callback without location', oauthCtx('/callback/:id', { id: 'microsoft' }, null)],
    ['no context', null],
  ])('is null for %s', (_n, ctx) => {
    expect(classifyAuthFailure(ctx)).toBeNull();
  });
});

describe('auditAuthFailure', () => {
  it('records one valid auth.login_failed without actor or email, with the request ip', async () => {
    await auditAuthFailure(passwordCtx(apiError(401), 'Secret.Person@Example.dk', '203.0.113.20'));
    expect(recordEvent).toHaveBeenCalledTimes(1);
    const [event, opts] = recordEvent.mock.calls[0];
    expect(event.actorUserId).toBeUndefined();
    expect(event.details).toMatchObject({ reason: 'invalid_credentials', method: 'password', provider: 'password' });
    expect(validateEvent(event).ok).toBe(true);
    expect(opts.context).toMatchObject({ ip: '203.0.113.20', userAgent: 'UA/1' });
    expect(JSON.stringify(recordEvent.mock.calls)).not.toMatch(/secret\.person|hunter2|example\.dk/i);
  });

  it('records nothing for success, other paths or no context, and never an unconfigured provider id', async () => {
    await auditAuthFailure(passwordCtx({ ok: true }));
    await auditAuthFailure({ path: '/get-session' });
    await auditAuthFailure(undefined);
    expect(recordEvent).not.toHaveBeenCalled();
    await auditAuthFailure(oauthCtx('/callback/:id', { id: 'Some_Name.Here-0123456789' }, '/?error=x', '203.0.113.22'));
    expect(recordEvent.mock.calls[0][0].details).toEqual({ reason: 'oauth_error', method: 'unknown', provider: 'unknown' });
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain('Some_Name');
  });

  it('caps the rows per IP and minute and counts the excess into summary rows: at 100 dropped, and the rest at the end', async () => {
    vi.useFakeTimers();
    const summaries = () => recordEvent.mock.calls.filter((c) => c[0].details.reason === 'burst_summary').map((c) => c[0].details.droppedCount);
    for (let i = 0; i < LOGIN_FAILURE_LIMIT_PER_MINUTE + 125; i++) await auditAuthFailure(passwordCtx(apiError(401), 'a@b.dk', '203.0.113.30'));
    expect(recordEvent).toHaveBeenCalledTimes(LOGIN_FAILURE_LIMIT_PER_MINUTE + 1);
    expect(summaries()).toEqual([100]);
    await auditAuthFailure(passwordCtx(apiError(401), 'a@b.dk', '203.0.113.31')); // other IPs are unaffected
    expect(recordEvent).toHaveBeenCalledTimes(LOGIN_FAILURE_LIMIT_PER_MINUTE + 2);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(summaries()).toEqual([100, 25]);
    const [event, opts] = recordEvent.mock.calls.at(-1)!;
    expect(event.actorUserId).toBeUndefined();
    expect(opts.context).toMatchObject({ ip: '203.0.113.30' });
    expect(validateEvent(event).ok).toBe(true);
  });

  it('never throws, even when the audit write or the context throws', async () => {
    recordEvent.mockRejectedValueOnce(new Error('db down')).mockImplementationOnce(() => {
      throw new Error('sync');
    });
    await expect(auditAuthFailure(passwordCtx(apiError(401), 'a@b.dk', '203.0.113.40'))).resolves.toBeUndefined();
    await expect(auditAuthFailure(passwordCtx(apiError(401), 'a@b.dk', '203.0.113.41'))).resolves.toBeUndefined();
    await expect(auditAuthFailure({ get path(): string { throw new Error('getter'); } })).resolves.toBeUndefined();
  });

  it('caps ALL addresses together too, with one address-less summary for the global excess', async () => {
    vi.useFakeTimers();
    let stored = 0;
    for (let i = 0; i < LOGIN_FAILURE_LIMIT_PER_MINUTE + 5; i++) if (allowLoginFailureEvent('203.0.113.9')) stored++;
    // Ten failures per address: far below the per-IP cap, but together over the global one.
    for (let ip = 0; ip < 40; ip++) for (let i = 0; i < 10; i++) if (allowLoginFailureEvent(`198.51.100.${ip}`)) stored++;
    expect(stored).toBe(LOGIN_FAILURE_GLOBAL_LIMIT_PER_MINUTE);
    await vi.advanceTimersByTimeAsync(61_000);
    const summaries = recordEvent.mock.calls.filter((c) => c[0].details?.reason === 'burst_summary');
    expect(summaries.find((c) => c[1].context.ip === '203.0.113.9')?.[0].details.droppedCount).toBe(5);
    const global = summaries.filter((c) => c[1].context.ip === null).reduce((n, c) => n + c[0].details.droppedCount, 0);
    expect(global).toBe(60 + 400 - LOGIN_FAILURE_GLOBAL_LIMIT_PER_MINUTE);
  });

  it('buckets a missing ip into one shared per-IP budget', () => {
    const results = Array.from({ length: LOGIN_FAILURE_LIMIT_PER_MINUTE + 1 }, () => allowLoginFailureEvent(null));
    expect(results.filter(Boolean)).toHaveLength(LOGIN_FAILURE_LIMIT_PER_MINUTE);
  });
});

describe('runLoginHooks in claims mode', () => {
  const oidcCtx = { path: '/oauth2/callback/:providerId', params: { providerId: 'keycloak' } };
  const TENANT = '11111111-2222-3333-4444-555555555555';
  const msCtx = { path: '/callback/:id', params: { id: 'microsoft' } };
  beforeEach(() => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('MICROSOFT_TENANT_ID', TENANT);
  });

  it.each([
    ['newer account second', ['acct-old', 'acct-new']],
    ['newer account first', ['acct-new', 'acct-old']],
  ])('applies the claims the mapper handed over for THIS login (%s)', async (_n, ids) => {
    accountQuery.mockResolvedValue({ rows: ids.map((account_id) => ({ account_id })) });
    stashLoginClaims('keycloak', 'acct-new', { roles: ['admin'] });
    await runLoginHooks('u1', oidcCtx);
    expect(accountQuery.mock.calls[0][1]).toEqual(['u1', 'keycloak']);
    expect(applyClaims).toHaveBeenCalledWith({ userId: 'u1', providerId: 'keycloak', claims: { roles: ['admin'] } });
    // The link to the person's Rollekatalog entry (their units) comes first, so the roles land on that row.
    expect(match).toHaveBeenCalledWith(ID);
    expect(match.mock.invocationCallOrder[0]).toBeLessThan(applyClaims.mock.invocationCallOrder[0]);
    expect(clearClaims).not.toHaveBeenCalled();
  });

  it('a failing link is logged by label and the claims are still applied', async () => {
    match.mockRejectedValue(new Error('boom secret@example.dk'));
    accountQuery.mockResolvedValue({ rows: [{ account_id: 'acct-1' }] });
    stashLoginClaims('keycloak', 'acct-1', { roles: ['admin'] });
    await runLoginHooks('u1', oidcCtx);
    expect(errorsLogged()).toContain('match_directory_user');
    expect(errorsLogged()).not.toContain('secret@example.dk');
    expect(applyClaims).toHaveBeenCalledWith({ userId: 'u1', providerId: 'keycloak', claims: { roles: ['admin'] } });
  });

  it('applies "no claims" (which clears) when there is no hand-over: no fallback to a stored id token', async () => {
    accountQuery.mockResolvedValue({ rows: [{ account_id: 'acct-1', id_token: 'tok' }] });
    await runLoginHooks('u1', oidcCtx);
    expect(applyClaims).toHaveBeenCalledWith({ userId: 'u1', providerId: 'keycloak', claims: null });
  });

  it.each([
    ['the configured tenant', TENANT, { roles: ['admin'], tid: TENANT.toUpperCase() }, true],
    ['another tenant', TENANT, { roles: ['admin'], tid: '99999999-2222-3333-4444-555555555555' }, false],
    ['no tenant claim', TENANT, { roles: ['admin'] }, false],
    ['a multi-tenant configuration', 'common', { roles: ['admin'], tid: TENANT }, false],
  ])('Entra: a token from %s keeps its claims only for the one configured tenant', async (_n, tenant, claims, kept) => {
    vi.stubEnv('MICROSOFT_TENANT_ID', tenant);
    accountQuery.mockResolvedValue({ rows: [{ account_id: 'oid-1' }] });
    stashLoginClaims('microsoft', 'oid-1', claims);
    await runLoginHooks('u1', msCtx);
    if (kept) expect(applyClaims).toHaveBeenCalledWith({ userId: 'u1', providerId: 'microsoft', claims });
    else expect(applyClaims).not.toHaveBeenCalledWith(expect.objectContaining({ claims: expect.objectContaining({ roles: ['admin'] }) }));
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/99999999|admin/);
  });

  it.each([
    ['a password sign-in', { path: '/sign-in/email' }],
    ['a sign-up', { path: '/sign-up/email' }],
    ['an unknown route', { path: '/some/other/route' }],
    ['no context at all', undefined],
  ])('clears instead of applying for %s (no IdP claims never inherit an SSO login\'s roles)', async (_n, ctx) => {
    await runLoginHooks('u1', ctx);
    expect(clearClaims).toHaveBeenCalledWith('u1');
    expect(applyClaims).not.toHaveBeenCalled();
  });

  it('a database error while reading the account clears (fail closed) and logs no values', async () => {
    accountQuery.mockRejectedValue(Object.assign(new Error('secret-value'), { code: '08006' }));
    await expect(runLoginHooks('u1', oidcCtx)).resolves.toBeUndefined();
    expect(clearClaims).toHaveBeenCalledWith('u1');
    expect(errorsLogged()).toContain('claims_roles');
    expect(errorsLogged()).not.toContain('secret-value');
  });
});

describe('SAML', () => {
  const acs = (id = 'kommune') => ({ path: '/sso/saml2/sp/acs/:providerId', params: { providerId: id }, headers: new Headers({ 'x-forwarded-for': '203.0.113.50' }) });
  const withLocation = (location: string | null, status = 302) => ({
    ...acs(),
    context: { returned: apiError(status), responseHeaders: location ? new Headers({ location }) : new Headers() },
  });
  const failed = { reason: 'oauth_error', method: 'saml', provider: 'kommune' };

  it('both SAML routes are method saml, only a configured provider id is recorded, and auth.login is valid', async () => {
    expect(authMethodOf({ path: '/sso/saml2/callback/:providerId', params: { providerId: 'kommune' } })).toEqual({ method: 'saml', provider: 'kommune' });
    expect(authMethodOf(acs('attacker-chosen'))).toEqual({ method: 'saml', provider: 'unknown' });
    await auditLogin({ userId: 'u1' }, acs());
    expect(recordEvent.mock.calls[0][0].details).toEqual({ method: 'saml', provider: 'kommune' });
    expect(validateEvent(recordEvent.mock.calls[0][0]).ok).toBe(true);
  });

  it('runLoginHooks leaves a SAML login alone: its attributes arrive through runSamlLoginHooks', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    await runLoginHooks('u1', acs());
    for (const fn of [capture, bootstrap, clearClaims, applyClaims]) expect(fn).not.toHaveBeenCalled();
  });

  it('classifies an error redirect or a thrown 4xx, and records it without assertion content', async () => {
    expect(classifyAuthFailure(withLocation('http://localhost:3004/?error=invalid_saml_response'))).toEqual(failed);
    expect(classifyAuthFailure(withLocation('/?error=account_not_linked'))?.reason).toBe('account_not_linked');
    expect(classifyAuthFailure(withLocation(null, 400))).toEqual(failed);
    expect(classifyAuthFailure(withLocation('/dashboard'))).toBeNull();
    expect(classifyAuthFailure(withLocation(null, 302))).toBeNull();
    await auditAuthFailure({ ...withLocation('/?error=bad'), body: { SAMLResponse: 'PHNhbWw+c2VjcmV0LXZhbHVlPC9zYW1sPg==' } });
    expect(recordEvent.mock.calls[0][0].details).toEqual(failed);
    expect(JSON.stringify(recordEvent.mock.calls)).not.toContain('PHNhbWw');
  });
});

describe('runSamlLoginHooks', () => {
  const attrs = { id: 'ola01', email: 'ola@k.dk', roles: ['admin'] };

  it('claims mode: captures the identity, bootstraps, links it to its Rollekatalog entry, then applies the attributes as claims', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    const order: string[] = [];
    captureAttrs.mockImplementation(async () => (order.push('capture'), ID));
    bootstrap.mockImplementation(async () => (order.push('bootstrap'), { granted: false, reason: 'no_qualifying_identity' }));
    match.mockImplementation(async () => (order.push('match'), { status: 'skipped' }));
    applyClaims.mockImplementation(async () => void order.push('claims'));
    await runSamlLoginHooks('u1', 'kommune', attrs);
    expect(order).toEqual(['capture', 'bootstrap', 'match', 'claims']);
    expect(captureAttrs).toHaveBeenCalledWith('u1', 'kommune', attrs);
    expect(match).toHaveBeenCalledWith(ID);
    expect(applyClaims).toHaveBeenCalledWith({ userId: 'u1', providerId: 'kommune', claims: attrs });
  });

  it('rollekatalog mode matches the captured identity; local mode only snapshots', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    await runSamlLoginHooks('u1', 'kommune', attrs);
    expect(match).toHaveBeenCalledWith(ID);
    vi.stubEnv('ACCESS_SOURCE', 'local');
    await runSamlLoginHooks('u1', 'kommune', attrs);
    expect(match).toHaveBeenCalledTimes(1);
    expect(applyClaims).not.toHaveBeenCalled();
  });

  it('never throws, keeps going after a failed step and logs no attribute values', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    bootstrap.mockRejectedValue(new Error('boom ola@k.dk'));
    await expect(runSamlLoginHooks('u1', 'kommune', attrs)).resolves.toBeUndefined();
    expect(applyClaims).toHaveBeenCalled();
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    match.mockRejectedValue(new Error('boom2 ola@k.dk'));
    await expect(runSamlLoginHooks('u1', 'kommune', attrs)).resolves.toBeUndefined();
    captureAttrs.mockRejectedValue(new Error('boom ola@k.dk'));
    vi.stubEnv('ACCESS_SOURCE', 'bogus');
    await expect(runSamlLoginHooks('u1', 'kommune', attrs)).resolves.toBeUndefined();
    expect(errorsLogged()).toContain('bootstrap_admin');
    expect(errorsLogged()).toContain('match_directory_user');
    expect(errorsLogged()).not.toContain('ola@k.dk');
  });
});
