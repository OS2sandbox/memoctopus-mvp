import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {}, pool: { query: vi.fn(), connect: vi.fn() } }));
const recordEvent = vi.fn();
vi.mock('./record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./record')>()),
  recordEvent: (...a: unknown[]) => recordEvent(...a),
}));

import { __droppedSize, __resetDroppedEvents, DROPPED_WINDOW_MS, noteDroppedEvents } from './dropped';
import { validateEvent } from './record';

const T0 = 1_000_000;
const counts = () => recordEvent.mock.calls.map((c) => (c[0] as { details: { count: number } }).details.count);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  recordEvent.mockReset().mockResolvedValue({ status: 'stored' });
  __resetDroppedEvents();
});
afterEach(() => vi.useRealTimers());

describe('noteDroppedEvents (a skipped event is counted, never silent)', () => {
  it('reports the first drop at once as a valid system event with a count and the request ip and user agent', () => {
    const req = { headers: new Headers({ 'x-forwarded-for': '203.0.113.7', 'user-agent': 'TestBrowser/1' }) };
    noteDroppedEvents('u1', 'daily_cap', 5, req, T0);
    const [event, opts] = recordEvent.mock.calls[0];
    expect(event).toEqual({ type: 'audit.events_dropped', source: 'system', actorUserId: 'u1', details: { reason: 'daily_cap', count: 5 } });
    expect(validateEvent(event)).toMatchObject({ ok: true });
    expect(opts).toMatchObject({ context: { ip: '203.0.113.7', userAgent: 'TestBrowser/1' } });
  });

  it('adds up further drops inside the window and reports them once when it ends; a later drop is reported at once', async () => {
    noteDroppedEvents('u1', 'rate_limit', 1, undefined, T0);
    noteDroppedEvents('u1', 'rate_limit', 2, undefined, T0 + 1_000);
    noteDroppedEvents('u1', 'rate_limit', 4, undefined, T0 + 2_000);
    expect(counts()).toEqual([1]);
    await vi.advanceTimersByTimeAsync(DROPPED_WINDOW_MS);
    expect(counts()).toEqual([1, 6]);
    noteDroppedEvents('u1', 'rate_limit', 3, undefined, T0 + 2 * DROPPED_WINDOW_MS + 1);
    expect(counts()).toEqual([1, 6, 3]);
  });

  it('keeps people and reasons apart, and is bounded in memory', () => {
    noteDroppedEvents('u1', 'daily_cap', 1, undefined, T0);
    noteDroppedEvents('u2', 'daily_cap', 1, undefined, T0);
    noteDroppedEvents('u1', 'rate_limit', 1, undefined, T0);
    expect(recordEvent).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 2_100; i++) noteDroppedEvents(`u${i}`, 'daily_cap', 1, undefined, T0 + i);
    expect(__droppedSize()).toBeLessThanOrEqual(2_000);
  });

  it('never throws, ignores nothing-to-report, and survives a failing write', async () => {
    recordEvent.mockRejectedValue(new Error('db down'));
    expect(() => noteDroppedEvents('u1', 'daily_cap', 1, undefined, T0)).not.toThrow();
    noteDroppedEvents('u1', 'daily_cap', 0, undefined, T0);
    noteDroppedEvents('', 'daily_cap', 1, undefined, T0);
    await vi.advanceTimersByTimeAsync(0);
    expect(recordEvent).toHaveBeenCalledTimes(1);
  });
});
