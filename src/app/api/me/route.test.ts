import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));

import { GET } from './route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { makeJsonReq, NO_PARAMS, makePrincipal } from '@/test/helpers';

const mockResolve = vi.mocked(resolvePrincipal);
const me = async () => (await GET(makeJsonReq('http://localhost/api/me', 'GET'), NO_PARAMS)).json();
const SESSION = {
  user: { id: 'user-123', name: 'Anna', email: 'anna@example.dk', image: null, emailVerified: true },
  session: { id: 's1', token: 'secret-session-token', ipAddress: '1.2.3.4' },
};

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'local');
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(SESSION as never);
  mockResolve.mockReset().mockResolvedValue(makePrincipal());
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/me', () => {
  it('403 for a disabled user', async () => {
    mockResolve.mockResolvedValue(makePrincipal({ disabled: true, capabilities: [], roles: [] }));
    expect((await GET(makeJsonReq('http://localhost/api/me', 'GET'), NO_PARAMS)).status).toBe(403);
  });

  it('returns roles and capabilities from the live principal and whitelisted user fields only', async () => {
    mockResolve.mockResolvedValue(
      makePrincipal({ roles: ['bruger', 'bygger'], capabilities: ['template.use', 'template.manage'] }),
    );
    const json = await me();
    expect(json).toEqual({
      user: { id: 'user-123', name: 'Anna', email: 'anna@example.dk' },
      roles: ['bruger', 'bygger'],
      capabilities: ['template.use', 'template.manage'],
      source: 'local',
      readOnly: false,
      requireRoleToLogin: false,
    });
    expect(JSON.stringify(json)).not.toMatch(/secret-session-token|1\.2\.3\.4/);
  });

  it.each([
    [{ ACCESS_SOURCE: 'rollekatalog' }, { source: 'rollekatalog', readOnly: true }],
    [{ ACCESS_SOURCE: 'claims' }, { source: 'claims', readOnly: true, requireRoleToLogin: true }],
    [{ ACCESS_LOCAL_ADMIN: 'false' }, { source: 'local', readOnly: true }],
    [{ REQUIRE_ROLE_TO_LOGIN: 'true' }, { requireRoleToLogin: true }],
  ])('env %j reports %j', async (env, expected) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    expect(await me()).toMatchObject(expected);
  });
});
