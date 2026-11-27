import { getDB, StoredAudio } from './db';
import { reportAuditEvent } from '@/lib/audit/client';
import { withRetractableReport } from '@/lib/audit/retractable-report';
import type { DeleteTrigger } from '@/lib/audit/events/meeting';

export async function saveAudio(meetingId: string, blob: Blob, mimeType: string): Promise<void> {
  const db = await getDB();
  await db.put('audio', { meetingId, blob, mimeType });
}

export async function getAudio(meetingId: string): Promise<StoredAudio | null> {
  const db = await getDB();
  return (await db.get('audio', meetingId)) ?? null;
}

export async function deleteAudio(
  meetingId: string,
  // Why it was deleted, for the audit log: the person asked (default) or the app did it on its own.
  opts: { trigger?: DeleteTrigger } = {},
): Promise<void> {
  const trigger = opts.trigger ?? 'user';
  // An automatic delete is reported FIRST, before anything is awaited (it can run from the pagehide purge,
  // where a frozen page never gets further); withRetractableReport retracts it when there was no audio or
  // the delete failed. The only reporter of meeting.audio_delete; no audio (a Teams meeting) reports nothing.
  await withRetractableReport(
    trigger !== 'user',
    () => reportAuditEvent('meeting.audio_delete', meetingId, { trigger }),
    async (retractIfMissing) => {
      const db = await getDB();
      // One readwrite transaction with both requests issued back to back: the delete is queued before any await.
      const tx = db.transaction('audio', 'readwrite');
      const keyRequest = tx.store.getKey(meetingId);
      // A failed delete also rejects tx.done below; this request's own rejection must not go unhandled.
      tx.store.delete(meetingId).catch(() => undefined);
      const existed = (await keyRequest) !== undefined;
      if (!existed) retractIfMissing();
      await tx.done;
      return existed;
    },
    () => reportAuditEvent('meeting.audio_delete', meetingId, { trigger }, { outcome: 'error' }),
  );
}
