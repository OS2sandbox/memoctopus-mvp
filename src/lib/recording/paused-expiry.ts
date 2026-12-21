import { dropRecordingAudio, pausedRecordingTtlMs } from '@/lib/storage/recording';
import { reportAuditEvent } from '@/lib/audit/client';
import { finishRecording } from './finish';
import { forgetLeave } from './left-recordings';

// A left recording (paused by Back, a meeting tab, the top bar, a closed tab or a
// reload) can be continued for pausedRecordingTtlMs() after it was paused. After that
// it is finished on its own, from the text it has, without audio: its waiting audio
// is deleted and whatever it held in memory is dropped.
//
// Only the browser can do this: the meeting, its text and its ledger live in this
// browser's IndexedDB, and the server has no record of an in-person recording. It
// happens when the meeting is opened, and on RecordingRecovery's runs (every page
// load of the app, coming online, hourly).

/** When a recording paused at `pausedAt` (ms) can no longer be continued. */
export function pausedDeadline(pausedAt: number): number {
  return pausedAt + pausedRecordingTtlMs();
}

export function isPausedRecordingExpired(pausedAt: number, now = Date.now()): boolean {
  return now >= pausedDeadline(pausedAt);
}

// Meetings recording in this tab right now. A recording paused with its own Pause
// button writes nothing while paused, so the ledger alone would make it look left.
const live = new Set<string>();

export function setRecordingLive(meetingId: string, isLive: boolean): void {
  if (isLive) live.add(meetingId);
  else live.delete(meetingId);
}

export function isRecordingLive(meetingId: string): boolean {
  return live.has(meetingId);
}

/** Finishes a paused recording at its time limit; the outcome is finishRecording's. */
export async function expirePausedRecording(meetingId: string): ReturnType<typeof finishRecording> {
  forgetLeave(meetingId);
  await dropRecordingAudio(meetingId);
  reportAuditEvent('meeting.recording_stop', meetingId, { trigger: 'auto_expired' });
  return finishRecording(meetingId);
}
