import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock('@/lib/rollekatalog/catalogue-sync', () => ({ runCatalogueRefresh: vi.fn() }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/rollekatalog/run-audit', () => ({ recordIntegrationRun: (...a: unknown[]) => audit(...a) }));

import { NextRequest } from 'next/server';
import { POST } from './route';
import { runCatalogueRefresh } from '@/lib/rollekatalog/catalogue-sync';

const SECRET = 'cron-secret-value';
const mockRun = vi.mocked(runCatalogueRefresh);
const post = (secret: string = SECRET) =>
  new NextRequest('http://localhost/api/internal/rollekatalog/roles', { method: 'POST', headers: { 'x-cron-secret': secret } });
const counts = { fetched: 4, added: 1, updated: 3, deactivated: 0, skipped: 0 };

beforeEach(() => {
  vi.stubEnv('INTERNAL_CRON_SECRET', SECRET);
  vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'read-key');
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', '');
  mockRun.mockReset().mockResolvedValue({ status: 'success', counts, errorCode: null });
  audit.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/internal/rollekatalog/roles', () => {
  it('401 for a wrong secret: nothing runs or is audited', async () => {
    const res = await POST(post('nope'));
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(SECRET);
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('runs in every ACCESS_SOURCE with the READ key only, never forced, and answers counts only', async () => {
    for (const mode of ['claims', 'local', 'rollekatalog']) {
      vi.stubEnv('ACCESS_SOURCE', mode);
      const res = await POST(post());
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'success', counts, errorCode: null });
    }
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'cron' });
  });

  it.each([
    ['no READ key', 'ROLLEKATALOG_READ_API_KEY', '', 'not_configured'],
    ['an insecure URL', 'ROLLEKATALOG_URL', 'http://rk.example.dk', 'insecure_url'],
  ])('409 with %s: nothing runs or is audited', async (_l, name, value, code) => {
    vi.stubEnv(name, value);
    const res = await POST(post());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_configured', code });
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('audits the run as a cron role_catalogue with its result; a database failure is 500', async () => {
    const r = { status: 'error' as const, counts, errorCode: 'db_error' };
    mockRun.mockResolvedValueOnce(r);
    expect((await POST(post())).status).toBe(500);
    expect(audit).toHaveBeenCalledWith({ kind: 'role_catalogue', trigger: 'cron', result: r });
  });
});
