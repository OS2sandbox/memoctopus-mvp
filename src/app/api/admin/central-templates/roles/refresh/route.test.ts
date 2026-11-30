import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock('@/lib/rollekatalog/catalogue-sync', () => ({ runCatalogueRefresh: vi.fn() }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/rollekatalog/run-audit', () => ({ recordIntegrationRun: (...a: unknown[]) => audit(...a) }));

import { NextRequest } from 'next/server';
import { POST } from './route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { runCatalogueRefresh } from '@/lib/rollekatalog/catalogue-sync';
import { FAKE_SESSION, makePrincipal, NO_PARAMS } from '@/test/helpers';
import { manager } from '@/test/central-fixtures';

const mockResolve = vi.mocked(resolvePrincipal);
const mockRun = vi.mocked(runCatalogueRefresh);
const admin = makePrincipal({ roles: ['bruger', 'admin'], capabilities: ['template.use', 'template.manage', 'sync.run'] });
const counts = { fetched: 5, added: 2, updated: 3, deactivated: 1, skipped: 0 };
const post = (raw?: string) => POST(new NextRequest('http://localhost/api/admin/central-templates/roles/refresh', { method: 'POST', ...(raw !== undefined ? { body: raw } : {}) }), NO_PARAMS);

beforeEach(() => {
  vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'read-key-value');
  vi.mocked(auth.api.getSession).mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(admin);
  mockRun.mockReset().mockResolvedValue({ status: 'success', counts, errorCode: null });
  audit.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/admin/central-templates/roles/refresh (sync.run)', () => {
  it('runs a manual refresh, answers counts only (no key) and audits it as a manual role_catalogue run', async () => {
    const res = await post();
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'manual', force: false });
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: 'success', counts, errorCode: null });
    expect(text).not.toContain('read-key-value');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'role_catalogue', trigger: 'manual', result: { status: 'success', counts, errorCode: null }, actorUserId: admin.userId, req: expect.anything() }));
    await post(JSON.stringify({ force: true }));
    expect(mockRun).toHaveBeenLastCalledWith({ trigger: 'manual', force: true });
  });

  it('nothing runs or is audited for a manager without sync.run (403), a bad body (400) or no configuration (409 not_configured)', async () => {
    mockResolve.mockResolvedValueOnce(manager);
    expect((await post()).status).toBe(403);
    for (const raw of [JSON.stringify({ force: 'yes' }), JSON.stringify({ other: 1 }), '{']) expect((await post(raw)).status).toBe(400);
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_configured');
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('a failed run answers its short code with a Danish message (the full mapping is tested on the cron route)', async () => {
    mockRun.mockResolvedValueOnce({ status: 'aborted', counts: { ...counts, added: 0 }, errorCode: 'removal_threshold' });
    const res = await post();
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'removal_threshold', error: expect.stringMatching(/[a-zæøå]/i) });
  });
});
