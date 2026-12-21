import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
vi.mock('@/lib/audit/query', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit/query')>()),
  listAuditEvents: vi.fn(),
}));

import { GET } from './route';
import { auth } from '@/lib/auth';
import { pool } from '@/lib/db';
import { resolvePrincipal } from '@/lib/authz/principal';
import { listAuditEvents, type AuditEventRow } from '@/lib/audit/query';
import { FAKE_PRINCIPAL_ADMIN, FAKE_SESSION, NO_PARAMS, makeJsonReq, makePrincipal } from '@/test/helpers';

const mockGetSession = vi.mocked(auth.api.getSession);
const mockResolve = vi.mocked(resolvePrincipal);
const mockList = vi.mocked(listAuditEvents);
const get = (qs = '') => GET(makeJsonReq(`http://localhost/api/admin/audit${qs}`, 'GET'), NO_PARAMS);

const ENTITY = '11111111-1111-4111-8111-111111111111';
const TEMPLATE = '33333333-3333-4333-8333-333333333333';

const row = (over: Partial<AuditEventRow> = {}): AuditEventRow => ({
  id: '5',
  occurredAt: new Date('2026-10-05T09:00:00.000Z'),
  source: 'server',
  eventType: 'export.download',
  outcome: 'success',
  actorUserId: 'u1',
  actorName: 'Anne',
  actorOrgUnitUuid: 'aaaa0000-0000-4000-8000-00000000000a',
  entityType: 'meeting',
  entityId: ENTITY,
  secondaryEntityType: null,
  secondaryEntityId: null,
  ipAddress: '10.0.0.1',
  userAgent: 'UA/1.0',
  requestId: 'r1',
  details: { format: 'pdf' },
  clientOccurredAt: null,
  ...over,
});
const templateRow = row({ id: '8', eventType: 'central_template.update', entityType: 'central_template', entityId: TEMPLATE, details: { version: 3 } });

beforeEach(() => {
  mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockResolve.mockReset().mockResolvedValue(FAKE_PRINCIPAL_ADMIN);
  mockList.mockReset().mockResolvedValue({ rows: [row()], nextCursor: '5' });
});

describe('GET /api/admin/audit (audit.read)', () => {
  it('401 without a session', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    expect((await get()).status).toBe(401);
    expect(mockList).not.toHaveBeenCalled();
  });

  it.each([
    ['a plain user', makePrincipal()],
    ['a template manager', makePrincipal({ capabilities: ['template.use', 'template.manage'] })],
    ['someone with export but not read', makePrincipal({ capabilities: ['template.use', 'audit.export'] })],
    ['a disabled administrator', { ...FAKE_PRINCIPAL_ADMIN, disabled: true }],
  ])('403 for %s', async (_l, principal) => {
    mockResolve.mockResolvedValue(principal);
    expect((await get()).status).toBe(403);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('returns whitelisted fields only (no user agent, unit or unknown column), the cursor and no-store', async () => {
    mockList.mockResolvedValue({ rows: [{ ...row(), clientEventId: 'x', extra: 'x' } as AuditEventRow], nextCursor: '5' });
    const res = await get('?limit=20');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.nextCursor).toBe('5');
    expect(body.events[0]).toMatchObject({ id: '5', occurredAt: '2026-10-05T09:00:00.000Z', entityId: ENTITY, ipAddress: '10.0.0.1' });
    for (const hidden of ['userAgent', 'actorOrgUnitUuid', 'clientEventId', 'extra']) expect(body.events[0]).not.toHaveProperty(hidden);
    expect(mockList).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
  });

  it('attaches the change note read from the changelog, and still returns the log when that lookup fails', async () => {
    mockList.mockResolvedValue({ rows: [templateRow, row({ id: '7' })], nextCursor: null });
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [{ template_id: TEMPLATE, version: 3, change_note: 'Mere formel tone.', template_name: 'Referat' }] } as never);
    const events = (await (await get()).json()).events;
    expect(events[0]).toMatchObject({ id: '8', changeNote: 'Mere formel tone.', templateName: 'Referat' });
    expect('changeNote' in events[1]).toBe(false);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(pool.query).mockRejectedValueOnce(new Error('boom'));
    const res = await get();
    expect(res.status).toBe(200);
    expect('changeNote' in (await res.json()).events[0]).toBe(false);
  });

  it('passes validated filters, a trimmed name search and the cursor to the query', async () => {
    await get(
      `?eventType=meeting.delete&eventType=meeting.recording_start&outcome=denied&source=client&actorUserId=u9&entityId=${ENTITY}` +
        `&from=2026-10-01T00:00:00.000Z&to=2026-10-05T23:59:59.999Z&cursor=100&q=${encodeURIComponent('  Mette %_ Æ  ')}`,
    );
    expect(mockList.mock.calls[0][0]).toMatchObject({
      cursor: '100',
      filters: {
        eventTypes: ['meeting.delete', 'meeting.recording_start'],
        actorUserId: 'u9',
        entityId: ENTITY,
        outcome: 'denied',
        source: 'client',
        q: 'Mette %_ Æ',
        from: new Date('2026-10-01T00:00:00.000Z'),
        to: new Date('2026-10-05T23:59:59.999Z'),
      },
    });
    expect((await get(`?q=${'x'.repeat(100)}`)).status).toBe(200);
  });

  it.each([
    ...['?q=', '?q=%20%20', `?q=${'x'.repeat(101)}`, '?q=a%00b', '?q=a&q=b', '?limit=0', '?limit=101', '?cursor=-1'],
    ...['?outcome=bogus', '?source=bogus', '?eventType=not.an.event', '?eventType=toString', '?entityId=nope'],
    ...['?actorUserId=has%20space', '?from=yesterday', '?to=2026-10-05', '?outcome=success&outcome=denied', '?foo=1'],
  ])('400 for %s', async (qs) => {
    expect((await get(qs)).status).toBe(400);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('a failing query is a JSON 500 that does not leak the error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockList.mockRejectedValue(new Error('relation "audit_events" does not exist'));
    const res = await get();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('audit_events');
  });
});
