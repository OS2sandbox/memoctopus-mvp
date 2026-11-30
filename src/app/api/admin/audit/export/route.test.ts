import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock('@/lib/audit/record', async (orig) => ({ ...(await orig<typeof import('@/lib/audit/record')>()), recordServerEvent: vi.fn() }));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('@/lib/audit/query', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/query')>()),
  collectAuditEvents: vi.fn(),
}));

import { GET } from './route';
import { pool } from '@/lib/db';
import { AUDIT_EXPORT_MAX_ROWS } from '@/lib/audit/csv';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { recordServerEvent } from '@/lib/audit/record';
import { collectAuditEvents, type AuditEventRow } from '@/lib/audit/query';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, NO_PARAMS, makeJsonReq, makePrincipal } from '@/test/helpers';

const mockGetSession = vi.mocked(auth.api.getSession);
const mockResolve = vi.mocked(resolvePrincipal);
const mockRecord = vi.mocked(recordServerEvent);
const mockCollect = vi.mocked(collectAuditEvents);
const get = (qs = '') => GET(makeJsonReq(`http://localhost/api/admin/audit/export${qs}`, 'GET'), NO_PARAMS);

const CENTRAL = '11111111-1111-4111-8111-111111111111';
const row = (over: Partial<AuditEventRow> = {}): AuditEventRow => ({
  id: '5',
  occurredAt: new Date('2026-10-05T09:00:00.000Z'),
  source: 'server',
  eventType: 'export.download',
  outcome: 'success',
  actorUserId: 'u1',
  actorName: 'Anne',
  actorOrgUnitUuid: null,
  entityType: null,
  entityId: null,
  secondaryEntityType: null,
  secondaryEntityId: null,
  ipAddress: '10.0.0.1',
  userAgent: 'UA/1.0',
  requestId: null,
  details: {},
  clientOccurredAt: null,
  ...over,
});
const central = () => row({ id: '8', eventType: 'central_template.update', entityType: 'central_template', entityId: CENTRAL, details: { version: 2 } });

beforeEach(() => {
  mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  mockCollect.mockReset().mockResolvedValue({ rows: [row(), row({ id: '4' })], truncated: false });
  mockRecord.mockReset().mockResolvedValue({ status: 'stored' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/admin/audit/export (audit.export)', () => {
  it('401 without a session; 403 for a reader without audit.export (reading is not exporting)', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    expect((await get()).status).toBe(401);
    mockResolve.mockResolvedValue(makePrincipal({ capabilities: ['template.use', 'audit.read'] }));
    expect((await get()).status).toBe(403);
    expect(mockCollect).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('returns a CSV attachment with a BOM, and records audit.export with the row count BEFORE returning', async () => {
    const res = await get('?eventType=meeting.delete&outcome=denied&q=Mette%20%25');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="log-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-audit-truncated')).toBe('false');
    const bytes = new Uint8Array(await res.clone().arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM, which text() would strip
    const text = await res.text();
    expect(text.startsWith('Tidspunkt')).toBe(true);
    expect(text.split('\r\n')).toHaveLength(4);
    expect(mockCollect.mock.calls[0][0]).toMatchObject({ maxRows: AUDIT_EXPORT_MAX_ROWS, filters: { eventTypes: ['meeting.delete'], outcome: 'denied', q: 'Mette %' } });
    expect(mockRecord.mock.calls[0][1]).toEqual({ type: 'audit.export', actorUserId: FAKE_SESSION.user.id, details: { rowCount: 2, format: 'csv' } });
    // The searched name never reaches the event.
    expect(JSON.stringify(mockRecord.mock.calls[0][1])).not.toContain('Mette');
  });

  it('flags a truncated export in the header, the filename and the event', async () => {
    mockCollect.mockResolvedValue({ rows: [row()], truncated: true });
    const res = await get();
    expect(res.headers.get('x-audit-truncated')).toBe('true');
    expect(res.headers.get('content-disposition')).toMatch(/-afkortet\.csv"$/);
    expect(mockRecord.mock.calls[0][1]).toMatchObject({ details: { rowCount: 1, format: 'csv', truncated: true } });
  });

  it('refuses to hand out the file when the export cannot be recorded', async () => {
    mockRecord.mockResolvedValue({ status: 'dropped', code: 'db_error' });
    const res = await get();
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).not.toContain('csv');
    expect(await res.text()).not.toContain('Tidspunkt');
  });

  it('puts the change note in the last column, and refuses the export (unrecorded) when the notes cannot be fetched', async () => {
    mockCollect.mockResolvedValue({ rows: [central()], truncated: false });
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [{ template_id: CENTRAL, version: 2, change_note: 'Præciserer tonen.', template_name: 'Referat' }] } as never);
    const csv = await (await get()).text();
    expect(csv.split('\r\n')[0]).toContain('Ændringsbeskrivelse');
    expect(csv).toContain('Præciserer tonen.');

    mockRecord.mockClear();
    vi.mocked(pool.query).mockRejectedValueOnce(new Error('connection lost'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: expect.stringContaining('ændringsbeskrivelserne') });
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it.each(['?cursor=5', '?limit=10', '?q=', '?q=a%00b', '?outcome=bogus', '?eventType=nope', '?foo=1'])('400 for %s', async (qs) => {
    expect((await get(qs)).status).toBe(400);
    expect(mockCollect).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
