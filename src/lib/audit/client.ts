// Browser side of the client-reported audit events (meeting.*). Meetings live only in this
// browser, so the storage layer and the screens report each ACTION here, never its content (only
// opaque ids, counts and codes in `details`). Events go through a per-user IndexedDB outbox
// (./outbox) to POST /api/audit/client-events. They are SELF-REPORTED: the server takes actor,
// IP and time from the session, but cannot know the action happened, so they are not proof.
// reportAuditEvent() is fire-and-forget: synchronous, never throws, never delays the caller.
import type { EventDetails, EventType } from './events';
import {
  addDroppedLocally,
  addToOutbox,
  clearDroppedLocally,
  getDroppedLocally,
  markFailed,
  outboxAvailable,
  removeFromOutbox,
  takeDue,
  type DroppedLocally,
  type OutboxEvent,
} from './outbox';
import { getStorageUserId } from '@/lib/storage/scope';
import { withTimeout } from './with-timeout';

type ClientEventType = Extract<EventType, `meeting.${string}`>;

/** 'error' = the action was attempted and failed. Never 'denied' (the server refuses it). */
interface ReportOptions {
  outcome?: 'success' | 'error';
}

type ReportArgs<T extends EventType> = Record<string, never> extends EventDetails<T>
  ? [details?: EventDetails<T>, options?: ReportOptions]
  : [details: EventDetails<T>, options?: ReportOptions];

const ENDPOINT = '/api/audit/client-events';
/** Server limit is 50 events and about 32 KB per request. */
const MAX_BATCH = 50;
const MAX_BODY_BYTES = 28_000;
const FLUSH_DEBOUNCE_MS = 1_000;
const FLUSH_INTERVAL_MS = 30_000;
const MAX_ROUNDS_PER_FLUSH = 20;

/**
 * The edit-like types are coalesced to ONE event per meeting+type (+field) per window, held in
 * memory with the LAST details and written out when the window ends or the tab is hidden/closed.
 */
export const COALESCE_WINDOW_MS = 30_000;
export const COALESCED: Set<ClientEventType> = new Set([
  'meeting.minutes_save',
  'meeting.transcript_edit',
  'meeting.metadata_edit',
]);

/** Queued at once, but a repeat for the same meeting inside the window is swallowed (one action can report twice). */
const VIEW_DEDUPE_MS = 60_000;
const DEDUPE_WINDOW_MS: Partial<Record<ClientEventType, number>> = {
  'meeting.audio_delete': 60_000,
  'meeting.minutes_view': VIEW_DEDUPE_MS,
  'meeting.transcript_view': VIEW_DEDUPE_MS,
  'meeting.audio_play': VIEW_DEDUPE_MS,
};

interface Pending {
  userId: string;
  event: Omit<OutboxEvent, 'queuedAt' | 'attempts' | 'nextAttemptAt'>;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * User deletes reported before any signed-in user was known: counted and handed to the next user
 * (startAuditReporting), who reports them as audit.events_dropped (client_outbox). In memory only.
 */
const UNATTRIBUTED_COUNTED: ReadonlySet<ClientEventType> = new Set([
  'meeting.delete',
  'meeting.audio_delete',
  'meeting.transcript_delete',
]);
let unattributedLost = 0;

function noteUnattributed(type: ClientEventType, details: unknown): void {
  if (!UNATTRIBUTED_COUNTED.has(type)) return;
  const trigger = (details as { trigger?: unknown } | undefined)?.trigger;
  if (trigger !== undefined && trigger !== 'user') return;
  unattributedLost = Math.min(unattributedLost + 1, 1_000_000);
}

const pending = new Map<string, Pending>();
/** Key -> time of the last queued event, oldest first. */
const recentlySent = new Map<string, number>();
const RECENTLY_SENT_MAX = 500;
const MAX_DEDUPE_MS = Math.max(...Object.values(DEDUPE_WINDOW_MS));
const flushing = new Set<string>();
const rerun = new Set<string>();
// One debounce timer per user: a shared one would swallow a second user's schedule.
const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
let installed = false;
let uninstall: (() => void) | null = null;

const hasWindow = () => typeof window !== 'undefined' && typeof document !== 'undefined';

/** Remembers a queued event for the repeat check; drops expired entries and the oldest beyond the cap. */
function rememberSent(key: string, at: number): void {
  recentlySent.delete(key); // re-insert so the map stays oldest-first
  recentlySent.set(key, at);
  for (const [k, t] of recentlySent) {
    if (at - t < MAX_DEDUPE_MS && recentlySent.size <= RECENTLY_SENT_MAX) break;
    recentlySent.delete(k);
  }
}

async function commit(userId: string, event: Pending['event']): Promise<void> {
  try {
    if (!(await addToOutbox(userId, event))) addDroppedLocally(userId, 1);
  } catch {
    addDroppedLocally(userId, 1);
  }
}

function commitAllPending(): Promise<void> {
  const writes: Promise<void>[] = [];
  for (const [key, p] of pending) {
    clearTimeout(p.timer);
    pending.delete(key);
    writes.push(commit(p.userId, p.event));
  }
  return Promise.all(writes).then(() => undefined);
}

function scheduleFlush(userId: string): void {
  if (flushTimers.has(userId)) return;
  flushTimers.set(
    userId,
    setTimeout(() => {
      flushTimers.delete(userId);
      void flush(userId);
    }, FLUSH_DEBOUNCE_MS),
  );
}

function install(): void {
  if (installed || !hasWindow()) return;
  installed = true;
  const current = () => getStorageUserId();
  const online = () => {
    const u = current();
    if (u) void flush(u);
  };
  const leaving = () => {
    const u = current();
    void commitAllPending().then(() => (u ? flush(u) : undefined));
  };
  const visibility = () => {
    if (document.visibilityState === 'hidden') leaving();
  };
  window.addEventListener('online', online);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', leaving);
  const interval = setInterval(online, FLUSH_INTERVAL_MS);
  uninstall = () => {
    window.removeEventListener('online', online);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', leaving);
    clearInterval(interval);
  };
}

const RETRY_STATUSES = new Set([401, 403, 404, 405, 408, 429]);
/** unknown_type: a rolling deploy reached an older instance; transient for THAT event only. */
type PostResult = 'ok' | 'transient' | 'rejected' | 'unknown_type';

async function post(
  events: Array<Omit<OutboxEvent, 'queuedAt' | 'attempts' | 'nextAttemptAt'>>,
  droppedLocally?: DroppedLocally,
): Promise<PostResult> {
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events, ...(droppedLocally ? { droppedLocally } : {}) }),
      keepalive: true,
      credentials: 'same-origin',
    });
    if (res.ok) return 'ok';
    // Not signed in, rate limited, server trouble, or no endpoint yet (404/405, a rolling deploy): retry later.
    if (RETRY_STATUSES.has(res.status) || res.status >= 500) return 'transient';
    if (res.status !== 400) return 'rejected';
    const body = (await Promise.resolve().then(() => res.json()).catch(() => null)) as { code?: unknown } | null;
    return body?.code === 'unknown_event_type' ? 'unknown_type' : 'rejected';
  } catch {
    return 'transient';
  }
}

// `outcome` is sent only when it is 'error' (success is the server's default).
const wire = ({ clientEventId, type, entityId, details, occurredAt, outcome }: OutboxEvent) => ({
  clientEventId,
  type,
  entityId,
  details,
  occurredAt,
  ...(outcome === 'error' ? { outcome } : {}),
});

/** Delivers one batch. Returns true when the queue should keep draining. */
async function sendBatch(userId: string, due: OutboxEvent[]): Promise<boolean> {
  let batch = due;
  while (batch.length > 1 && new TextEncoder().encode(JSON.stringify({ events: batch.map(wire) })).length > MAX_BODY_BYTES) {
    batch = batch.slice(0, Math.ceil(batch.length / 2));
  }
  // The oldest loss report rides along (one per request); an older instance may refuse it.
  const lost = getDroppedLocally(userId)[0];
  let result = await post(batch.map(wire), lost);
  const reported = result === 'ok' && !!lost;
  if (lost && result === 'rejected') result = await post(batch.map(wire));
  if (result === 'ok') {
    await removeFromOutbox(userId, batch.map((e) => e.clientEventId));
    if (reported && lost) clearDroppedLocally(userId, [lost.clientEventId]);
    return true;
  }
  if (result === 'transient') {
    await markFailed(userId, batch.map((e) => e.clientEventId));
    return false;
  }
  // Refused (or an unknown type): retry one by one so one bad event does not block the others.
  // Refused alone = dropped and counted; an unknown type waits for the deploy.
  if (batch.length === 1) return settleSingle(userId, batch[0], result);
  let keepDraining = true;
  for (const ev of batch) {
    const single = await post([wire(ev)]);
    if (single === 'transient') {
      await markFailed(userId, [ev.clientEventId]);
      return false;
    }
    if (!(await settleSingle(userId, ev, single))) keepDraining = false;
  }
  return keepDraining;
}

async function settleSingle(userId: string, ev: OutboxEvent, result: PostResult): Promise<boolean> {
  if (result === 'unknown_type') {
    await markFailed(userId, [ev.clientEventId]);
    return true;
  }
  await removeFromOutbox(userId, [ev.clientEventId]);
  if (result === 'rejected') addDroppedLocally(userId, 1);
  return true;
}

/** Reports lost events when there is nothing else to send, one entry per request, oldest first. */
async function reportDroppedOnly(userId: string): Promise<void> {
  for (const lost of getDroppedLocally(userId)) {
    if ((await post([], lost)) !== 'ok') return;
    clearDroppedLocally(userId, [lost.clientEventId]);
  }
}

/** Sends everything that is due for this user. Events leave the queue only after a 2xx. */
export async function flush(userId: string): Promise<void> {
  if (!hasWindow() || !outboxAvailable()) return;
  // The server takes the actor from the CURRENT session cookie: deliver only the signed-in owner's queue.
  if (getStorageUserId() !== userId) return;
  if (flushing.has(userId)) {
    rerun.add(userId);
    return;
  }
  flushing.add(userId);
  try {
    for (let round = 0; round < MAX_ROUNDS_PER_FLUSH; round++) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
      if (getStorageUserId() !== userId) break;
      const due = await takeDue(userId, MAX_BATCH);
      if (due.length === 0) {
        await reportDroppedOnly(userId);
        break;
      }
      if (!(await sendBatch(userId, due))) break;
    }
  } catch {
    // Reporting never throws; the queue keeps what was not confirmed.
  } finally {
    flushing.delete(userId);
    if (rerun.delete(userId)) scheduleFlush(userId);
  }
}

/** The longest a sign-out waits for the queue to be delivered. */
const FLUSH_NOW_TIMEOUT_MS = 2_000;

/**
 * Writes held events out and delivers what is due, now; await it before sign-out (afterwards the
 * queue waits for the next login). Never throws, never waits longer than FLUSH_NOW_TIMEOUT_MS.
 */
export async function flushAuditNow(): Promise<void> {
  const userId = getStorageUserId();
  if (!userId) return;
  const work = (async () => {
    try {
      await commitAllPending();
      await flush(userId);
    } catch {
      // Reporting never throws.
    }
  })();
  await withTimeout(work, FLUSH_NOW_TIMEOUT_MS);
}

/** Call once the signed-in user is known: installs the flush triggers and delivers what is queued. */
export function startAuditReporting(userId: string): void {
  if (!hasWindow() || !outboxAvailable()) return;
  try {
    install();
    if (unattributedLost > 0) {
      addDroppedLocally(userId, unattributedLost);
      unattributedLost = 0;
    }
    scheduleFlush(userId);
  } catch {
    // Never break the page over reporting.
  }
}

/**
 * Report a meeting event: `reportAuditEvent('meeting.recording_start', meetingId)`.
 *
 * Returns `retract` for an event queued at once (not coalesced, not swallowed as a repeat). A caller
 * that reports BEFORE it knows the action happened (the automatic deletes, reported in the same tick
 * because the tab may freeze) calls it when the action did not happen; once delivered it is too late.
 * `{ outcome: 'error' }` reports a failed action: its own event, never merged with a success.
 */
export function reportAuditEvent<T extends ClientEventType>(
  type: T,
  entityId: string,
  ...[details, options]: ReportArgs<T>
): (() => void) | undefined {
  try {
    if (!hasWindow() || !outboxAvailable()) return undefined;
    const userId = getStorageUserId();
    if (!userId) {
      noteUnattributed(type, details);
      return undefined;
    }
    install();
    const outcome = options?.outcome === 'error' ? 'error' : 'success';

    // metadata_edit is coalesced per field.
    const field = type === 'meeting.metadata_edit' ? (details as { field?: unknown } | undefined)?.field : undefined;
    const key = `${userId}|${type}|${entityId}${typeof field === 'string' ? `|${field}` : ''}${outcome === 'error' ? '|error' : ''}`;
    const dedupeMs = DEDUPE_WINDOW_MS[type];
    let stamp: number | undefined;
    if (dedupeMs) {
      const last = recentlySent.get(key);
      if (last !== undefined && Date.now() - last < dedupeMs) return undefined;
      stamp = Date.now();
      rememberSent(key, stamp);
    }

    const event = {
      clientEventId: crypto.randomUUID(),
      type,
      entityId,
      details: (details ?? {}) as Record<string, unknown>,
      occurredAt: new Date().toISOString(),
      ...(outcome === 'error' ? { outcome: 'error' as const } : {}),
    };

    if (COALESCED.has(type)) {
      const held = pending.get(key);
      if (held) {
        held.event = { ...held.event, details: event.details, occurredAt: event.occurredAt };
        return undefined;
      }
      const timer = setTimeout(() => {
        const p = pending.get(key);
        if (!p) return;
        pending.delete(key);
        void commit(p.userId, p.event).then(() => scheduleFlush(p.userId));
      }, COALESCE_WINDOW_MS);
      pending.set(key, { userId, event, timer });
      return undefined;
    }

    const committed = commit(userId, event).then(() => scheduleFlush(userId));
    return () => {
      try {
        if (stamp !== undefined && recentlySent.get(key) === stamp) recentlySent.delete(key);
        void committed.then(() => removeFromOutbox(userId, [event.clientEventId]));
      } catch {
        // A failed retract leaves the event queued.
      }
    };
  } catch {
    // Reporting must never break the caller.
    return undefined;
  }
}

/** Test only. */
export function __resetAuditClient(): void {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  recentlySent.clear();
  unattributedLost = 0;
  flushing.clear();
  rerun.clear();
  for (const t of flushTimers.values()) clearTimeout(t);
  flushTimers.clear();
  uninstall?.();
  uninstall = null;
  installed = false;
}
