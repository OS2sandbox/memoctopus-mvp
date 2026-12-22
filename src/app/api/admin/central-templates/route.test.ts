// Every manager-side central template route (list/create, detail/update, archive/restore, versions,
// scope): the guard, the edge parsing, the DTO whitelists and the error mapping. The rules themselves
// live in the service and are tested there.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('@/lib/audit/record', () => ({ recordServerEvent: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/skabeloner/central', () => ({
  listManageableTemplates: vi.fn(),
  createCentralTemplate: vi.fn(),
  getManageableTemplate: vi.fn(),
  updateCentralTemplate: vi.fn(),
  archiveCentralTemplate: vi.fn(),
  restoreCentralTemplate: vi.fn(),
  listVersions: vi.fn(),
  listAudienceOrgUnits: vi.fn(),
}));

import { NextRequest } from 'next/server';
import { GET, POST } from './route';
import * as detail from './[id]/route';
import { POST as archivePost } from './[id]/archive/route';
import { POST as restorePost } from './[id]/restore/route';
import { GET as versionsGet } from './[id]/versions/route';
import { GET as scopeGet } from './scope/route';
import { recordServerEvent } from '@/lib/audit/record';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import * as service from '@/lib/skabeloner/central';
import { ConflictError, NotFoundError, ValidationError, VersionConflictError } from '@/lib/authz/access-errors';
import { FAKE_SESSION, makeJsonReq, makePrincipal, NO_PARAMS } from '@/test/helpers';
import { ADMIN_TEMPLATE, CHILD, manager, NOTE, PARENT, T1, VERSION } from '@/test/central-fixtures';

const mockGetSession = vi.mocked(auth.api.getSession);
const mockResolve = vi.mocked(resolvePrincipal);
const svc = vi.mocked(service);

const URL_ = 'http://localhost/api/admin/central-templates';
const ITEM = {
  id: T1,
  name: 'Fagreferat',
  description: 'Til fagmøder',
  status: 'active' as const,
  currentVersion: 3,
  targets: [{ orgUnitUuid: CHILD, includeDescendants: true, name: 'Børn' }],
  principalTargets: [{ kind: 'role' as const, identifier: 'sagsbehandler', name: 'Sagsbehandler', status: 'active' as const, holders: 2 }],
  updatedAt: '2026-06-02T08:00:00.000Z',
  createdByName: 'Anne Admin',
  lastEditedByName: 'Bo Beslutter',
  lastEditedAt: '2026-06-02T08:00:00.000Z',
};
const VALID = { name: 'Fagreferat', prompt: 'Skriv et referat', targets: [{ orgUnitUuid: CHILD, includeDescendants: true }], changeNote: NOTE };
const STATE = { baseVersion: 3, changeNote: NOTE };

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const list = (qs = '') => GET(makeJsonReq(URL_ + qs, 'GET'), NO_PARAMS);
const create = (body?: unknown) => POST(makeJsonReq(URL_, 'POST', body), NO_PARAMS);
const get = (id = T1) => detail.GET(makeJsonReq(`${URL_}/${id}`, 'GET'), ctx(id));
const put = (body?: unknown, id = T1) => detail.PUT(makeJsonReq(`${URL_}/${id}`, 'PUT', body), ctx(id));
const versions = (id = T1) => versionsGet(makeJsonReq(`${URL_}/${id}/versions`, 'GET'), ctx(id));

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'local');
  vi.mocked(recordServerEvent).mockReset();
  mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(manager);
  for (const fn of Object.values(svc)) (fn as ReturnType<typeof vi.fn>).mockReset();
  svc.listManageableTemplates.mockResolvedValue([ITEM]);
  svc.createCentralTemplate.mockResolvedValue(ADMIN_TEMPLATE);
  svc.getManageableTemplate.mockResolvedValue(ADMIN_TEMPLATE);
  svc.updateCentralTemplate.mockResolvedValue({ ...ADMIN_TEMPLATE, currentVersion: 4 });
  svc.listVersions.mockResolvedValue([VERSION, { ...VERSION, version: 2 }]);
});

describe('the guard', () => {
  it('401 without a session; 403 without template.manage or for a disabled manager; the service is never called', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    expect((await list()).status).toBe(401);
    for (const who of [makePrincipal(), { ...manager, disabled: true }]) {
      mockResolve.mockResolvedValue(who);
      for (const call of [list, () => create(VALID), get, () => put(STATE), versions, () => scopeGet(makeJsonReq(`${URL_}/scope`, 'GET'), NO_PARAMS)]) {
        expect((await call()).status).toBe(403);
      }
    }
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });

  it('reads and writes leave no route-level audit event (writes are audited inside the service transaction)', async () => {
    await get();
    await versions();
    await put({ ...STATE, prompt: 'Ny' });
    svc.getManageableTemplate.mockRejectedValue(new NotFoundError());
    await get();
    expect(recordServerEvent).not.toHaveBeenCalled();
  });

  it('there is no hard delete', () => {
    expect(detail).not.toHaveProperty('DELETE');
  });
});

describe('GET/POST /api/admin/central-templates', () => {
  it('lists the caller scope (active by default), uncached, without prompt text', async () => {
    const res = await list();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body).toEqual({ templates: [ITEM] });
    expect(JSON.stringify(body)).not.toContain('prompt');
    expect(svc.listManageableTemplates).toHaveBeenCalledWith(manager, { status: 'active' });
    await list('?status=all');
    expect(svc.listManageableTemplates).toHaveBeenLastCalledWith(manager, { status: 'all' });
  });

  it.each(['?status=deleted', '?status=', '?foo=1'])('400 for %s', async (qs) => {
    expect((await list(qs)).status).toBe(400);
    expect(svc.listManageableTemplates).not.toHaveBeenCalled();
  });

  it('creates (201) with the parsed body and answers only whitelisted fields, never a raw service row', async () => {
    svc.createCentralTemplate.mockResolvedValueOnce({ ...ADMIN_TEMPLATE, createdByUserId: 'u-secret', createdByName: undefined } as never);
    const res = await create({ ...VALID, changeNote: `  ${NOTE}  ` });
    expect(res.status).toBe(201);
    const { template } = await res.json();
    expect(template).toEqual({ ...ADMIN_TEMPLATE, createdByName: null });
    expect(svc.createCentralTemplate).toHaveBeenCalledWith(manager, expect.objectContaining({ name: 'Fagreferat', changeNote: NOTE, allowUserInstruction: false }));
  });

  it('a 400 carries the Danish field message, never an echo of an unknown key; malformed JSON is invalid_json', async () => {
    const short = await (await create({ ...VALID, changeNote: 'kort' })).json();
    expect(short.error).toBe('Beskriv ændringen (mindst 10 tegn)');
    expect(short.issues).toEqual([expect.objectContaining({ path: 'changeNote', message: 'Beskriv ændringen (mindst 10 tegn)' })]);
    const unknown = await create({ ...VALID, hemmeligNoegle: 1 });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: 'Ugyldigt input', code: 'invalid' });
    expect((await create('x')).status).toBe(400);
    const res = await POST(new NextRequest(URL_, { method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' } }), NO_PARAMS);
    expect(await res.json()).toMatchObject({ code: 'invalid_json' });
    expect(svc.createCentralTemplate).not.toHaveBeenCalled();
  });
});

describe('GET/PUT /api/admin/central-templates/[id]', () => {
  it('returns the template with the prompt to whoever manages it, uncached', async () => {
    const res = await get();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ template: ADMIN_TEMPLATE });
    expect(svc.getManageableTemplate).toHaveBeenCalledWith(manager, T1);
  });

  it('updates with the parsed body (note trimmed, descendants defaulted) and returns the new version', async () => {
    const res = await put({ ...STATE, changeNote: ` ${NOTE} `, targets: [{ orgUnitUuid: CHILD }] });
    expect((await res.json()).template.currentVersion).toBe(4);
    expect(svc.updateCentralTemplate).toHaveBeenCalledWith(manager, T1, { ...STATE, targets: [{ orgUnitUuid: CHILD, includeDescendants: true }] });
  });

  it.each([
    ['a malformed id', STATE, 'nope'],
    ['a string baseVersion', { ...STATE, baseVersion: '3' }, T1],
    ['a smuggled status', { ...STATE, status: 'archived' }, T1],
  ])('400 for %s without touching the service', async (_l, body, id) => {
    expect((await put(body, id)).status).toBe(400);
    expect((await get('nope')).status).toBe(400);
    expect(svc.updateCentralTemplate).not.toHaveBeenCalled();
    expect(svc.getManageableTemplate).not.toHaveBeenCalled();
  });

  it.each([
    [new NotFoundError(), 404, { code: 'not_found' }],
    [new VersionConflictError(7), 409, { code: 'version_conflict', currentVersion: 7 }],
    [new ConflictError('Gendan skabelonen først', 'template_archived'), 409, { code: 'template_archived' }],
    [new ConflictError('Kun med roller fra login', 'principal_targets_need_claims'), 409, { error: 'Kun med roller fra login', code: 'principal_targets_need_claims' }],
    [new ValidationError('Ingen ændringer', 'no_changes'), 400, { code: 'no_changes' }],
  ])('maps the service error %o', async (err, status, body) => {
    svc.updateCentralTemplate.mockRejectedValue(err);
    const res = await put({ ...STATE, prompt: 'Ny' });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject(body);
  });
});

describe.each([
  { name: 'archive', POST: archivePost, fn: () => svc.archiveCentralTemplate, status: 'archived' },
  { name: 'restore', POST: restorePost, fn: () => svc.restoreCentralTemplate, status: 'active' },
])('POST /api/admin/central-templates/[id]/$name', ({ name, POST: route, fn, status }) => {
  const post = (body?: unknown, id = T1) => route(makeJsonReq(`${URL_}/${id}/${name}`, 'POST', body), ctx(id));

  it('changes the status with baseVersion and a note only; anything else is 400; errors map', async () => {
    fn().mockResolvedValue({ ...ADMIN_TEMPLATE, status, currentVersion: 4 } as never);
    const res = await post(STATE);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect((await res.json()).template).toMatchObject({ status, currentVersion: 4 });
    expect(fn()).toHaveBeenCalledWith(manager, T1, STATE);
    for (const [body, id] of [[{ baseVersion: 3, changeNote: 'kort' }, T1], [{ ...STATE, prompt: 'x' }, T1], [STATE, 'nope']] as const) {
      expect((await post(body, id)).status).toBe(400);
    }
    expect(fn()).toHaveBeenCalledTimes(1);
    fn().mockRejectedValue(new VersionConflictError(5));
    expect(await (await post(STATE)).json()).toMatchObject({ currentVersion: 5 });
  });
});

describe('versions and scope', () => {
  it('versions: newest first as the service gives them, whitelisted; 404 and 400 as for the template', async () => {
    svc.listVersions.mockResolvedValueOnce([{ ...VERSION, changedByUserId: 'u1', changedByName: undefined, principalTargets: undefined } as never, { ...VERSION, version: 2 }]);
    const res = await versions();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body.versions.map((v: { version: number }) => v.version)).toEqual([3, 2]);
    expect(body.versions[0]).toEqual({ ...VERSION, changedByName: null, principalTargets: [] });
    expect(body.versions[1]).toEqual({ ...VERSION, version: 2 });
    svc.listVersions.mockRejectedValueOnce(new NotFoundError());
    expect((await versions()).status).toBe(404);
    expect((await versions('nope')).status).toBe(400);
  });

  it('scope: every unit the service offers, whitelisted', async () => {
    svc.listAudienceOrgUnits.mockResolvedValue([
      { uuid: PARENT, name: 'Kommune', parentUuid: undefined, source: 'local' } as never,
      { uuid: CHILD, name: 'Skole', parentUuid: PARENT },
    ]);
    const res = await scopeGet(makeJsonReq(`${URL_}/scope`, 'GET'), NO_PARAMS);
    expect(await res.json()).toEqual({ orgUnits: [{ uuid: PARENT, name: 'Kommune', parentUuid: null }, { uuid: CHILD, name: 'Skole', parentUuid: PARENT }] });
    expect(svc.listAudienceOrgUnits).toHaveBeenCalledWith(manager);
  });
});
