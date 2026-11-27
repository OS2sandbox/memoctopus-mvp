import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/authz/access-admin', () => ({ grantRole: vi.fn(), revokeAssignment: vi.fn() }));

// One file for the collection (grant) and one assignment (revoke).
import { POST } from './route';
import { DELETE } from './[id]/route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { grantRole, revokeAssignment } from '@/lib/authz/access-admin';
import { ConflictError, NotFoundError, ReadOnlyModeError, ValidationError } from '@/lib/authz/access-errors';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, makeJsonReq, NO_PARAMS, makePrincipal } from '@/test/helpers';

const mockGrant = vi.mocked(grantRole);
const post = (body?: unknown) => POST(makeJsonReq('http://localhost/api/admin/access/assignments', 'POST', body), NO_PARAMS);
const OK = { appUserId: 'u', roleKey: 'bruger' };
const mockRevoke = vi.mocked(revokeAssignment);
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const del = (id: string = ID) =>
  DELETE(makeJsonReq(`http://localhost/api/admin/access/assignments/${id}`, 'DELETE'), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(FAKE_SESSION as never);
  vi.mocked(resolvePrincipal).mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  mockGrant.mockReset().mockResolvedValue({ id: 'a1' } as never);
  mockRevoke.mockReset().mockResolvedValue(undefined);
});

describe('POST /api/admin/access/assignments (access.manage)', () => {
  it('403 without access.manage on grant and revoke, and nothing changes', async () => {
    vi.mocked(resolvePrincipal).mockResolvedValue(makePrincipal());
    expect((await post(OK)).status).toBe(403);
    expect((await del()).status).toBe(403);
    expect(mockGrant).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('201 with the acting admin id and coerced dates', async () => {
    const res = await post({ appUserId: 'app-1', roleKey: 'bygger', startDate: '2026-01-01', stopDate: null });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ assignment: { id: 'a1' } });
    expect(mockGrant).toHaveBeenCalledWith({
      appUserId: 'app-1',
      roleKey: 'bygger',
      startDate: new Date('2026-01-01'),
      stopDate: null,
      actorUserId: FAKE_SESSION.user.id,
    });
  });

  it.each([
    ['unknown role', { appUserId: 'u', roleKey: 'tt-god' }],
    ['empty user', { appUserId: '', roleKey: 'bruger' }],
    ['an org unit (no role is tied to org units)', { ...OK, scopeOrgUnitUuid: null }],
    ['numeric date', { ...OK, startDate: 12345 }],
    ['free-text date', { ...OK, startDate: 'next tuesday' }],
    ['array body', [1]],
  ])('400 for %s, without echoing input', async (_n, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain('next tuesday');
    expect(mockGrant).not.toHaveBeenCalled();
  });

  it('400 for invalid JSON', async () => {
    const res = await POST(new Request('http://localhost/x', { method: 'POST', body: '{nope' }) as never, NO_PARAMS);
    expect((await res.json()).code).toBe('invalid_json');
  });

  it.each([
    [new ReadOnlyModeError(), 409, 'read_only'],
    [new ValidationError('Slutdato skal ligge efter startdato', 'invalid_date_range'), 400, 'invalid_date_range'],
    [new NotFoundError('Brugeren findes ikke', 'user_not_found'), 404, 'user_not_found'],
    [new ConflictError('Rollen er allerede tildelt', 'already_assigned'), 409, 'already_assigned'],
  ])('maps the service error %s to %i', async (err, status, code) => {
    mockGrant.mockRejectedValue(err);
    const res = await post(OK);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: err.message, code });
  });

  it('500 (JSON) for an unexpected error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGrant.mockRejectedValue(new Error('boom'));
    const res = await post(OK);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('DELETE /api/admin/access/assignments/[id] (access.manage)', () => {
  it('revokes with the acting admin id; 400 for a malformed id', async () => {
    expect(await (await del()).json()).toEqual({ ok: true });
    expect(mockRevoke).toHaveBeenCalledWith(ID, FAKE_SESSION.user.id);
    expect((await del('not-a-uuid')).status).toBe(400);
    expect(mockRevoke).toHaveBeenCalledTimes(1);
  });

  it('409 last_administrator from the service', async () => {
    mockRevoke.mockRejectedValue(new ConflictError('Den sidste administrator kan ikke fjernes', 'last_administrator'));
    const res = await del();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('last_administrator');
  });
});
