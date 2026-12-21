// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { addToOutbox, OutboxEvent } from './outbox';

type WireEvent = Parameters<typeof addToOutbox>[1];
type QueuedEvent = WireEvent & Partial<Pick<OutboxEvent, 'attempts'>> & { owner?: string };

const h = vi.hoisted(() => ({
  queue: [] as QueuedEvent[],
  available: true,
  addFails: false,
  failed: [] as string[][],
  dropped: [] as Array<{ count: number; clientEventId: string }>,
}));
const droppedTotal = () => h.dropped.reduce((sum, e) => sum + e.count, 0);

// Like the real per-user outbox: a user only takes their own events; a loss is its own entry,
// removed only by the ids the server confirmed.
vi.mock('./outbox', () => ({
  outboxAvailable: () => h.available,
  addToOutbox: vi.fn(async (u: string, ev: WireEvent) => {
    if (h.addFails) throw new Error('quota');
    h.queue.push({ ...ev, attempts: 0, owner: u });
    return true;
  }),
  takeDue: vi.fn(async (u: string, limit: number) => h.queue.filter((e) => !e.owner || e.owner === u).slice(0, limit)),
  removeFromOutbox: vi.fn(async (_u: string, ids: string[]) => {
    h.queue = h.queue.filter((e) => !ids.includes(e.clientEventId));
  }),
  markFailed: vi.fn(async (_u: string, ids: string[]) => void h.failed.push(ids)),
  addDroppedLocally: vi.fn((_u: string, n: number) => {
    h.dropped = [...h.dropped, { count: n, clientEventId: crypto.randomUUID() }];
  }),
  getDroppedLocally: vi.fn(() => [...h.dropped]),
  clearDroppedLocally: vi.fn((_u: string, ids: string[]) => {
    h.dropped = h.dropped.filter((e) => !ids.includes(e.clientEventId));
  }),
}));

const MEETING = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const LOST = '11111111-1111-4111-8111-111111111111';

let c: typeof import('./client');
let fetchMock: ReturnType<typeof vi.fn>;

const respond = (status: number) => ({ ok: status >= 200 && status < 300, status }) as Response;
const unknownType = () => ({ ok: false, status: 400, json: async () => ({ error: 'Invalid request', code: 'unknown_event_type' }) }) as Response;
const bodies = () => fetchMock.mock.calls.map((call) => JSON.parse(call[1].body as string) as { events: WireEvent[]; droppedLocally?: unknown });
const sent = () => bodies().flatMap((b) => b.events);
const tick = (ms = 1500) => vi.advanceTimersByTimeAsync(ms);
const enqueue = (n: number, owner?: string) => {
  for (let i = 0; i < n; i++) {
    h.queue.push({ clientEventId: `e-${owner ?? ''}${i}`, owner, type: 'meeting.delete', entityId: MEETING, details: {}, occurredAt: new Date().toISOString() });
  }
};
const setUser = async (u: string) => (await import('@/lib/storage/scope')).setStorageUserId(u);
const visibility = (state: 'hidden' | 'visible') => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};

async function load(userId: string | null = 'user-1') {
  c?.__resetAuditClient();
  vi.resetModules();
  const scope = await import('@/lib/storage/scope');
  scope.__resetStorageScope();
  if (userId) scope.setStorageUserId(userId);
  c = await import('./client');
}

beforeEach(async () => {
  vi.useFakeTimers();
  Object.assign(h, { queue: [], available: true, addFails: false, failed: [], dropped: [] });
  fetchMock = vi.fn(async () => respond(200));
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  await load();
});
afterEach(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  c.__resetAuditClient();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('delivery', () => {
  it('queues an event and delivers only the wire fields with keepalive, removing it after a 2xx', async () => {
    c.reportAuditEvent('meeting.minutes_version_prune', MEETING, { prunedCount: 2 });
    await tick(0);
    expect(h.queue[0]).toMatchObject({ type: 'meeting.minutes_version_prune', entityId: MEETING, details: { prunedCount: 2 } });
    expect(h.queue[0].clientEventId).toMatch(/^[0-9a-f-]{36}$/);
    await tick();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/audit/client-events');
    expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'same-origin' });
    expect(Object.keys(sent()[0]).sort()).toEqual(['clientEventId', 'details', 'entityId', 'occurredAt', 'type']);
    expect(h.queue).toHaveLength(0);
  });

  it.each([500, 429, 401, 404, 405, 'network'] as const)('keeps the event and counts the attempt on %s (no isolation round)', async (outcome) => {
    fetchMock.mockImplementation(async () => {
      if (outcome === 'network') throw new Error('offline');
      return respond(outcome);
    });
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick();
    expect(h.queue).toHaveLength(1);
    expect(h.failed).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isolates a refused batch: only the offender is dropped, and it is counted and reported', async () => {
    c.reportAuditEvent('meeting.delete', MEETING);
    c.reportAuditEvent('meeting.transcript_delete', OTHER);
    await tick(0);
    const first = h.queue[0].clientEventId;
    fetchMock.mockImplementation(async (_u: string, init: RequestInit) => {
      const events = JSON.parse(init.body as string).events as Array<{ clientEventId: string }>;
      return respond(events.length > 1 || events[0]?.clientEventId === first ? 400 : 200);
    });
    await tick();
    expect(h.queue).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(4); // batch, each alone, then the loss report
    expect(bodies()[3]).toEqual({ events: [], droppedLocally: { count: 1, clientEventId: expect.any(String) } });
    expect(h.dropped).toEqual([]);
  });

  it('waits while offline, then sends on the online event and retries from the periodic timer', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    fetchMock.mockResolvedValueOnce(respond(503));
    window.dispatchEvent(new Event('online'));
    await tick(0);
    expect(h.queue).toHaveLength(1);
    await tick(30_000);
    expect(h.queue).toHaveLength(0);
  });

  it('startAuditReporting delivers what an earlier page load left, at most 50 events per request', async () => {
    enqueue(120);
    c.startAuditReporting('user-1');
    await tick();
    expect(bodies().map((b) => b.events.length)).toEqual([50, 50, 20]);
    expect(h.queue).toHaveLength(0);
  });

  it('never throws when the outbox fails; the lost event is counted and reported', async () => {
    h.addFails = true;
    expect(() => c.reportAuditEvent('meeting.delete', MEETING)).not.toThrow();
    await tick(2000);
    expect(bodies()).toEqual([{ events: [], droppedLocally: { count: 1, clientEventId: expect.any(String) } }]);
    expect(h.dropped).toEqual([]);
  });

  it('does nothing without IndexedDB or without a known user', async () => {
    h.available = false;
    c.reportAuditEvent('meeting.delete', MEETING);
    c.startAuditReporting('user-1');
    await tick(2000);
    h.available = true;
    await load(null);
    c.reportAuditEvent('meeting.delete', MEETING);
    await expect(c.flushAuditNow()).resolves.toBeUndefined();
    await tick(2000);
    expect(h.queue).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('one queue per user', () => {
  it("never posts one user's queue under the next user's session: it waits for the owner's next login", async () => {
    c.reportAuditEvent('meeting.minutes_save', MEETING); // held in memory by coalescing
    c.reportAuditEvent('meeting.delete', OTHER);
    await setUser('user-2');
    await tick(c.COALESCE_WINDOW_MS + 5000);
    await c.flush('user-1');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.queue).toHaveLength(2);

    await setUser('user-1');
    c.startAuditReporting('user-1');
    await tick();
    expect(sent().map((e) => e.type).sort()).toEqual(['meeting.delete', 'meeting.minutes_save']);
  });

  it("keeps a debounce per user: scheduling for one user does not swallow another user's flush", async () => {
    enqueue(1, 'user-2');
    c.startAuditReporting('user-1');
    await setUser('user-2');
    c.startAuditReporting('user-2');
    await tick();
    expect(sent().map((e) => e.clientEventId)).toEqual(['e-user-20']);
  });

  it('stops draining mid-flush when the signed-in user changes', async () => {
    enqueue(120);
    fetchMock.mockImplementation(async () => {
      await setUser('user-2');
      return respond(200);
    });
    await c.flush('user-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.queue).toHaveLength(70);
  });
});

describe('coalescing and repeats', () => {
  it('sends one edit event per meeting, type and field per 30 s window, carrying the last details', async () => {
    for (let i = 0; i < 20; i++) c.reportAuditEvent('meeting.minutes_save', MEETING);
    c.reportAuditEvent('meeting.minutes_save', OTHER);
    c.reportAuditEvent('meeting.metadata_edit', MEETING, { field: 'participants', count: 2 });
    c.reportAuditEvent('meeting.metadata_edit', MEETING, { field: 'participants', count: 5 });
    c.reportAuditEvent('meeting.metadata_edit', MEETING, { field: 'title' });
    expect(h.queue).toHaveLength(0);
    await tick(31_500);
    expect(sent().map((e) => [e.type, e.entityId, e.details]).sort()).toEqual(
      [
        ['meeting.metadata_edit', MEETING, { field: 'participants', count: 5 }],
        ['meeting.metadata_edit', MEETING, { field: 'title' }],
        ['meeting.minutes_save', MEETING, {}],
        ['meeting.minutes_save', OTHER, {}],
      ].sort(),
    );
    c.reportAuditEvent('meeting.minutes_save', MEETING); // a new window
    await tick(31_500);
    expect(sent()).toHaveLength(5);
  });

  it.each(['pagehide', 'hidden'] as const)('writes held events out at once on %s, so closing the tab loses nothing', async (how) => {
    c.reportAuditEvent('meeting.minutes_save', MEETING);
    if (how === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    else visibility('hidden');
    await tick(10);
    expect(sent().map((e) => e.type)).toEqual(['meeting.minutes_save']);
    await tick(40_000);
    expect(sent()).toHaveLength(1);
  });

  it.each(['meeting.audio_delete', 'meeting.minutes_view', 'meeting.transcript_view', 'meeting.audio_play'] as const)(
    'collapses a repeated %s of one meeting inside 60 s and reports again later',
    async (type) => {
      c.reportAuditEvent(type, MEETING);
      c.reportAuditEvent(type, MEETING);
      c.reportAuditEvent(type, OTHER);
      await tick();
      expect(sent().map((e) => e.entityId)).toEqual([MEETING, OTHER]);
      await tick(61_000);
      c.reportAuditEvent(type, MEETING);
      await tick();
      expect(sent()).toHaveLength(3);
    },
  );

  it('never collapses distinct actions: recording steps, versions and deletes are all reported', async () => {
    for (let i = 0; i < 2; i++) {
      c.reportAuditEvent('meeting.recording_pause', MEETING);
      c.reportAuditEvent('meeting.minutes_version', MEETING, { versionNumber: 2, action: 'restore' });
      c.reportAuditEvent('meeting.delete', MEETING);
    }
    await tick();
    expect(sent()).toHaveLength(6);
  });
});

describe('outcome and retract', () => {
  it('only an error goes on the wire as an outcome, and it never merges with a success (coalescing or repeat check)', async () => {
    for (const outcome of ['success', 'error', 'success', 'error'] as const) {
      c.reportAuditEvent('meeting.minutes_save', MEETING, undefined, { outcome });
      c.reportAuditEvent('meeting.audio_delete', MEETING, { trigger: 'user' }, { outcome });
    }
    await tick(32_000);
    const outcomes = (type: string) => sent().filter((e) => e.type === type).map((e) => e.outcome ?? 'success').sort();
    expect(outcomes('meeting.minutes_save')).toEqual(['error', 'success']);
    expect(outcomes('meeting.audio_delete')).toEqual(['error', 'success']);
    expect(sent().map((e) => e.outcome)).not.toContain('success');
  });

  it('removes only that undelivered event and lets the same action be reported again', async () => {
    const retract = c.reportAuditEvent('meeting.audio_delete', MEETING, { trigger: 'auto_leave' });
    c.reportAuditEvent('meeting.delete', OTHER, { trigger: 'user' });
    await tick(0);
    retract!();
    await tick(0);
    expect(h.queue.map((e) => e.entityId)).toEqual([OTHER]);
    c.reportAuditEvent('meeting.audio_delete', MEETING, { trigger: 'user' }); // not swallowed as a repeat
    await tick(0);
    expect(h.queue).toHaveLength(2);
    // A coalesced or swallowed event has nothing to retract.
    expect(c.reportAuditEvent('meeting.minutes_save', MEETING)).toBeUndefined();
    expect(c.reportAuditEvent('meeting.audio_delete', MEETING, { trigger: 'user' })).toBeUndefined();
  });
});

describe('lost events (droppedLocally), rolling deploys and sign-out', () => {
  it('rides along with the next batch and is cleared only after a 2xx', async () => {
    h.dropped = [{ count: 7, clientEventId: LOST }];
    fetchMock.mockResolvedValueOnce(respond(503));
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick();
    expect(droppedTotal()).toBe(7);
    await tick(30_000);
    expect(bodies().at(-1)).toEqual({ events: [expect.anything()], droppedLocally: { count: 7, clientEventId: LOST } });
    expect(h.dropped).toEqual([]);
  });

  it('removes only what was reported when more were lost meanwhile', async () => {
    const later = '22222222-2222-4222-8222-222222222222';
    h.dropped = [{ count: 2, clientEventId: LOST }];
    fetchMock.mockImplementationOnce(async () => {
      h.dropped = [...h.dropped, { count: 3, clientEventId: later }];
      return respond(200);
    });
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick();
    expect(bodies()[1]).toEqual({ events: [], droppedLocally: { count: 3, clientEventId: later } });
    expect(h.dropped).toEqual([]);
  });

  it('an older server that refuses the report still gets the events', async () => {
    h.dropped = [{ count: 2, clientEventId: LOST }];
    fetchMock.mockImplementation(async (_u: string, init: RequestInit) => respond('droppedLocally' in JSON.parse(init.body as string) ? 400 : 200));
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick();
    expect(h.queue).toHaveLength(0);
    expect(droppedTotal()).toBe(2);
  });

  it('counts a user delete reported before any user is known and hands it to the next user; automatic deletes and other types are not counted', async () => {
    await load(null);
    c.reportAuditEvent('meeting.delete', MEETING, { trigger: 'user' });
    c.reportAuditEvent('meeting.audio_delete', MEETING);
    c.reportAuditEvent('meeting.transcript_delete', MEETING);
    c.reportAuditEvent('meeting.delete', MEETING, { trigger: 'auto_pagehide' });
    c.reportAuditEvent('meeting.audio_delete', MEETING, { trigger: 'auto_leave' });
    c.reportAuditEvent('meeting.minutes_view', MEETING);
    expect(h.queue).toHaveLength(0);
    await setUser('user-2');
    c.startAuditReporting('user-2');
    expect(droppedTotal()).toBe(3);
    await tick();
    expect(bodies()[0]).toMatchObject({ droppedLocally: { count: 3 } });
    expect(h.dropped).toEqual([]);
  });

  it('a rolling deploy: delivers the known events and keeps the unknown one queued without counting it as lost', async () => {
    fetchMock.mockImplementation(async (_u: string, init: RequestInit) => {
      const events = JSON.parse(init.body as string).events as Array<{ type: string }>;
      return events.some((e) => e.type === 'meeting.metadata_edit') ? unknownType() : respond(200);
    });
    c.reportAuditEvent('meeting.metadata_edit', OTHER, { field: 'title' });
    await tick(29_500);
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick(3_000);
    expect(sent().map((e) => e.type)).toContain('meeting.delete');
    expect(h.queue.map((e) => e.type)).toEqual(['meeting.metadata_edit']);
    expect(h.failed.length).toBeGreaterThan(0);
    expect(h.dropped).toEqual([]);
  });

  it('flushAuditNow (before sign-out) writes coalesced events out and delivers everything at once, without the debounce', async () => {
    c.reportAuditEvent('meeting.minutes_save', MEETING);
    c.reportAuditEvent('meeting.delete', OTHER);
    await tick(0);
    expect(fetchMock).not.toHaveBeenCalled();
    await c.flushAuditNow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent().map((e) => e.type).sort()).toEqual(['meeting.delete', 'meeting.minutes_save']);
  });

  it('flushAuditNow never waits longer than the timeout for a slow server, and never throws', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    c.reportAuditEvent('meeting.delete', MEETING);
    await tick(0);
    let done = false;
    void c.flushAuditNow().then(() => (done = true));
    await tick(1_900);
    expect(done).toBe(false);
    await tick(200);
    expect(done).toBe(true);
  });
});
