import { NextResponse } from 'next/server';
import { withAuthz } from '@/lib/authz/guard';
import { recordServerEvent, resolveActorSnapshot, validateEvent } from '@/lib/audit/record';
import { noteDroppedEvents } from '@/lib/audit/dropped';
import type { AuditEventInput } from '@/lib/audit/events';
import {
  clampClientTime,
  clientEventsBody,
  hasUnknownEventType,
  MAX_CLIENT_BODY_BYTES,
  remainingClientEventsToday,
  takeClientEventBudget,
  UNKNOWN_EVENT_TYPE_BODY,
} from '@/lib/audit/client-ingest';

/** The body, or null as soon as it passes `max` bytes (also chunked or with a lying Content-Length). */
async function readBodyCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Self-reported meeting.* events of the signed-in user. Actor, IP, user agent and server time come
// from the session and request, never from the (strict) body; nothing is echoed back.
export const POST = withAuthz('audit/client-events/POST', null, async (req, { session }) => {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_CLIENT_BODY_BYTES) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }
  const text = await readBodyCapped(req, MAX_CLIENT_BODY_BYTES);
  if (text === null) return NextResponse.json({ error: 'Payload too large' }, { status: 413 });

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  // A rolling deploy, not a bad event: the browser keeps the event for later.
  if (hasUnknownEventType(json)) return NextResponse.json(UNKNOWN_EVENT_TYPE_BODY, { status: 400 });
  const parsed = clientEventsBody.safeParse(json);
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  if (parsed.data.events.length === 0 && !parsed.data.droppedLocally) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  const userId = session.user.id;
  const now = new Date();
  const inputs: AuditEventInput[] = [];
  for (const e of parsed.data.events) {
    const input = {
      type: e.type,
      source: 'client',
      actorUserId: userId,
      entityId: e.entityId,
      details: e.details,
      ...(e.outcome ? { outcome: e.outcome } : {}),
      clientEventId: e.clientEventId,
      clientOccurredAt: clampClientTime(e.occurredAt, now),
    } as AuditEventInput;
    // All-or-nothing, so the client can isolate the offender instead of losing it silently.
    if (!validateEvent(input).ok) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    inputs.push(input);
  }
  // Oldest first, so the daily cap keeps the events that happened first.
  inputs.sort((a, b) => (a.clientOccurredAt as Date).getTime() - (b.clientOccurredAt as Date).getTime());

  // The loss report is a row too and costs one unit, so it cannot be repeated without limit.
  const lost = parsed.data.droppedLocally;
  const cost = inputs.length + (lost ? 1 : 0);
  const wait = takeClientEventBudget(userId, cost);
  if (wait !== null) {
    // Retried by the browser; counted all the same, so a client that keeps hitting the limit shows.
    noteDroppedEvents(userId, 'rate_limit', cost, req);
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': String(wait) } });
  }

  // Daily cap from the database; when the count cannot be read, store nothing (503), never guess.
  let remaining = 0;
  if (cost > 0) {
    try {
      remaining = await remainingClientEventsToday(userId);
    } catch {
      console.warn('[audit] client event cap check failed');
      return NextResponse.json({ error: 'Audit unavailable' }, { status: 503 });
    }
  }

  const actor = inputs.length > 0 || lost ? await resolveActorSnapshot(userId) : undefined;
  let accepted = 0;
  let capped = 0;
  for (const input of inputs) {
    // Beyond the cap: acknowledged (no endless retry), counted and warned about, never silent.
    if (accepted >= remaining) {
      capped = inputs.length - accepted;
      console.warn(`[audit] client event cap reached, refused=${capped}`);
      noteDroppedEvents(userId, 'daily_cap', capped, req);
      break;
    }
    const result = await recordServerEvent(req, input, { actor });
    // A storage failure: 503 keeps the batch in the browser; redelivery is idempotent.
    if (result.status === 'dropped') return NextResponse.json({ error: 'Audit unavailable' }, { status: 503 });
    accepted += 1;
  }

  // The browser's loss report: under the same cap as the rest, idempotent on (actor, clientEventId).
  if (lost && accepted >= remaining) {
    console.warn('[audit] client event cap reached, refused=1');
    noteDroppedEvents(userId, 'daily_cap', 1, req);
    capped += 1;
  } else if (lost) {
    const result = await recordServerEvent(req, {
      type: 'audit.events_dropped',
      source: 'client',
      actorUserId: userId,
      clientEventId: lost.clientEventId,
      clientOccurredAt: now,
      details: { reason: 'client_outbox', count: lost.count },
    }, { actor });
    if (result.status === 'dropped') return NextResponse.json({ error: 'Audit unavailable' }, { status: 503 });
  }
  return NextResponse.json({
    accepted,
    ...(capped > 0 ? { capped: true, refused: capped } : {}),
  });
});
