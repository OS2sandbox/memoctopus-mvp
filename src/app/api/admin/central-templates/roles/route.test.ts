import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/skabeloner/central', () => ({ listCatalogue: vi.fn() }));

import { GET } from './route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { listCatalogue } from '@/lib/skabeloner/central';
import { FAKE_SESSION, makeJsonReq, makePrincipal, NO_PARAMS } from '@/test/helpers';
import { manager } from '@/test/central-fixtures';

const mockResolve = vi.mocked(resolvePrincipal);
const mockCatalogue = vi.mocked(listCatalogue);
const get = async () => GET(makeJsonReq('http://localhost/api/admin/central-templates/roles', 'GET'), NO_PARAMS);
const body = async () => (await get()).json();
const syncAdmin = makePrincipal({ roles: ['bruger', 'admin'], capabilities: ['template.use', 'template.manage', 'sync.run'] });
const ENTRIES = [
  { kind: 'role' as const, identifier: 'sagsbehandler', name: 'Sagsbehandler', source: 'rollekatalog' as const, active: true, holders: 3 },
  { kind: 'group' as const, identifier: 'social', name: 'Socialforvaltningen', source: 'config' as const, active: false, holders: 0 },
];

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'claims');
  vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'read-key');
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(manager);
  mockCatalogue.mockReset().mockResolvedValue({ entries: ENTRIES, lastRefreshedAt: '2026-06-02T08:00:00.000Z' });
});
afterEach(() => vi.unstubAllEnvs());

describe('GET /api/admin/central-templates/roles (template.manage)', () => {
  it('403 without the capability, and the catalogue is not read', async () => {
    mockResolve.mockResolvedValueOnce(makePrincipal());
    expect((await get()).status).toBe(403);
    expect(mockCatalogue).not.toHaveBeenCalled();
  });

  it('returns the whitelisted catalogue (withdrawn entries too), uncached; every bygger may target in claims mode', async () => {
    mockCatalogue.mockResolvedValueOnce({ entries: [{ ...ENTRIES[0], cpr: '0101010000' } as never, { ...ENTRIES[1], holders: undefined } as never], lastRefreshedAt: '2026-06-02T08:00:00.000Z' });
    const res = await get();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ roles: ENTRIES, canTarget: true, reason: null, source: 'claims', canRefresh: false, lastRefreshedAt: '2026-06-02T08:00:00.000Z' });
  });

  it('outside claims mode roles cannot be targeted (needs_claims); refresh needs sync.run AND a configured Rollekatalog', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    expect(await body()).toMatchObject({ source: 'rollekatalog', reason: 'needs_claims', canTarget: false });
    mockResolve.mockResolvedValue(syncAdmin);
    expect((await body()).canRefresh).toBe(true);
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    expect((await body()).canRefresh).toBe(false);
  });
});
