import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock('@/lib/rollekatalog/sync', () => ({ runSync: vi.fn() }));
const audit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/rollekatalog/run-audit', () => ({ recordIntegrationRun: (...a: unknown[]) => audit(...a) }));

import { NextRequest } from 'next/server';
import { POST } from './route';
import { runSync } from '@/lib/rollekatalog/sync';
import { emptySyncCounts, type SyncResult } from '@/lib/rollekatalog/types';

const SECRET = 'cron-secret-value';
const mockRun = vi.mocked(runSync);
const post = (secret: string | null = SECRET, body?: unknown) =>
  new NextRequest('http://localhost/api/internal/rollekatalog/sync', {
    method: 'POST',
    headers: secret === null ? {} : { 'x-cron-secret': secret },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const counts = { ...emptySyncCounts(), usersUpserted: 4 };
const result = (over: Partial<SyncResult> = {}): SyncResult => ({ status: 'success', runId: 'run-1', counts, errorCode: null, ...over });

beforeEach(() => {
  vi.stubEnv('INTERNAL_CRON_SECRET', SECRET);
  vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
  vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'read-key');
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
  mockRun.mockReset().mockResolvedValue(result());
  audit.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/internal/rollekatalog/sync', () => {
  it('404 without INTERNAL_CRON_SECRET and 401 for a wrong secret (before any mode check): nothing runs or is audited', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'local');
    const res = await POST(post(`${SECRET}x`));
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(SECRET);
    vi.stubEnv('INTERNAL_CRON_SECRET', '');
    expect((await POST(post())).status).toBe(404);
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each([
    ['local mode', 'ACCESS_SOURCE', 'local', { error: 'not_rollekatalog_mode', code: 'not_rollekatalog_mode' }],
    ['a missing org key', 'ROLLEKATALOG_ORG_API_KEY', '', { error: 'not_configured', code: 'not_configured' }],
    ['an insecure URL', 'ROLLEKATALOG_URL', 'http://rk.example.dk', { error: 'not_configured', code: 'insecure_url' }],
  ])('409 in %s: nothing runs or is audited', async (_l, name, value, body) => {
    vi.stubEnv(name, value);
    const res = await POST(post());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(body);
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('runs a cron sync, never forced (even when a body asks), and answers status, counts and errorCode only', async () => {
    const res = await POST(post(SECRET, { force: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'success', counts, errorCode: null });
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'cron', kind: 'full' });
  });

  it('claims mode runs the organisation-only sync, which needs only the URL and the org key', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    const res = await POST(post());
    expect(res.status).toBe(200);
    expect(mockRun).toHaveBeenCalledWith({ trigger: 'cron', kind: 'org_only' });
    expect(audit).toHaveBeenCalledWith({ kind: 'org_sync', trigger: 'cron', result: result() });
  });

  it.each([
    ['a blank ORG key: switched off', 'ROLLEKATALOG_ORG_API_KEY', '', { error: 'not_rollekatalog_mode', code: 'not_rollekatalog_mode' }],
    ['a blank URL: switched off', 'ROLLEKATALOG_URL', '', { error: 'not_rollekatalog_mode', code: 'not_rollekatalog_mode' }],
    ['an unusable URL: switched on but misconfigured', 'ROLLEKATALOG_URL', 'http://rk.example.dk', { error: 'not_configured', code: 'insecure_url' }],
  ])('claims mode with %s: 409, nothing runs or is audited', async (_l, name, value, body) => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv(name, value);
    const res = await POST(post());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(body);
    expect(mockRun).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('audits the run as a cron org_sync with its result', async () => {
    const r = result({ status: 'aborted', errorCode: 'removal_threshold' });
    mockRun.mockResolvedValueOnce(r);
    expect((await POST(post())).status).toBe(502);
    expect(audit).toHaveBeenCalledWith({ kind: 'org_sync', trigger: 'cron', result: r });
  });

  it('a crashing sync is a JSON 500 without the error text', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockRun.mockRejectedValue(new Error('connection to 10.1.2.3 refused'));
    const res = await POST(post());
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('10.1.2.3');
    err.mockRestore();
  });
});
