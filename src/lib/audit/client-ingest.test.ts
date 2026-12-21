// The route test (api/audit/client-events) covers the envelope, the clamp and the limits through
// the route; this file pins the pieces it cannot see: the time window bounds, the type list, the
// rate-limit window and the daily-count query.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';
import { meetingEvents } from './events/meeting';
import {
  clampClientTime,
  clientEventsBody,
  RATE_LIMIT_EVENTS,
  RATE_LIMIT_WINDOW_MS,
  takeClientEventBudget,
  countRecentClientEvents,
  remainingClientEventsToday,
  __resetClientEventBudgets,
} from './client-ingest';

const NOW = new Date('2026-10-05T12:00:00.000Z');

afterEach(() => vi.unstubAllEnvs());

it('clampClientTime keeps [now - 7 days, now + 5 minutes] and replaces anything else with the server time', () => {
  for (const t of ['2026-09-28T12:00:01.000Z', '2026-10-05T12:04:59.000Z']) expect(clampClientTime(t, NOW).toISOString()).toBe(t);
  for (const t of ['2026-09-28T11:59:59.000Z', '2026-10-05T12:05:01.000Z', 'garbage']) expect(clampClientTime(t, NOW)).toBe(NOW);
});

it('the body accepts exactly the meeting.* types and only the outcomes success and error', () => {
  expect([...clientEventsBody.shape.events.element.shape.type.options].sort()).toEqual(Object.keys(meetingEvents).sort());
  const base = { clientEventId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', occurredAt: NOW.toISOString(), type: 'meeting.delete', entityId: '11111111-2222-4333-8444-555555555555' };
  const parse = (extra: Record<string, unknown>) => clientEventsBody.safeParse({ events: [{ ...base, ...extra }] }).success;
  for (const outcome of [undefined, 'success', 'error']) expect(parse({ outcome })).toBe(true);
  for (const outcome of ['denied', 'ok', '', 1, null]) expect(parse({ outcome })).toBe(false);
});

it('takeClientEventBudget allows up to the limit per window and user, then returns seconds to wait, then resets', () => {
  __resetClientEventBudgets();
  expect(takeClientEventBudget('u', RATE_LIMIT_EVENTS, 1000)).toBeNull();
  expect(takeClientEventBudget('u', 1, 2000)).toBe(59);
  expect(takeClientEventBudget('other', 1, 2000)).toBeNull();
  expect(takeClientEventBudget('u', 1, 1000 + RATE_LIMIT_WINDOW_MS)).toBeNull();
});

describe('daily count', () => {
  it('runs one bounded query over this user, source client and the last 24 h', async () => {
    const { runner, calls } = makeFakeRunner(() => [{ n: '12' }]);
    expect(await countRecentClientEvents('u1', 2000, runner)).toBe(12);
    const sql = calls[0].sql.replace(/\s+/g, ' ');
    for (const part of ['public.audit_events', 'actor_user_id = $1', "source = 'client'", "interval '24 hours'", 'LIMIT $2']) expect(sql).toContain(part);
    expect(calls[0].params).toEqual(['u1', 2000]);
  });

  it('throws on a failed or unreadable count', async () => {
    await expect(countRecentClientEvents('u', 5, makeFakeRunner(() => { throw new Error('boom'); }).runner)).rejects.toThrow('boom');
    await expect(countRecentClientEvents('u', 5, makeFakeRunner(() => []).runner)).rejects.toThrow();
  });

  it('remaining = cap - used, never negative, default cap 20000', async () => {
    const remaining = (n: number) => remainingClientEventsToday('u', makeFakeRunner(() => [{ n }]).runner);
    expect(await remaining(0)).toBe(20000);
    expect(await remaining(19999)).toBe(1);
    expect(await remaining(25000)).toBe(0);
    vi.stubEnv('AUDIT_CLIENT_EVENTS_DAILY_CAP', '100');
    expect(await remaining(40)).toBe(60);
  });
});
