// Server side of POST /api/audit/client-events: envelope, time clamp and limits
// (kept out of route.ts, which may only export handlers).
import { z } from 'zod';
import { defaultRunner, type SqlQueryable } from '@/lib/authz/pg-runner';
import { auditClientEventsDailyCap } from './config';
import type { EventType } from './events';
import { meetingEvents } from './events/meeting';

const MAX_CLIENT_EVENTS_PER_REQUEST = 50;
export const MAX_CLIENT_BODY_BYTES = 32 * 1024;
const MAX_PAST_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;

const TYPES = Object.keys(meetingEvents) as [EventType, ...EventType[]];
const TYPE_SET: ReadonlySet<string> = new Set(TYPES);

/** A batch with a type this server does not know (a rolling deploy): the browser retries it later. */
export function hasUnknownEventType(json: unknown): boolean {
  const events = (json as { events?: unknown } | null)?.events;
  if (!Array.isArray(events)) return false;
  return events.some((e) => {
    const type = (e as { type?: unknown } | null)?.type;
    return typeof type === 'string' && !TYPE_SET.has(type);
  });
}

export const UNKNOWN_EVENT_TYPE_BODY = { error: 'Invalid request', code: 'unknown_event_type' } as const;

const CLIENT_OUTCOMES = ['success', 'error'] as const;

// STRICT: any other key (an actor, ip, source ...) fails. `details` gets its per-type schema in validateEvent.
export const clientEventsBody = z
  .object({
    // Events the browser lost before delivery, recorded as one audit.events_dropped (client_outbox) row.
    droppedLocally: z
      .object({ count: z.number().int().min(1).max(1_000_000), clientEventId: z.string().uuid() })
      .strict()
      .optional(),
    events: z
      .array(
        z
          .object({
            clientEventId: z.string().uuid(),
            occurredAt: z.string().datetime({ offset: true }),
            type: z.enum(TYPES),
            entityId: z.string().uuid(),
            details: z.record(z.unknown()).default({}),
            // Never 'denied': a local action cannot be refused. Absent = success.
            outcome: z.enum(CLIENT_OUTCOMES).optional(),
          })
          .strict(),
      )
      .max(MAX_CLIENT_EVENTS_PER_REQUEST),
  })
  .strict();

/** A client time over 7 days back, 5 minutes ahead or unparseable becomes the server time (stored beside occurred_at). */
export function clampClientTime(claimed: string, now: Date = new Date()): Date {
  const t = Date.parse(claimed);
  if (Number.isNaN(t)) return now;
  if (t < now.getTime() - MAX_PAST_MS || t > now.getTime() + MAX_FUTURE_MS) return now;
  return new Date(t);
}

// Per-user fixed window in memory, per instance: a generous runaway-client guard (a refused batch is retried).
export const RATE_LIMIT_EVENTS = 1000;
export const RATE_LIMIT_WINDOW_MS = 60_000;
const windows = new Map<string, { start: number; count: number }>();

/** Takes `n` events from the user's budget. Returns seconds to wait when it is exhausted, else null. */
export function takeClientEventBudget(userId: string, n: number, now = Date.now()): number | null {
  if (windows.size > 5000) {
    for (const [k, w] of windows) if (now - w.start >= RATE_LIMIT_WINDOW_MS) windows.delete(k);
  }
  let w = windows.get(userId);
  if (!w || now - w.start >= RATE_LIMIT_WINDOW_MS) {
    w = { start: now, count: 0 };
    windows.set(userId, w);
  }
  if (w.count + n > RATE_LIMIT_EVENTS) return Math.max(1, Math.ceil((w.start + RATE_LIMIT_WINDOW_MS - now) / 1000));
  w.count += n;
  return null;
}

/** This user's source='client' events of the last 24 h, counted up to `limit`. Throws on failure (the route answers 503). */
export async function countRecentClientEvents(
  userId: string,
  limit: number,
  runner: SqlQueryable = defaultRunner(),
): Promise<number> {
  const { rows } = await runner.query<{ n: number | string }>(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM public.audit_events
        WHERE actor_user_id = $1 AND source = 'client' AND occurred_at > now() - interval '24 hours'
        LIMIT $2
     ) recent`,
    [userId, limit],
  );
  const n = Number(rows[0]?.n);
  if (!Number.isFinite(n)) throw new Error('client_event_count_failed');
  return n;
}

/** Room left in the user's daily cap, never negative. */
export async function remainingClientEventsToday(userId: string, runner?: SqlQueryable): Promise<number> {
  const cap = auditClientEventsDailyCap();
  const used = await countRecentClientEvents(userId, cap, runner);
  return Math.max(0, cap - used);
}

/** Test only. */
export function __resetClientEventBudgets(): void {
  windows.clear();
}
