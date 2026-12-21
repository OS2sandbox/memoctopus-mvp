import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock('@/lib/audit/prune', () => ({ pruneAuditEvents: vi.fn() }));
vi.mock('@/lib/audit/record', () => ({ recordEvent: vi.fn(), recordServerEvent: vi.fn() }));

import { NextRequest } from 'next/server';
import { POST } from './route';
import { pruneAuditEvents } from '@/lib/audit/prune';
import { recordEvent, recordServerEvent } from '@/lib/audit/record';

const SECRET = 'cron-secret-value';
const mockPrune = vi.mocked(pruneAuditEvents);
const post = (secret: string | null = SECRET) =>
  POST(new NextRequest('http://localhost/api/internal/audit/prune', { method: 'POST', headers: secret === null ? {} : { 'x-cron-secret': secret } }));

beforeEach(() => {
  vi.stubEnv('INTERNAL_CRON_SECRET', SECRET);
  vi.stubEnv('AUDIT_RETENTION_DAYS', '90');
  mockPrune.mockReset().mockResolvedValue(7);
});
afterEach(() => vi.unstubAllEnvs());

describe('POST /api/internal/audit/prune', () => {
  it('404 without INTERNAL_CRON_SECRET; 401 for a missing, wrong or near-miss secret; nothing is deleted', async () => {
    vi.stubEnv('AUDIT_RETENTION_DAYS', '');
    for (const secret of [null, 'nope', `${SECRET}x`]) {
      const res = await post(secret);
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain(SECRET);
    }
    vi.stubEnv('INTERNAL_CRON_SECRET', '');
    expect((await post()).status).toBe(404);
    expect(mockPrune).not.toHaveBeenCalled();
  });

  it.each([
    ['90', 90],
    ['', 365],
    ['abc', 365],
    ['-5', 365],
  ])('AUDIT_RETENTION_DAYS=%j prunes with %i days and reports the count (pruneAuditEvents records the event)', async (v, days) => {
    vi.stubEnv('AUDIT_RETENTION_DAYS', v);
    expect(await (await post()).json()).toEqual({ pruned: 7, retentionDays: days });
    expect(mockPrune).toHaveBeenCalledWith({ olderThanDays: days });
    expect(recordEvent).not.toHaveBeenCalled();
    expect(recordServerEvent).not.toHaveBeenCalled();
  });

  it.each(['0', 'off', 'never', 'FOREVER'])('is a no-op for the explicit opt-out %s (keep forever)', async (v) => {
    vi.stubEnv('AUDIT_RETENTION_DAYS', v);
    expect(await (await post()).json()).toEqual({ pruned: 0, disabled: true });
    expect(mockPrune).not.toHaveBeenCalled();
  });

  it('a failing prune is a JSON 500 without the error text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPrune.mockRejectedValue(new Error('connection to 10.1.2.3 refused'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('10.1.2.3');
  });
});
