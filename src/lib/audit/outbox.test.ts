import { beforeEach, describe, expect, it, vi } from 'vitest';

// A minimal in-memory stand-in for the idb calls outbox.ts uses (no IndexedDB in node).
const h = vi.hoisted(() => ({
  dbs: new Map<string, Map<string, Record<string, unknown>>>(),
  opened: [] as string[],
  failOpen: false,
  callbacks: new Map<string, { blocking?: () => void; terminated?: () => void }>(),
  closed: [] as string[],
}));

vi.mock('idb', () => ({
  openDB: vi.fn(async (name: string, _v: number, opts?: { upgrade?: (db: unknown) => void; blocking?: () => void; terminated?: () => void }) => {
    if (h.failOpen) throw new Error('blocked');
    h.opened.push(name);
    h.callbacks.set(name, { blocking: opts?.blocking, terminated: opts?.terminated });
    if (!h.dbs.has(name)) {
      h.dbs.set(name, new Map());
      opts?.upgrade?.({ createObjectStore: () => ({ createIndex: () => {} }) });
    }
    const rows = h.dbs.get(name)!;
    const byQueued = () => [...rows.values()].sort((a, b) => (a.queuedAt as number) - (b.queuedAt as number));
    return {
      close: () => void h.closed.push(name),
      count: async () => rows.size,
      transaction: () => ({
        store: {
          put: async (v: Record<string, unknown>) => void rows.set(v.clientEventId as string, { ...v }),
          get: async (k: string) => rows.get(k),
          delete: async (k: string) => void rows.delete(k),
          count: async () => rows.size,
          index: () => ({
            getAll: async () => byQueued().map((r) => ({ ...r })),
            getAllKeys: async (_q: unknown, n: number) => byQueued().slice(0, n).map((r) => r.clientEventId),
          }),
        },
        done: Promise.resolve(),
      }),
    };
  }),
}));

import {
  addDroppedLocally,
  addToOutbox,
  backoffMs,
  clearDroppedLocally,
  getDroppedLocally,
  markFailed,
  outboxAvailable,
  outboxDbName,
  OUTBOX_MAX_EVENTS,
  OUTBOX_TTL_MS,
  removeFromOutbox,
  takeDue,
  __resetOutbox,
} from './outbox';

const ev = (n: number) => ({ clientEventId: `id-${n}`, type: 'meeting.delete', entityId: 'm', details: {}, occurredAt: '2026-10-05T12:00:00.000Z' });
const ids = async (u: string, limit = 10, now?: number) => (await takeDue(u, limit, now)).map((e) => e.clientEventId);
const total = (u: string) => getDroppedLocally(u).reduce((sum, e) => sum + e.count, 0);

beforeEach(() => {
  h.dbs.clear();
  h.opened.length = 0;
  h.failOpen = false;
  h.callbacks.clear();
  h.closed.length = 0;
  __resetOutbox();
  vi.stubGlobal('indexedDB', {});
});

describe('outbox', () => {
  it('uses its own per-user database, separate from the meetings database', async () => {
    await addToOutbox('u1', ev(1));
    await addToOutbox('u2', ev(2));
    expect(h.opened.sort()).toEqual([outboxDbName('u1'), outboxDbName('u2')]);
    expect(outboxDbName('u1')).toBe('referat-audit-outbox-u-u1');
    expect(await ids('u1')).toEqual(['id-1']);
  });

  it('returns due events oldest first and limited, backs failed ones off, counts attempts and removes', async () => {
    for (const n of [1, 2, 3]) await addToOutbox('u', ev(n), n * 1000);
    expect(await ids('u', 2, 4000)).toEqual(['id-1', 'id-2']);
    await markFailed('u', ['id-1'], 4000);
    expect(await ids('u', 10, 4000)).toEqual(['id-2', 'id-3']);
    const [row] = await takeDue('u', 1, 4000 + backoffMs(1));
    expect(row).toMatchObject({ clientEventId: 'id-1', attempts: 1 });
    await removeFromOutbox('u', ['id-1']);
    expect(await ids('u', 10, 10_000)).toEqual(['id-2', 'id-3']);
    expect([1, 2, 3, 30].map(backoffMs)).toEqual([5000, 10000, 20000, 15 * 60 * 1000]);
  });

  it('reopens after the browser terminated the connection, and lets go when another tab needs it', async () => {
    await addToOutbox('u', ev(1));
    await addToOutbox('u', ev(2));
    expect(h.opened).toHaveLength(1);
    h.callbacks.get(outboxDbName('u'))!.terminated!();
    await addToOutbox('u', ev(3));
    expect(h.opened).toHaveLength(2);
    h.callbacks.get(outboxDbName('u'))!.blocking!();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.closed).toEqual([outboxDbName('u')]);
    await addToOutbox('u', ev(4));
    expect(h.opened).toHaveLength(3);
    expect(await ids('u')).toEqual(['id-1', 'id-2', 'id-3', 'id-4']);
  });

  it('never throws: a blocked IndexedDB stores nothing and a failed open is not cached; without IndexedDB it is a no-op', async () => {
    h.failOpen = true;
    expect(await addToOutbox('u', ev(1))).toBe(false);
    expect(await takeDue('u', 10)).toEqual([]);
    await expect(removeFromOutbox('u', ['x'])).resolves.toBeUndefined();
    await expect(markFailed('u', ['x'])).resolves.toBeUndefined();
    h.failOpen = false;
    expect(await addToOutbox('u', ev(1))).toBe(true);
    vi.stubGlobal('indexedDB', undefined);
    expect(outboxAvailable()).toBe(false);
    expect(await addToOutbox('u', ev(2))).toBe(false);
  });
});

describe('events lost before delivery are counted', () => {
  it('eviction beyond 1000 and expiry after 7 days add to the count, nothing else does', async () => {
    for (let i = 0; i < OUTBOX_MAX_EVENTS + 5; i++) await addToOutbox('u', ev(i), i);
    const all = await takeDue('u', 2000, OUTBOX_MAX_EVENTS + 10);
    expect(all).toHaveLength(OUTBOX_MAX_EVENTS);
    expect(all[0].clientEventId).toBe('id-5');
    expect(total('u')).toBe(5);
    await takeDue('u', 10, OUTBOX_TTL_MS + OUTBOX_MAX_EVENTS + 100);
    expect(total('u')).toBe(5 + OUTBOX_MAX_EVENTS);
  });

  it('keeps one entry per loss and user, and removes only the entries the server confirmed', () => {
    addDroppedLocally('a', 5);
    addDroppedLocally('a', 0); // ignored
    addDroppedLocally('a', 2);
    const [five, two] = getDroppedLocally('a');
    expect([five.count, two.count]).toEqual([5, 2]);
    expect(five.clientEventId).not.toBe(two.clientEventId);
    expect(getDroppedLocally('b')).toEqual([]);
    clearDroppedLocally('a', [five.clientEventId]);
    expect(getDroppedLocally('a')).toEqual([two]);
  });

  it('two tabs flushing at once never report the same loss twice (the server dedupes on the id)', () => {
    const stored = new Map<string, number>();
    addDroppedLocally('a', 3);
    const sentByA = getDroppedLocally('a');
    addDroppedLocally('a', 1);
    const sentByB = getDroppedLocally('a');
    for (const e of [...sentByA, ...sentByB]) stored.set(e.clientEventId, e.count);
    clearDroppedLocally('a', sentByA.map((e) => e.clientEventId));
    clearDroppedLocally('a', sentByB.map((e) => e.clientEventId));
    expect([...stored.values()].reduce((sum, n) => sum + n, 0)).toBe(4);
    expect(getDroppedLocally('a')).toEqual([]);
  });

  it('bounds the list: beyond 1000 entries a loss is added to the newest one', () => {
    for (let i = 0; i < 1001; i++) addDroppedLocally('a', 1);
    expect(getDroppedLocally('a')).toHaveLength(1000);
    expect(total('a')).toBe(1001);
  });
});
