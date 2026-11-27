import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('./principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));

import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { recordAuthzDenied } from '@/lib/audit/authz-denied';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, makeJsonReq, NO_PARAMS, makePrincipal } from '@/test/helpers';
import { resolvePrincipal } from './principal';
import {
  getPrincipalForServerComponent,
  requireCapability,
  withAuthz,
} from './guard';

const mockGetSession = vi.mocked(auth.api.getSession);
const mockResolve = vi.mocked(resolvePrincipal);
const mockDenied = vi.mocked(recordAuthzDenied);

const req = () => makeJsonReq('http://localhost/api/x', 'GET');
const ok = async () => NextResponse.json({ ok: true });

beforeEach(() => {
  mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  mockDenied.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe('withAuthz', () => {
  it('401 when there is no session, without resolving a principal', async () => {
    mockGetSession.mockResolvedValue(null as never);
    const res = await withAuthz('t', 'access.manage', ok)(req(), NO_PARAMS);
    expect(res.status).toBe(401);
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it.each([
    ['a disabled principal', {}, makePrincipal({ disabled: true }), 'disabled'],
    ['a role-less principal under REQUIRE_ROLE_TO_LOGIN=true', { REQUIRE_ROLE_TO_LOGIN: 'true' }, makePrincipal({ roles: [], capabilities: [] }), 'no_role'],
  ])('403 for %s even with a null capability, and records the denial', async (_l, env, principal, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    mockResolve.mockResolvedValue(principal);
    const handler = vi.fn(ok);
    const res = await withAuthz('t', null, handler)(req(), NO_PARAMS);
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(mockDenied).toHaveBeenCalledWith(expect.objectContaining({ reason, required: 'login', actorUserId: 'user-123' }));
  });

  it('a role-less or plain principal passes a null capability while REQUIRE_ROLE_TO_LOGIN is off', async () => {
    mockResolve.mockResolvedValue(makePrincipal({ roles: [], capabilities: [] }));
    expect((await withAuthz('t', null, ok)(req(), NO_PARAMS)).status).toBe(200);
  });

  it('403 when the capability is missing, records the denial and does not call the handler', async () => {
    mockResolve.mockResolvedValue(makePrincipal());
    const handler = vi.fn(ok);
    const res = await withAuthz('t', 'access.manage', handler)(req(), NO_PARAMS);
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    // The request goes along, so the denial is stored with ip and user agent.
    expect(mockDenied).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: 'user-123', required: 'access.manage', reason: 'missing_capability', req: expect.objectContaining({ headers: expect.anything() }),
    }));
  });

  it('calls the handler with session, principal and the awaited route params on success', async () => {
    const handler = vi.fn(ok);
    const res = await withAuthz<{ id: string }>('t', 'access.manage', handler)(req(), { params: Promise.resolve({ id: 'abc' }) });
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledWith(expect.anything(), { session: FAKE_SESSION, principal: FAKE_PRINCIPAL_ADMIN, params: { id: 'abc' } });
    expect(mockDenied).not.toHaveBeenCalled();
  });

  it.each([
    ['500 for a failing lookup', new Error('db down'), 500],
    ['503 for an invalid ACCESS_SOURCE (ConfigError)', Object.assign(new Error('x'), { name: 'ConfigError' }), 503],
  ])('a throwing resolvePrincipal is never an implicit allow: %s', async (_l, err, status) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockResolve.mockRejectedValue(err);
    const handler = vi.fn(ok);
    const res = await withAuthz('t', 'access.manage', handler)(req(), NO_PARAMS);
    expect(res.status).toBe(status);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('requireCapability', () => {
  it('null when held; 403 plus an id-only denial event when missing or disabled', () => {
    expect(requireCapability(FAKE_PRINCIPAL_ADMIN, 'sync.run')).toBeNull();
    expect(mockDenied).not.toHaveBeenCalled();
    expect(requireCapability(makePrincipal(), 'sync.run', { type: 'org_unit', id: 'u1' })?.status).toBe(403);
    expect(mockDenied).toHaveBeenCalledWith(expect.objectContaining({ required: 'sync.run', entityType: 'org_unit', entityId: 'u1' }));
    expect(requireCapability({ ...FAKE_PRINCIPAL_ADMIN, disabled: true }, 'sync.run')?.status).toBe(403);
    expect(mockDenied).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'disabled' }));
  });
});

it('getPrincipalForServerComponent: null when unauthenticated, else the live principal', async () => {
  expect(await getPrincipalForServerComponent()).toBe(FAKE_PRINCIPAL_ADMIN);
  expect(mockResolve).toHaveBeenCalledWith('user-123');
  mockGetSession.mockResolvedValue(null as never);
  expect(await getPrincipalForServerComponent()).toBeNull();
});

it('the route type requires the Next route context (next build rejects an optional one)', () => {
  const handler = withAuthz('t', null, ok);
  // @ts-expect-error type-level only (tsc checks it): the 2nd argument must be mandatory
  void (() => handler(req()));
});
