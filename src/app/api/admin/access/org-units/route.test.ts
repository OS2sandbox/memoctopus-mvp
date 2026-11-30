import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/authz/access-admin', () => ({
  listOrgUnits: vi.fn(),
  createOrgUnit: vi.fn(),
  updateOrgUnit: vi.fn(),
  deleteOrgUnit: vi.fn(),
  listOrgUnitMembers: vi.fn(),
  setOrgUnitMembers: vi.fn(),
}));

// One file for the three org-unit route modules: the collection, one unit, and its members.
import * as units from './route';
import * as unit from './[uuid]/route';
import * as members from './[uuid]/members/route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import * as svc from '@/lib/authz/access-admin';
import { ConflictError, NotFoundError } from '@/lib/authz/access-errors';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, makeJsonReq, makePrincipal, NO_PARAMS } from '@/test/helpers';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const VIEW = { uuid: U1, name: 'Kommune', parentUuid: null, source: 'local', memberCount: 0 };
const MEMBERS = [{ directoryUserUuid: null, appUserId: 'a1', name: 'Anna', email: 'anna@example.dk' }];
const BASE = 'http://localhost/api/admin/access/org-units';
const ctx = (uuid: string) => ({ params: Promise.resolve({ uuid }) });
const get = () => units.GET(makeJsonReq(BASE, 'GET'), NO_PARAMS);
const post = (body?: unknown) => units.POST(makeJsonReq(BASE, 'POST', body), NO_PARAMS);
const patch = (body?: unknown, uuid = U1) => unit.PATCH(makeJsonReq(`${BASE}/${uuid}`, 'PATCH', body), ctx(uuid));
const del = (uuid = U1) => unit.DELETE(makeJsonReq(`${BASE}/${uuid}`, 'DELETE'), ctx(uuid));
const getMembers = (uuid = U1) => members.GET(makeJsonReq(`${BASE}/${uuid}/members`, 'GET'), ctx(uuid));
const putMembers = (body?: unknown, uuid = U1) => members.PUT(makeJsonReq(`${BASE}/${uuid}/members`, 'PUT', body), ctx(uuid));

beforeEach(() => {
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(FAKE_SESSION as never);
  vi.mocked(resolvePrincipal).mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  vi.mocked(svc.listOrgUnits).mockReset().mockResolvedValue([VIEW]);
  vi.mocked(svc.createOrgUnit).mockReset().mockResolvedValue(VIEW);
  vi.mocked(svc.updateOrgUnit).mockReset().mockResolvedValue(VIEW);
  vi.mocked(svc.deleteOrgUnit).mockReset().mockResolvedValue(undefined);
  vi.mocked(svc.listOrgUnitMembers).mockReset().mockResolvedValue(MEMBERS as never);
  vi.mocked(svc.setOrgUnitMembers).mockReset().mockResolvedValue(MEMBERS as never);
});

it('every org-unit handler needs access.manage: a bygger gets 403 and no service is called', async () => {
  // A bygger manages templates, not the organisation: it gets its units from the central-templates scope route.
  vi.mocked(resolvePrincipal).mockResolvedValue(
    makePrincipal({ roles: ['bruger', 'bygger'], capabilities: ['template.use', 'template.manage'] }),
  );
  for (const call of [get, () => post({ name: 'x' }), () => patch({ name: 'x' }), del, getMembers, () => putMembers({ appUserIds: [] })]) {
    expect((await call()).status).toBe(403);
  }
  for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
});

describe('/api/admin/access/org-units', () => {
  it('GET: an administrator gets the whole tree', async () => {
    expect(await (await get()).json()).toEqual({ orgUnits: [VIEW] });
  });

  it('POST: 201, the name trimmed at the boundary', async () => {
    const res = await post({ name: '  Kommune  ', parentUuid: U2 });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ orgUnit: VIEW });
    expect(svc.createOrgUnit).toHaveBeenCalledWith({ name: 'Kommune', parentUuid: U2, actorUserId: FAKE_SESSION.user.id });
  });

  it.each([
    ['unknown key', { name: 'x', source: 'rollekatalog' }],
    ['blank name', { name: '   ' }],
    ['name too long', { name: 'x'.repeat(201) }],
    ['bad parent uuid', { name: 'x', parentUuid: 'abc' }],
  ])('POST: 400 for %s', async (_n, body) => {
    expect((await post(body)).status).toBe(400);
    expect(svc.createOrgUnit).not.toHaveBeenCalled();
  });
});

describe('/api/admin/access/org-units/[uuid]', () => {
  it('PATCH: parentUuid null moves the unit to the root', async () => {
    expect(await (await patch({ parentUuid: null })).json()).toEqual({ orgUnit: VIEW });
    expect(svc.updateOrgUnit).toHaveBeenCalledWith(U1, { parentUuid: null }, FAKE_SESSION.user.id);
  });

  it.each([
    ['empty body', {}, U1],
    ['unknown key', { name: 'x', managerUuid: U1 }, U1],
    ['bad parent', { parentUuid: 'x' }, U1],
    ['malformed path uuid', { name: 'x' }, 'nope'],
  ])('PATCH: 400 for %s', async (_n, body, uuid) => {
    expect((await patch(body, uuid)).status).toBe(400);
    expect(svc.updateOrgUnit).not.toHaveBeenCalled();
  });

  it('DELETE: deletes; 400 for a malformed uuid; 409 when it has children', async () => {
    expect((await del()).status).toBe(200);
    expect(svc.deleteOrgUnit).toHaveBeenCalledWith(U1, FAKE_SESSION.user.id);
    expect((await del('nope')).status).toBe(400);
    vi.mocked(svc.deleteOrgUnit).mockRejectedValueOnce(new ConflictError('Enheden har underenheder', 'has_children'));
    expect((await del()).status).toBe(409);
  });
});

describe('/api/admin/access/org-units/[uuid]/members', () => {
  it('GET lists the members; 400 for a bad uuid; 404 for an unknown unit', async () => {
    expect(await (await getMembers()).json()).toEqual({ members: MEMBERS });
    expect((await getMembers('nope')).status).toBe(400);
    vi.mocked(svc.listOrgUnitMembers).mockRejectedValue(new NotFoundError('Enheden findes ikke'));
    expect((await getMembers()).status).toBe(404);
  });

  it('PUT replaces the membership', async () => {
    expect(await (await putMembers({ appUserIds: ['a1', 'a2'] })).json()).toEqual({ members: MEMBERS });
    expect(svc.setOrgUnitMembers).toHaveBeenCalledWith(U1, ['a1', 'a2'], FAKE_SESSION.user.id);
  });

  it.each([
    ['unknown key', { appUserIds: [], extra: 1 }, U1],
    ['empty id', { appUserIds: [''] }, U1],
    ['too many', { appUserIds: Array.from({ length: 1001 }, (_, i) => `u${i}`) }, U1],
    ['bad path uuid', { appUserIds: [] }, 'nope'],
  ])('PUT: 400 for %s', async (_n, body, uuid) => {
    expect((await putMembers(body, uuid)).status).toBe(400);
    expect(svc.setOrgUnitMembers).not.toHaveBeenCalled();
  });
});
