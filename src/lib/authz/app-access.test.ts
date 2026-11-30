import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('./principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));

import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { recordAuthzDenied } from '@/lib/audit/authz-denied';
import { FAKE_SESSION, makePrincipal } from '@/test/helpers';
import { resolvePrincipal } from './principal';
import { requireAppAccess } from './app-access';

const mockGetSession = vi.mocked(auth.api.getSession);
const mockResolve = vi.mocked(resolvePrincipal);
const mockDenied = vi.mocked(recordAuthzDenied);
const status = async () => {
  const res = await requireAppAccess();
  return res instanceof NextResponse ? res.status : 200;
};

beforeEach(() => {
  mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(makePrincipal());
  mockDenied.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('requireAppAccess', () => {
  it('answers 401 without a session and never resolves the principal', async () => {
    mockGetSession.mockResolvedValue(null as never);
    expect(await status()).toBe(401);
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it('returns the session and live principal; the implicit baseline user passes while the flag is off', async () => {
    const principal = makePrincipal({ roles: [], source: 'baseline' });
    mockResolve.mockResolvedValue(principal);
    expect(await requireAppAccess()).toEqual({ session: FAKE_SESSION, principal });
    expect(mockResolve).toHaveBeenCalledWith('user-123');
    expect(mockDenied).not.toHaveBeenCalled();
  });

  it.each([
    ['a disabled user', {}, makePrincipal({ disabled: true, roles: [], capabilities: [] }), 'disabled'],
    ['a role-less user under REQUIRE_ROLE_TO_LOGIN=true', { REQUIRE_ROLE_TO_LOGIN: 'true' }, makePrincipal({ roles: [] }), 'no_role'],
    ['a role-less user in claims mode by default', { ACCESS_SOURCE: 'claims' }, makePrincipal({ roles: [] }), 'no_role'],
  ])('refuses %s with 403 and records the denial', async (_l, env, principal, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    mockResolve.mockResolvedValue(principal);
    expect(await status()).toBe(403);
    expect(mockDenied).toHaveBeenCalledWith({ actorUserId: 'user-123', required: 'login', reason });
  });

  it('lets a mapped claims user in, and an explicit REQUIRE_ROLE_TO_LOGIN=false opens claims mode again', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    mockResolve.mockResolvedValue(makePrincipal({ roles: ['bruger'], source: 'claims' }));
    expect(await status()).toBe(200);
    vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', 'false');
    mockResolve.mockResolvedValue(makePrincipal({ roles: [], source: 'baseline' }));
    expect(await status()).toBe(200);
  });

  it.each([
    ['a failing lookup', Object.assign(new Error('SECRET transcript text from user@example.com'), { code: 'ECONNRESET' }), 'name=Error'],
    ['a ConfigError', Object.assign(new Error('ACCESS_SOURCE must be "local"'), { name: 'ConfigError' }), 'name=ConfigError'],
  ])('fails closed with 503 on %s, logging content-free', async (_l, err, expected) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockResolve.mockRejectedValue(err);
    const res = (await requireAppAccess()) as NextResponse;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Adgangskontrol er midlertidigt utilgængelig' });
    expect(mockDenied).not.toHaveBeenCalled();
    const logged = spy.mock.calls.flat().join(' ');
    expect(logged).toContain(expected);
    for (const secret of ['SECRET', 'user@example.com', 'user-123', 'ACCESS_SOURCE']) expect(logged).not.toContain(secret);
  });
});
