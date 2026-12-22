import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/rollekatalog/sync', () => ({ runSync: vi.fn() }));
vi.mock('@/lib/rollekatalog/run-audit', () => ({ recordIntegrationRun: vi.fn() }));
vi.mock('@/lib/rollekatalog/sync-run', () => ({ getLatestSyncRun: vi.fn() }));

import { GET, POST } from './route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { runSync } from '@/lib/rollekatalog/sync';
import { recordIntegrationRun } from '@/lib/rollekatalog/run-audit';
import { getLatestSyncRun } from '@/lib/rollekatalog/sync-run';
import { emptySyncCounts, type SyncResult } from '@/lib/rollekatalog/types';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, NO_PARAMS, makeJsonReq, makePrincipal } from '@/test/helpers';
import { NextRequest } from 'next/server';

const mockResolve = vi.mocked(resolvePrincipal);
const mockRun = vi.mocked(runSync);
const audit = vi.mocked(recordIntegrationRun);
const URL = 'http://localhost/api/admin/access/sync';
const post = (body?: unknown) => POST(makeJsonReq(URL, 'POST', body), NO_PARAMS);
const get = () => GET(makeJsonReq(URL, 'GET'), NO_PARAMS);
const counts = { ...emptySyncCounts(), usersUpserted: 3 };
const RESULT: SyncResult = { status: 'aborted', runId: 'run-1', counts, errorCode: 'removal_threshold' };
const ACCESS_MANAGER = makePrincipal({ capabilities: ['template.use', 'access.manage'] });

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
  vi.stubEnv('ROLLEKATALOG_URL', '');
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  mockRun.mockReset().mockResolvedValue({ ...RESULT, status: 'success', errorCode: null });
  audit.mockReset().mockResolvedValue(undefined);
  vi.mocked(getLatestSyncRun).mockReset().mockResolvedValue(null);
});

describe('POST /api/admin/access/sync (sync.run, rollekatalog mode only)', () => {
  it('403 without sync.run, even with access.manage, also in local mode (no mode leak); nothing runs or is audited', async () => {
    mockResolve.mockResolvedValue(ACCESS_MANAGER);
    expect((await post()).status).toBe(403);
    vi.stubEnv('ACCESS_SOURCE', 'local');
    expect((await post()).status).toBe(403);
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('409 not_rollekatalog_mode in local mode, and nothing runs', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'local');
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_rollekatalog_mode');
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('a body-less POST runs a manual, unforced sync with the session user as actor', async () => {
    const res = await POST(new NextRequest(URL, { method: 'POST' }), NO_PARAMS);
    expect(await res.json()).toEqual({ status: 'success', counts, errorCode: null });
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'manual', force: false, actorUserId: 'admin-123', orgOnly: false });
  });

  it('claims mode with a blank URL or ORG key: 409, nothing runs or is audited', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    for (const [url, key] of [['', 'org-key'], ['https://rk.example.dk', ''], ['', '']]) {
      vi.stubEnv('ROLLEKATALOG_URL', url);
      vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', key);
      const res = await post();
      expect([res.status, (await res.json()).code]).toEqual([409, 'not_rollekatalog_mode']);
      expect((await (await get()).json()).syncKind).toBeNull();
    }
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('claims mode runs the organisation-only sync (roles come from the login)', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
    const res = await POST(new NextRequest(URL, { method: 'POST' }), NO_PARAMS);
    expect(res.status).toBe(200);
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'manual', force: false, actorUserId: 'admin-123', orgOnly: true });
  });

  it('force=true is passed through, the run is audited, and the result mapped (502 removal_threshold)', async () => {
    mockRun.mockResolvedValue(RESULT);
    const res = await post({ force: true });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('removal_threshold');
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'manual', force: true, actorUserId: 'admin-123', orgOnly: false });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'org_sync', trigger: 'manual', result: RESULT, actorUserId: 'admin-123' }),
    );
  });

  it.each([[{ force: 'yes' }], [{ force: true, extra: 1 }], [[true]], ['{nope']])('400 for body %j, nothing runs', async (body) => {
    const req =
      typeof body === 'string' ? new NextRequest(URL, { method: 'POST', body }) : makeJsonReq(URL, 'POST', body);
    expect((await POST(req, NO_PARAMS)).status).toBe(400);
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe('GET /api/admin/access/sync (sync.run or access.manage)', () => {
  it.each([
    [makePrincipal({ capabilities: ['template.use', 'audit.read'] }), 403],
    [ACCESS_MANAGER, 200],
    [makePrincipal({ capabilities: ['template.use', 'sync.run'] }), 200],
  ])('principal %# gets %i', async (p, status) => {
    mockResolve.mockResolvedValue(p);
    expect((await get()).status).toBe(status);
  });

  it('returns the latest run, the mode, the config issue and only the IT system identifier (none outside rollekatalog)', async () => {
    vi.stubEnv('ROLLEKATALOG_ITSYSTEM_ID', 'mit-system');
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'secret-read-key');
    expect(await (await get()).json()).toEqual({
      run: null,
      source: 'rollekatalog',
      syncKind: 'full',
      configIssue: 'not_configured',
      itSystem: 'mit-system',
    });
    vi.stubEnv('ACCESS_SOURCE', 'local');
    expect(await (await get()).json()).toMatchObject({ source: 'local', syncKind: null, itSystem: null });
    // Claims mode syncs the organisation only, so its config issue is about the URL and the ORG key alone.
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    expect(await (await get()).json()).toMatchObject({ source: 'claims', syncKind: 'org_only', configIssue: null });
    vi.unstubAllEnvs();
  });
});
