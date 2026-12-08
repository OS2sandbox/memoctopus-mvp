// The Teams (Graph) audit events: booleans, closed enums, a short code and the meeting UUID only.
// Best-effort with a capped wait: they never throw and never hold up the Teams flow.
import type { AuditEventOf } from '@/lib/audit/events';
import { recordEvent, recordServerEvent } from '@/lib/audit/record';
import { asEntityUuid } from '@/lib/ids';
import type { HeaderSource } from '@/lib/audit/request-context';
import { withTimeout } from '@/lib/audit/with-timeout';
import type { ArmResult } from './meeting-arm';
import type { RecordingCleanupState } from './store';

/** How long a caller waits for its audit write at most; the write itself carries on in the background. */
const AUDIT_WAIT_MS = 2_000;

async function emit(label: string, write: () => Promise<unknown>): Promise<void> {
  try {
    if (await withTimeout(write(), AUDIT_WAIT_MS)) console.warn(`[teams/audit] ${label} timed out`);
  } catch {
    // Only a wiring bug lands here; nothing may leak into the flow.
  }
}

/**
 * Who registered or unregistered: a person's request (the Mødelink box, the
 * Outlook add-in), or 'invite', the invite mailbox acting for the organizer
 * without one (source system, `trigger: invite`).
 */
type From = HeaderSource | 'invite';

/** The event as `from` reports it: a request's context, or the invite mailbox as the system. */
function emitFrom<T extends 'teams.meeting_register' | 'teams.meeting_unregister'>(
  from: From,
  event: AuditEventOf<T>,
): Promise<void> {
  if (from !== 'invite') return emit(event.type, () => recordServerEvent(from, event));
  const viaInvite = { ...event, source: 'system', details: { ...event.details, trigger: 'invite' } } as AuditEventOf<T>;
  return emit(event.type, () => recordEvent(viaInvite));
}

/** Registration (Mødelink box, Outlook add-in or invite mailbox); after a failure only `code` is certain. */
export function recordTeamsRegister(
  from: From,
  run: {
    userId: string;
    meetingId: string;
    outcome: 'success' | 'error';
    armed?: boolean;
    isOrganizer?: boolean;
    armResult?: ArmResult;
    code?: string;
  },
): Promise<void> {
  const event: AuditEventOf<'teams.meeting_register'> = {
    type: 'teams.meeting_register',
    actorUserId: run.userId,
    outcome: run.outcome,
    entityId: asEntityUuid(run.meetingId),
    details: {
      ...(run.armed !== undefined ? { armed: run.armed } : {}),
      ...(run.isOrganizer !== undefined ? { isOrganizer: run.isOrganizer } : {}),
      ...(run.armResult !== undefined ? { armResult: run.armResult } : {}),
      ...(run.code ? { code: run.code } : {}),
    },
  };
  return emitFrom(from, event);
}

/** Unregistration; `code` only when the options in Teams could not be put back. */
export function recordTeamsUnregister(
  from: From,
  run: { userId: string; meetingId: string; disarmed: boolean; code?: string },
): Promise<void> {
  const event: AuditEventOf<'teams.meeting_unregister'> = {
    type: 'teams.meeting_unregister',
    actorUserId: run.userId,
    outcome: run.disarmed ? 'success' : 'error',
    entityId: asEntityUuid(run.meetingId),
    details: { disarmed: run.disarmed, ...(run.code ? { code: run.code } : {}) },
  };
  return emitFrom(from, event);
}

/** A Graph fetch reached a verdict: the poller is 'system', a person asking is 'server'; the owner is the actor. */
export function recordTeamsArtifactsFetch(run: {
  userId: string;
  meetingId: string;
  trigger: 'poller' | 'manual';
  result: 'ready' | 'failed';
  transcript: boolean;
  recording: boolean;
  code?: string;
}): Promise<void> {
  const event: AuditEventOf<'teams.artifacts_fetch'> = {
    type: 'teams.artifacts_fetch',
    source: run.trigger === 'manual' ? 'server' : 'system',
    actorUserId: run.userId,
    outcome: run.result === 'ready' ? 'success' : 'error',
    entityId: asEntityUuid(run.meetingId),
    details: {
      trigger: run.trigger,
      result: run.result,
      transcript: run.transcript,
      recording: run.recording,
      ...(run.code ? { code: run.code } : {}),
    },
  };
  return emit('teams.artifacts_fetch', () => recordEvent(event));
}

/** The recording's verdict on the organizer's OneDrive (never 'pending'); 'failed' is an error outcome. */
export function recordTeamsRecordingDelete(run: {
  userId: string;
  meetingId: string;
  status: Exclude<RecordingCleanupState, 'pending'>;
}): Promise<void> {
  const event: AuditEventOf<'teams.recording_delete'> = {
    type: 'teams.recording_delete',
    source: 'system',
    actorUserId: run.userId,
    outcome: run.status === 'failed' ? 'error' : 'success',
    entityId: asEntityUuid(run.meetingId),
    details: { status: run.status },
  };
  return emit('teams.recording_delete', () => recordEvent(event));
}

/** The server-held Teams result was deleted: handoff (server, the person) or ttl sweep (system, the owner if known). */
export function recordTeamsStashDelete(run: {
  trigger: 'handoff' | 'ttl';
  meetingId: string;
  userId?: string | null;
  failed?: boolean;
}): Promise<void> {
  const event: AuditEventOf<'teams.stash_delete'> = {
    type: 'teams.stash_delete',
    source: run.trigger === 'handoff' ? 'server' : 'system',
    ...(run.userId ? { actorUserId: run.userId } : {}),
    ...(run.failed ? { outcome: 'error' as const } : {}),
    entityId: asEntityUuid(run.meetingId),
    details: { trigger: run.trigger },
  };
  return emit('teams.stash_delete', () => recordEvent(event));
}
