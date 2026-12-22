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
const syncAdmin = makePrincipal({ roles: ['bruger', 'admin'], capabilities: ['template.use', 'template.manage', 'template.manage_all', 'sync.run'] });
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

  it('returns the whitelisted catalogue (withdrawn entries too), uncached; an administrator may target in claims mode', async () => {
    mockResolve.mockResolvedValue(syncAdmin);
    mockCatalogue.mockResolvedValueOnce({ entries: [{ ...ENTRIES[0], cpr: '0101010000' } as never, { ...ENTRIES[1], holders: undefined } as never], lastRefreshedAt: '2026-06-02T08:00:00.000Z' });
    const res = await get();
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ roles: ENTRIES, canTarget: true, reason: null, source: 'claims', canRefresh: true, lastRefreshedAt: '2026-06-02T08:00:00.000Z' });
  });

  it.each([['ROLLEKATALOG_ORG_API_KEY'], ['ROLLEKATALOG_URL']])('a bygger may target roles while %s is blank (no organisation from Rollekatalog)', async (blank) => {
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
    vi.stubEnv(blank, '');
    expect(await body()).toMatchObject({ canTarget: true, reason: null });
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    expect(await body()).toMatchObject({ canTarget: false, reason: 'needs_claims' });
  });

  it('once Rollekatalog supplies the organisation a bygger sees the catalogue but may not target roles or groups (admin_only)', async () => {
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
    expect(await body()).toMatchObject({ roles: ENTRIES, canTarget: false, reason: 'admin_only', canRefresh: false });
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    expect(await body()).toMatchObject({ canTarget: false, reason: 'admin_only' });
  });

  it('outside claims mode roles cannot be targeted (needs_claims); refresh needs sync.run AND a configured Rollekatalog', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
    mockResolve.mockResolvedValue(syncAdmin);
    expect(await body()).toMatchObject({ source: 'rollekatalog', reason: 'needs_claims', canTarget: false });
    expect((await body()).canRefresh).toBe(true);
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    expect((await body()).canRefresh).toBe(false);
  });
});
