// The mock must behave like the Rollekatalog source says, otherwise every test built on it proves nothing.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MOCK_ORG_KEY, MOCK_READ_KEY, startMockRollekatalog, type MockRollekatalog } from './mock-server';

let mock: MockRollekatalog;
beforeAll(async () => {
  mock = await startMockRollekatalog();
});
afterAll(() => mock.close());
beforeEach(() => {
  mock.resetData();
  mock.setFaults([]);
  mock.clearRequests();
});

const RA = '/api/read/itsystem/roleAssignmentsWithContraints/os2taletiltekst';
const ORG = '/api/organisation/v3';
const get = (path: string, key?: string, headers: Record<string, string> = {}) =>
  fetch(`${mock.url}${path}`, { headers: { ...(key ? { ApiKey: key } : {}), ...headers } });
const status = async (path: string, key?: string) => (await get(path, key)).status;

describe('mock Rollekatalog', () => {
  it('auth is the ApiKey header only, and ORGANISATION and READ_ACCESS keys do not imply each other', async () => {
    expect((await get(RA, undefined, { Authorization: `Bearer ${MOCK_READ_KEY}` })).status).toBe(401);
    expect(await status(RA, 'nope')).toBe(401);
    expect([await status(RA, MOCK_READ_KEY), await status(ORG, MOCK_READ_KEY)]).toEqual([200, 403]);
    expect([await status(ORG, MOCK_ORG_KEY), await status(RA, MOCK_ORG_KEY)]).toEqual([200, 403]);
    for (const path of ['/api/read/userroles/itsystems', '/api/read/userroles', '/api/read/rolegroups']) {
      expect([await status(path, MOCK_READ_KEY), await status(path, MOCK_ORG_KEY)], path).toEqual([200, 403]);
    }
    expect((await fetch(`${mock.url}${RA}`, { method: 'POST', headers: { ApiKey: MOCK_READ_KEY } })).status).toBe(405);
    expect(await status('/api/v2/manager', MOCK_ORG_KEY)).toBe(404);
    expect(mock.requests.map((r) => r.keyRole).slice(0, 2)).toEqual(['none', 'unknown']);
    expect(JSON.stringify(mock.requests)).not.toContain(MOCK_READ_KEY);
  });

  it('organisation v3 returns only users with a position, still carrying cpr, nemloginUuid and phone', async () => {
    const extra = { uuid: '7e5e0000-0000-4000-8000-0000000000aa', userId: 'no.pos', name: 'X', disabled: false, extUuid: null, email: null, positions: [] };
    mock.setData({ users: [...mock.getData().users, extra] });
    const body = await (await get(ORG, MOCK_ORG_KEY)).json();
    expect(body.users).toHaveLength(9);
    expect(body.users[0]).toMatchObject({ cpr: '0000000000', nemloginUuid: null, phone: expect.any(String) });
  });

  it('roleAssignmentsWithContraints: unknown system 404 with [], unknown domain 404, and the ghost user served', async () => {
    const other = await get('/api/read/itsystem/roleAssignmentsWithContraints/other', MOCK_READ_KEY);
    expect([other.status, await other.json()]).toEqual([404, []]);
    expect(await status(`${RA}?domain=Nope`, MOCK_READ_KEY)).toBe(404);
    const body = await (await get(`${RA}?domain=Administrativt`, MOCK_READ_KEY)).json();
    expect(body.map((u: { userId: string }) => u.userId)).toContain('ghost.u');
  });

  it('the extended role list carries identifier and description, the plain one only id, name and itSystemName', async () => {
    const keys = async (path: string) => Object.keys((await (await get(path, MOCK_READ_KEY)).json())[0]).sort();
    expect(await keys('/api/read/userroles/itsystems')).toEqual(['description', 'id', 'identifier', 'itSystemName', 'name']);
    expect(await keys('/api/read/userroles')).toEqual(['id', 'itSystemName', 'name']);
    expect(await keys('/api/read/rolegroups')).toEqual(['id', 'name']);
  });

  it('faults apply `times` times after the auth checks, and requests are recorded in order', async () => {
    mock.setFaults([{ match: '/api/read/', status: 500, times: 1 }]);
    expect([await status(RA, 'nope'), await status(RA, MOCK_READ_KEY), await status(RA, MOCK_READ_KEY)]).toEqual([401, 500, 200]);
    expect(mock.requests.at(-1)).toEqual({ method: 'GET', path: RA, query: '', keyRole: 'read', status: 200 });
  });
});
