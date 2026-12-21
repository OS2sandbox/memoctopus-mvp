import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/authz/access-admin', () => ({ listAppUsersWithRoles: vi.fn() }));

import { GET } from './route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { listAppUsersWithRoles } from '@/lib/authz/access-admin';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, makeJsonReq, NO_PARAMS, makePrincipal } from '@/test/helpers';

const mockList = vi.mocked(listAppUsersWithRoles);
const get = (qs = '') => GET(makeJsonReq(`http://localhost/api/admin/access/users${qs}`, 'GET'), NO_PARAMS);

beforeEach(() => {
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(FAKE_SESSION as never);
  vi.mocked(resolvePrincipal).mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  mockList.mockReset().mockResolvedValue({ users: [], truncated: true });
});

describe('GET /api/admin/access/users (access.manage)', () => {
  it('403 without access.manage, even for a log reader', async () => {
    vi.mocked(resolvePrincipal).mockResolvedValue(makePrincipal({ capabilities: ['template.use', 'audit.read'] }));
    expect((await get()).status).toBe(403);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('passes validated q and limit through and returns users and truncated', async () => {
    expect(await (await get('?q=anna&limit=10')).json()).toEqual({ users: [], truncated: true });
    expect(mockList).toHaveBeenCalledWith({ q: 'anna', limit: 10 });
  });

  it.each(['?limit=0', '?limit=501', '?limit=abc', '?foo=1', `?q=${'x'.repeat(101)}`])('400 for %s', async (qs) => {
    expect((await get(qs)).status).toBe(400);
    expect(mockList).not.toHaveBeenCalled();
  });
});
