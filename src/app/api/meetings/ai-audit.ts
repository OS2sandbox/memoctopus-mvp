// Audit helpers of the minutes and export routes: metadata only, and never able to affect the request.
import type { AuditEventOf, EventType } from '@/lib/audit/events';
import { noteDroppedEvents } from '@/lib/audit/dropped';
import { recordServerEvent } from '@/lib/audit/record';
import type { HeaderSource } from '@/lib/audit/request-context';
import { describeError } from '@/lib/audit/safe-log';
import { createThrottle } from '@/lib/audit/throttle';

export const elapsedMs = (t0: number): number => Math.max(0, Date.now() - t0);

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET',
]);

/**
 * Why an AI/STT call failed, from a CLOSED set (`http_<status>`, `timeout`, `network`, `unknown`):
 * never a string the upstream chose, which could echo prompt or transcript text.
 */
export function outcomeCodeOf(err: unknown): 'timeout' | 'network' | 'unknown' | `http_${number}` {
  const { name, status, code } = describeError(err);
  if (status !== undefined) return `http_${status}`;
  if ((code && TIMEOUT_CODES.has(code)) || /Timeout|^AbortError$/.test(name)) return 'timeout';
  if ((code && NETWORK_CODES.has(code)) || /^APIConnectionError$|^FetchError$/.test(name)) return 'network';
  return 'unknown';
}

/** recordServerEvent (best-effort). No volume guard: the route's own work is slower than any limit. */
export function emitAudit<T extends EventType>(req: HeaderSource, event: AuditEventOf<T>): ReturnType<typeof recordServerEvent> {
  return recordServerEvent(req, event);
}

/** A refused central generation costs nothing, so it is capped per person and minute; the excess is counted. */
const templateDeniedThrottle = createThrottle({
  limit: 10,
  windowMs: 60_000,
  maxKeys: 5_000,
  now: () => Date.now(),
  onSummary: (actorUserId, dropped) => noteDroppedEvents(actorUserId, 'rate_limit', dropped),
});

export function emitTemplateDenied(req: HeaderSource, event: AuditEventOf<'minutes.generate'>): void | ReturnType<typeof recordServerEvent> {
  if (!event.actorUserId || !templateDeniedThrottle.allow(event.actorUserId)) return;
  return emitAudit(req, event);
}

const liveAudioThrottle = createThrottle({ limit: 1, windowMs: 5 * 60_000, maxKeys: 5_000, now: () => Date.now() });

/**
 * Live audio.upload at most once per (person, meeting, outcome) per 5 minutes, with the size of that
 * utterance. Coalescing by design, not a loss, so the skipped ones are not counted as dropped.
 */
export function emitLiveAudioUpload(
  req: HeaderSource,
  event: { actorUserId: string; entityId: string | undefined; outcome: 'success' | 'error'; bytes: number; durationMs: number; outcomeCode?: string },
): void {
  const key = `${event.actorUserId}|${event.entityId ?? '-'}|${event.outcome}`;
  if (!liveAudioThrottle.allow(key)) return;
  void emitAudit(req, {
    type: 'audio.upload',
    actorUserId: event.actorUserId,
    outcome: event.outcome,
    entityId: event.entityId,
    details: {
      channel: 'live',
      bytes: event.bytes,
      durationMs: event.durationMs,
      ...(event.outcomeCode ? { outcomeCode: event.outcomeCode } : {}),
    },
  });
}

/** Test only. */
export function __resetLiveAudio(): void {
  liveAudioThrottle.reset();
}

/** Test only. */
export function __resetTemplateDenied(): void {
  templateDeniedThrottle.reset();
}
