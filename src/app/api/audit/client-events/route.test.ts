import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn().mockResolvedValue(new Headers()) }));
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock('@/lib/authz/principal', () => ({ resolvePrincipal: vi.fn() }));
// Only the write is replaced: validateEvent stays real, so the catalogue is really applied.
vi.mock('@/lib/db', () => ({ db: {}, pool: { query: vi.fn(), connect: vi.fn() } }));
vi.mock('@/lib/audit/dropped', () => ({ noteDroppedEvents: vi.fn() }));
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordServerEvent: vi.fn(),
  resolveActorSnapshot: vi.fn().mockResolvedValue({ name: null, orgUnitUuid: null }),
}));

import { POST } from './route';
import { auth } from '@/lib/auth';
import { resolvePrincipal } from '@/lib/authz/principal';
import { recordServerEvent, resolveActorSnapshot, validateEvent } from '@/lib/audit/record';
import { noteDroppedEvents } from '@/lib/audit/dropped';
import { pool } from '@/lib/db';
import { __resetClientEventBudgets, RATE_LIMIT_EVENTS } from '@/lib/audit/client-ingest';
import { makeJsonReq, makePrincipal, NO_PARAMS } from '@/test/helpers';

const mockSession = vi.mocked(auth.api.getSession);
const mockResolve = vi.mocked(resolvePrincipal);
const mockRecord = vi.mocked(recordServerEvent);
const mockCount = vi.mocked(pool.query) as unknown as ReturnType<typeof vi.fn>;
/** What the 24 h count query returns: how many client events the user already has. */
const alreadyStored = (n: number) => mockCount.mockResolvedValue({ rows: [{ n: String(n) }], rowCount: 1 });

const MEETING = '11111111-2222-4333-8444-555555555555';
const EVENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LOST_ID = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const id = (i: number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(i).padStart(12, '0')}`;

const ev = (over: Record<string, unknown> = {}) => ({
  clientEventId: EVENT_ID,
  occurredAt: new Date().toISOString(),
  type: 'meeting.delete',
  entityId: MEETING,
  details: {},
  ...over,
});
const batch = (n: number, off = 0) => Array.from({ length: n }, (_, i) => ev({ clientEventId: id(off + i) }));
const send = (body: unknown) => POST(makeJsonReq('http://localhost/api/audit/client-events', 'POST', body), NO_PARAMS);
const recorded = () => mockRecord.mock.calls.map((c) => c[1] as unknown as Record<string, unknown>);

beforeEach(() => {
  __resetClientEventBudgets();
  mockSession.mockReset().mockResolvedValue({ user: { id: 'user-123' }, session: { id: 's1' } } as never);
  mockResolve.mockReset().mockResolvedValue(makePrincipal());
  mockRecord.mockReset().mockResolvedValue({ status: 'stored' });
  mockCount.mockReset();
  alreadyStored(0);
  vi.mocked(noteDroppedEvents).mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('POST /api/audit/client-events', () => {
  it('401 without a session and 403 for a disabled user; nothing recorded', async () => {
    mockSession.mockResolvedValueOnce(null as never);
    expect((await send({ events: [ev()] })).status).toBe(401);
    mockResolve.mockResolvedValue(makePrincipal({ disabled: true, capabilities: [], roles: [] }));
    expect((await send({ events: [ev()] })).status).toBe(403);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('records the events with the session as actor, the actor looked up once, and answers {accepted} only', async () => {
    const snapshot = { name: 'Anna', orgUnitUuid: null };
    vi.mocked(resolveActorSnapshot).mockClear().mockResolvedValue(snapshot);
    const res = await send({ events: [ev({ type: 'meeting.recording_start' }), ev({ clientEventId: id(1), type: 'meeting.minutes_save', outcome: 'error' })] });
    expect(await res.json()).toEqual({ accepted: 2 });
    expect(recorded()[0]).toMatchObject({ type: 'meeting.recording_start', source: 'client', actorUserId: 'user-123', entityId: MEETING, clientEventId: EVENT_ID });
    expect(recorded()[0].clientOccurredAt).toBeInstanceOf(Date);
    // A reported failure is passed on as outcome error; no outcome means success (the default).
    expect(recorded().map((i) => i.outcome)).toEqual([undefined, 'error']);
    for (const i of recorded()) expect(validateEvent(i as never).ok).toBe(true);
    expect(resolveActorSnapshot).toHaveBeenCalledExactlyOnceWith('user-123');
    for (const call of mockRecord.mock.calls) expect(call[2]).toEqual({ actor: snapshot });
  });

  it.each([
    ['meeting.minutes_view', {}],
    ['meeting.minutes_version', { versionNumber: 2, action: 'restore' }],
    ['meeting.minutes_version_prune', { prunedCount: 2 }],
    ['meeting.metadata_edit', { field: 'participants', count: 3 }],
    ['meeting.audio_delete', { trigger: 'auto_generate' }],
  ])('%s (an action, never content) is recorded', async (type, details) => {
    expect(await (await send({ events: [ev({ type, details })] })).json()).toEqual({ accepted: 1 });
    expect(recorded()[0]).toMatchObject({ type, details });
  });

  it.each([
    ['a denied or invented outcome', [ev({ outcome: 'denied' }), ev({ outcome: 'forbidden' }), ev({ outcome: 5 })]],
    ['an actor / ip / source / time field', [{ ...ev(), actorUserId: 'x' }, { ...ev(), ip: '1.2.3.4' }, { ...ev(), source: 'server' }, { ...ev(), occurred_at: 'x' }]],
    ['a non-meeting type', ['auth.login_failed', 'export.download', 'authz.denied', 'audit.events_dropped'].map((type) => ev({ type }))],
    ['a type that is not reported (status change, rename)', [ev({ type: 'meeting.status_change', details: { fromStatus: 'review' } }), ev({ type: 'meeting.rename' })]],
    [
      'content-like details',
      [
        ev({ type: 'meeting.metadata_edit', details: { field: 'participants', count: 2, participants: ['Jens', 'Mette'] } }),
        ev({ type: 'meeting.metadata_edit', details: { field: 'Jensens barn' } }),
        ev({ type: 'meeting.minutes_version', details: { versionNumber: 2, action: 'Gendannet efter Jensens ønske' } }),
        ev({ type: 'meeting.minutes_view', details: { title: 'Budgetmøde' } }),
        ev({ type: 'meeting.audio_delete', details: { trigger: 'ttl' } }),
      ],
    ],
    ['malformed ids or time', [ev({ entityId: 'not-a-uuid' }), ev({ clientEventId: 'nope' }), ev({ occurredAt: 'yesterday' })]],
  ])('400 and nothing recorded for %s', async (_label, events) => {
    for (const e of events as unknown[]) expect((await send({ events: [e] })).status).toBe(400);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('refuses a whole batch with one invalid event, an empty list, more than 50 events and non-JSON; 50 is fine', async () => {
    expect((await send({ events: [ev(), ev({ clientEventId: id(1), details: { x: 1 } })] })).status).toBe(400);
    expect((await send({ events: [] })).status).toBe(400);
    expect((await send({ events: batch(51) })).status).toBe(400);
    expect((await send({ events: [ev()], actorUserId: 'someone-else' })).status).toBe(400);
    const raw = new Request('http://localhost/api/audit/client-events', { method: 'POST', body: '{nope' });
    expect((await POST(raw as never, NO_PARAMS)).status).toBe(400);
    expect(mockRecord).not.toHaveBeenCalled();
    expect(await (await send({ events: batch(50) })).json()).toEqual({ accepted: 50 });
  });

  it('413 above 32 KB: declared, understated by Content-Length, or chunked (reading stops at the cap)', async () => {
    expect((await send({ events: [ev()], pad: 'x'.repeat(33 * 1024) })).status).toBe(413);
    const big = JSON.stringify({ events: [ev()], pad: 'x'.repeat(40 * 1024) });
    const lying = new NextRequest('http://localhost/api/audit/client-events', { method: 'POST', body: big, headers: { 'content-length': '10' } });
    expect((await POST(lying, NO_PARAMS)).status).toBe(413);
    let pulled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(8 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull: (c) => (++pulled > 1000 ? c.close() : c.enqueue(chunk)),
    });
    const chunked = new NextRequest('http://localhost/api/audit/client-events', { method: 'POST', body: stream, duplex: 'half' } as never);
    expect(chunked.headers.get('content-length')).toBeNull();
    expect((await POST(chunked, NO_PARAMS)).status).toBe(413);
    expect(pulled).toBeLessThan(20);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('keeps a plausible client time and replaces one more than 7 days old', async () => {
    const claimed = new Date(Date.now() - 3600_000).toISOString();
    await send({ events: [ev({ occurredAt: claimed }), ev({ clientEventId: id(1), occurredAt: new Date(Date.now() - 8 * 86400_000).toISOString() })] });
    const times = recorded().map((i) => (i.clientOccurredAt as Date).getTime());
    expect(new Date(times[0]).toISOString()).toBe(claimed);
    expect(Math.abs(times[1] - Date.now())).toBeLessThan(5000);
  });

  it('a duplicate is success; a dropped write is 503 (the client keeps the batch); a throw is a 500 that echoes nothing', async () => {
    mockRecord.mockResolvedValue({ status: 'duplicate' });
    expect(await (await send({ events: [ev()] })).json()).toEqual({ accepted: 1 });
    mockRecord.mockResolvedValue({ status: 'dropped', code: 'db_error' });
    const dropped = await send({ events: [ev()] });
    expect(dropped.status).toBe(503);
    expect(JSON.stringify(await dropped.json())).not.toContain(MEETING);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockRecord.mockRejectedValue(new Error('Sag om Jensens barn'));
    const thrown = await send({ events: [ev()] });
    expect(thrown.status).toBe(500);
    expect(JSON.stringify(await thrown.json())).not.toContain('Jensen');
  });

  it('rate limits per user with Retry-After and counts the refused events as audit.events_dropped', async () => {
    for (let sent = 0; sent < RATE_LIMIT_EVENTS; sent += 50) expect((await send({ events: batch(50, sent) })).status).toBe(200);
    expect(noteDroppedEvents).not.toHaveBeenCalled();
    const limited = await send({ events: batch(2, 9000) });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(noteDroppedEvents).toHaveBeenCalledWith('user-123', 'rate_limit', 2, expect.anything());
    // Another user has a separate budget.
    mockSession.mockResolvedValue({ user: { id: 'user-999' }, session: { id: 's2' } } as never);
    mockResolve.mockResolvedValue(makePrincipal({ userId: 'user-999' }));
    expect((await send({ events: batch(1, 9999) })).status).toBe(200);
  });

  describe('daily cap', () => {
    it.each<[number, number, { accepted: number; capped?: boolean; refused?: number }]>([
      [19995, 5, { accepted: 5 }],
      [19998, 5, { accepted: 2, capped: true, refused: 3 }],
      [20000, 3, { accepted: 0, capped: true, refused: 3 }],
    ])('with %i stored, a batch of %i answers %j, oldest first, and counts what it refused', async (stored, n, body) => {
      alreadyStored(stored);
      const res = await send({ events: batch(n) });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json).toEqual(body);
      expect(recorded().map((i) => i.clientEventId)).toEqual(batch(n).slice(0, body.accepted).map((e) => e.clientEventId));
      if (body.refused) expect(noteDroppedEvents).toHaveBeenCalledWith('user-123', 'daily_cap', body.refused, expect.anything());
      else expect(noteDroppedEvents).not.toHaveBeenCalled();
      expect(JSON.stringify(json)).not.toContain(EVENT_ID);
    });

    it('honours AUDIT_CLIENT_EVENTS_DAILY_CAP and passes it as the scan limit', async () => {
      vi.stubEnv('AUDIT_CLIENT_EVENTS_DAILY_CAP', '10');
      alreadyStored(8);
      expect(await (await send({ events: batch(4) })).json()).toEqual({ accepted: 2, capped: true, refused: 2 });
      expect((mockCount.mock.calls[0] as [string, unknown[]])[1]).toEqual(['user-123', 10]);
    });

    it('fails closed: a failing or unreadable count is a 503 that echoes nothing, and nothing is stored', async () => {
      mockCount.mockRejectedValueOnce(new Error('connection to 10.1.2.3 refused'));
      const res = await send({ events: [ev()] });
      expect(res.status).toBe(503);
      expect(JSON.stringify(await res.json())).not.toContain('10.1.2.3');
      mockCount.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      expect((await send({ events: [ev()] })).status).toBe(503);
      expect(mockRecord).not.toHaveBeenCalled();
    });
  });
});

describe('events the browser lost (droppedLocally)', () => {
  const lost = (count = 4, clientEventId = LOST_ID) => ({ count, clientEventId });

  it('records one self-reported audit.events_dropped (client_outbox), with or without events in the batch', async () => {
    expect(await (await send({ events: [ev()], droppedLocally: lost() })).json()).toEqual({ accepted: 1 });
    expect(recorded()[1]).toMatchObject({
      type: 'audit.events_dropped',
      source: 'client',
      actorUserId: 'user-123',
      clientEventId: LOST_ID,
      details: { reason: 'client_outbox', count: 4 },
    });
    expect(validateEvent(recorded()[1] as never)).toMatchObject({ ok: true });
    expect(await (await send({ events: [], droppedLocally: lost(2) })).json()).toEqual({ accepted: 0 });
    expect(mockRecord).toHaveBeenCalledTimes(3);
  });

  it('costs one event against the daily cap: beyond it the report is dropped, counted and acknowledged', async () => {
    alreadyStored(19999);
    expect(await (await send({ events: [], droppedLocally: lost() })).json()).toEqual({ accepted: 0 });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    mockRecord.mockClear();
    alreadyStored(20000);
    const res = await send({ events: [ev()], droppedLocally: lost() });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accepted: 0, capped: true, refused: 2 });
    expect(mockRecord).not.toHaveBeenCalled();
    expect(noteDroppedEvents).toHaveBeenCalledWith('user-123', 'daily_cap', 1, expect.anything());
  });

  it('a flood of reports with fresh ids is rate limited (429) like any other event', async () => {
    for (let i = 0; i < RATE_LIMIT_EVENTS; i += 1) await send({ events: [], droppedLocally: lost(1, id(i)) });
    expect((await send({ events: [], droppedLocally: lost(1, id(RATE_LIMIT_EVENTS)) })).status).toBe(429);
    expect(mockRecord).toHaveBeenCalledTimes(RATE_LIMIT_EVENTS);
    expect(noteDroppedEvents).toHaveBeenCalledWith('user-123', 'rate_limit', 1, expect.anything());
  });

  it('stays strict: positive integer count, uuid id, no extra keys', async () => {
    for (const bad of [lost(0), lost(1.5), lost(4, 'not-a-uuid'), { ...lost(), reason: 'daily_cap' }]) {
      expect((await send({ events: [ev()], droppedLocally: bad })).status).toBe(400);
    }
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('answers 503 when the report cannot be stored, so the browser keeps it', async () => {
    mockRecord.mockResolvedValueOnce({ status: 'stored' }).mockResolvedValueOnce({ status: 'dropped', code: 'db_error' });
    expect((await send({ events: [ev()], droppedLocally: lost() })).status).toBe(503);
  });
});

it('an unknown event type (rolling deploy) is a 400 with code unknown_event_type; a malformed event has no code', async () => {
  const res = await send({ events: [ev(), ev({ type: 'meeting.something_new', clientEventId: id(1) })] });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: 'Invalid request', code: 'unknown_event_type' });
  expect(await (await send({ events: [ev({ details: { x: 1 } })] })).json()).toEqual({ error: 'Invalid request' });
  expect(mockRecord).not.toHaveBeenCalled();
});
