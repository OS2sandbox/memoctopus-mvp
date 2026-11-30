// Events a server limit skipped are COUNTED and reported as audit.events_dropped rows (a reason and
// a count): the first drop of a (person, reason) at once, later ones per window. In memory, per
// process and bounded (the oldest entry is reported and evicted).
import type { DropReason } from './events/audit';
import { recordEvent } from './record';
import { safeRequestContext, type HeaderSource, type RequestContext } from './request-context';

type ServerDropReason = Exclude<DropReason, 'client_outbox'>;

export const DROPPED_WINDOW_MS = 10 * 60_000;
const MAX_KEYS = 2_000;
const SEP = '\u0000';

interface Entry {
  actor: string;
  reason: ServerDropReason;
  pending: number;
  lastEmit: number;
  context?: Partial<RequestContext>;
  timer?: ReturnType<typeof setTimeout>;
}

const entries = new Map<string, Entry>();

function emit(e: Entry, now: number): void {
  if (e.timer) clearTimeout(e.timer);
  e.timer = undefined;
  const count = e.pending;
  e.pending = 0;
  e.lastEmit = now;
  if (count <= 0) return;
  void recordEvent(
    { type: 'audit.events_dropped', source: 'system', actorUserId: e.actor, details: { reason: e.reason, count } },
    e.context ? { context: e.context } : {},
  ).catch(() => undefined);
}

/** Count `count` skipped events of `actorUserId`. Never throws; `req` only adds ip and user agent. */
export function noteDroppedEvents(
  actorUserId: string,
  reason: ServerDropReason,
  count = 1,
  req?: HeaderSource | null,
  now = Date.now(),
): void {
  try {
    if (!actorUserId || count <= 0) return;
    const key = `${actorUserId}${SEP}${reason}`;
    let e = entries.get(key);
    if (!e) {
      if (entries.size >= MAX_KEYS) {
        const oldest = entries.entries().next();
        if (!oldest.done) {
          emit(oldest.value[1], now);
          entries.delete(oldest.value[0]);
        }
      }
      e = { actor: actorUserId, reason, pending: 0, lastEmit: -Infinity };
      entries.set(key, e);
    }
    e.pending += count;
    if (req) e.context = safeRequestContext(req) ?? e.context;
    if (now - e.lastEmit >= DROPPED_WINDOW_MS) {
      emit(e, now);
      entries.delete(key);
      entries.set(key, e);
      return;
    }
    if (!e.timer) {
      const entry = e;
      e.timer = setTimeout(() => emit(entry, Date.now()), Math.max(0, e.lastEmit + DROPPED_WINDOW_MS - now));
      e.timer.unref?.();
    }
  } catch {
    // Reporting a drop must never break the request that dropped.
  }
}

/** Test only. */
export function __resetDroppedEvents(): void {
  for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
  entries.clear();
}

/** Test only. */
export function __droppedSize(): number {
  return entries.size;
}
