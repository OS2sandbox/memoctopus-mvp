// Durable queue for client-reported audit events (browser only), so an event survives a lost
// request or a closed tab. Its OWN small IndexedDB database per user, never the meetings database.
// Best-effort: a failing IndexedDB means "nothing queued", never a throw.
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const OUTBOX_MAX_EVENTS = 1000;
export const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 15 * 60 * 1000;

export interface OutboxEvent {
  clientEventId: string;
  type: string;
  entityId: string;
  details: Record<string, unknown>;
  occurredAt: string;
  /** Set only for a failed action ('error'); absent = success. */
  outcome?: 'error';
  /** ms; drives TTL and oldest-first eviction. */
  queuedAt: number;
  attempts: number;
  /** ms; earliest next delivery attempt (backoff). */
  nextAttemptAt: number;
}

interface OutboxDB extends DBSchema {
  events: {
    key: string;
    value: OutboxEvent;
    indexes: { 'by-queued': number };
  };
}

export function outboxDbName(userId: string): string {
  return `referat-audit-outbox-u-${userId}`;
}

/** False on the server, in tests without IndexedDB and in browsers that block it. */
export function outboxAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

const opened = new Map<string, Promise<IDBPDatabase<OutboxDB>>>();

function open(userId: string): Promise<IDBPDatabase<OutboxDB>> {
  let p = opened.get(userId);
  if (!p) {
    const forget = () => {
      if (opened.get(userId) === p) opened.delete(userId);
    };
    p = openDB<OutboxDB>(outboxDbName(userId), 1, {
      upgrade(db) {
        const store = db.createObjectStore('events', { keyPath: 'clientEventId' });
        store.createIndex('by-queued', 'queuedAt');
      },
      // Another tab wants to upgrade or delete the database: let go of it.
      blocking() {
        forget();
        void p?.then((db) => db.close()).catch(() => undefined);
      },
      terminated() {
        forget();
      },
    });
    // A failed open must not be cached forever (private mode, blocked storage).
    p.catch(() => opened.delete(userId));
    opened.set(userId, p);
  }
  return p;
}

/** Retry delay after `attempts` failed deliveries: 5 s, 10 s, 20 s ... capped at 15 min. */
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

// Events lost before delivery (evicted, expired, refused for good, never stored) are counted
// here and reported later as audit.events_dropped (client_outbox). Per user in localStorage (with
// an in-memory fallback), as a list of deltas, each with its own id and removed only once the
// server confirmed it: two tabs may send the same entry, and the server dedupes on the id.
export interface DroppedLocally {
  count: number;
  clientEventId: string;
}

const DROPPED_KEY = (userId: string) => `referat-audit-dropped-u-${userId}`;
const droppedMemory = new Map<string, DroppedLocally[]>();
/** Bounds the list in localStorage; beyond it a loss is added to the newest entry (under a new id). */
const DROPPED_MAX_ENTRIES = 1000;

const isEntry = (v: unknown): v is DroppedLocally => {
  const e = v as DroppedLocally | null;
  return !!e && typeof e.count === 'number' && e.count > 0 && typeof e.clientEventId === 'string';
};

function readDropped(userId: string): DroppedLocally[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(DROPPED_KEY(userId)) : null;
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(v)) return v.filter(isEntry).map(({ count, clientEventId }) => ({ count, clientEventId }));
  } catch {
    // Use the in-memory copy.
  }
  return droppedMemory.get(userId) ?? [];
}

function writeDropped(userId: string, entries: DroppedLocally[]): void {
  if (entries.length > 0) droppedMemory.set(userId, entries);
  else droppedMemory.delete(userId);
  try {
    if (typeof localStorage === 'undefined') return;
    if (entries.length > 0) localStorage.setItem(DROPPED_KEY(userId), JSON.stringify(entries));
    else localStorage.removeItem(DROPPED_KEY(userId));
  } catch {
    // The in-memory copy still reports it during this page load.
  }
}

/** Count `n` events that were lost before delivery, as a new entry. Never throws. */
export function addDroppedLocally(userId: string, n: number): void {
  if (n <= 0) return;
  try {
    const entries = readDropped(userId);
    const carried = entries.length >= DROPPED_MAX_ENTRIES ? entries.pop()!.count : 0;
    entries.push({ count: Math.min(carried + n, 1_000_000), clientEventId: crypto.randomUUID() });
    writeDropped(userId, entries);
  } catch {
    // Best effort.
  }
}

/** What is waiting to be reported, oldest first (empty when nothing is). */
export function getDroppedLocally(userId: string): DroppedLocally[] {
  return readDropped(userId);
}

/** The server confirmed these entries: remove them (others may have been added meanwhile). */
export function clearDroppedLocally(userId: string, clientEventIds: string[]): void {
  try {
    const confirmed = new Set(clientEventIds);
    const entries = readDropped(userId);
    const left = entries.filter((e) => !confirmed.has(e.clientEventId));
    if (left.length !== entries.length) writeDropped(userId, left);
  } catch {
    // Best effort.
  }
}

/** Queue one event; evicts the oldest ones beyond the bound. Returns false if it could not be stored. */
export async function addToOutbox(
  userId: string,
  event: Pick<OutboxEvent, 'clientEventId' | 'type' | 'entityId' | 'details' | 'occurredAt' | 'outcome'>,
  now = Date.now(),
): Promise<boolean> {
  if (!outboxAvailable()) return false;
  try {
    const db = await open(userId);
    const tx = db.transaction('events', 'readwrite');
    await tx.store.put({ ...event, queuedAt: now, attempts: 0, nextAttemptAt: now });
    const excess = (await tx.store.count()) - OUTBOX_MAX_EVENTS;
    const oldest = excess > 0 ? await tx.store.index('by-queued').getAllKeys(undefined, excess) : [];
    await Promise.all(oldest.map((key) => tx.store.delete(key)));
    await tx.done;
    addDroppedLocally(userId, oldest.length);
    return true;
  } catch {
    return false;
  }
}

/** Drops events older than the TTL, then returns up to `limit` events that are due, oldest first. */
export async function takeDue(userId: string, limit: number, now = Date.now()): Promise<OutboxEvent[]> {
  if (!outboxAvailable()) return [];
  try {
    const db = await open(userId);
    // An empty queue (the usual case) costs one count, not a full read.
    if ((await db.count('events')) === 0) return [];
    const tx = db.transaction('events', 'readwrite');
    const all = await tx.store.index('by-queued').getAll();
    const due: OutboxEvent[] = [];
    const expired: string[] = [];
    for (const ev of all) {
      if (now - ev.queuedAt > OUTBOX_TTL_MS) expired.push(ev.clientEventId);
      else if (ev.nextAttemptAt <= now && due.length < limit) due.push(ev);
    }
    await Promise.all(expired.map((id) => tx.store.delete(id)));
    await tx.done;
    addDroppedLocally(userId, expired.length);
    return due;
  } catch {
    return [];
  }
}

/** Removes events after the server confirmed them (or rejected them for good). */
export async function removeFromOutbox(userId: string, ids: string[]): Promise<void> {
  if (!outboxAvailable() || ids.length === 0) return;
  try {
    const db = await open(userId);
    const tx = db.transaction('events', 'readwrite');
    await Promise.all(ids.map((id) => tx.store.delete(id)));
    await tx.done;
  } catch {
    // Left in the queue: redelivery is idempotent on the server.
  }
}

/** Counts a failed attempt and pushes the next attempt out by the backoff. */
export async function markFailed(userId: string, ids: string[], now = Date.now()): Promise<void> {
  if (!outboxAvailable() || ids.length === 0) return;
  try {
    const db = await open(userId);
    const tx = db.transaction('events', 'readwrite');
    await Promise.all(
      ids.map(async (id) => {
        const ev = await tx.store.get(id);
        if (!ev) return;
        const attempts = ev.attempts + 1;
        await tx.store.put({ ...ev, attempts, nextAttemptAt: now + backoffMs(attempts) });
      }),
    );
    await tx.done;
  } catch {
    // Best effort.
  }
}

/** Test only: forget cached connections. */
export function __resetOutbox(): void {
  opened.clear();
  droppedMemory.clear();
}
