// A recording left inside the app (the browser's back button, a meeting tab, the top
// bar) is paused, not finished: its batches are in the ledger as a closed tab's are,
// so reopening the meeting offers to continue it or go to Gennemgang. Unlike a closed
// tab, this tab still has the session's audio. It is held here, in memory and never
// stored, so that going to Gennemgang keeps it for playback and speaker detection.
// One entry per meeting, kept for the life of the page, like the batch queue, but
// never past the time a paused recording can be continued (pausedRecordingTtlMs).

import { pausedRecordingTtlMs } from '@/lib/storage/recording';

export type LeftAudio = {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
  // Where the session started on the meeting's timeline when it resumed an earlier
  // one; its audio then covers only that session.
  resumedAt: number | undefined;
};

const leaves = new Map<string, Promise<LeftAudio | null>>();
const expiries = new Map<string, ReturnType<typeof setTimeout>>();

/** Records that a recording is being left; `leaving` resolves once its batches are stored, with its audio. */
export function recordLeave(meetingId: string, leaving: Promise<LeftAudio | null>): void {
  forgetLeave(meetingId);
  leaves.set(meetingId, leaving.catch(() => null));
  expiries.set(meetingId, setTimeout(() => forgetLeave(meetingId), pausedRecordingTtlMs()));
}

/**
 * Waits for the leave in progress, so the ledger is complete before it is read, and
 * returns the audio it left. Null when the recording was not left in this tab, or when
 * `waitMs` passes first (the leave goes on; its audio can be asked for again).
 */
export async function leftAudio(meetingId: string, { waitMs }: { waitMs?: number } = {}): Promise<LeftAudio | null> {
  const leaving = leaves.get(meetingId);
  if (!leaving) return null;
  if (waitMs === undefined) return leaving;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([leaving, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Drops the held audio: the recording continues, is finished or is deleted. */
export function forgetLeave(meetingId: string): void {
  leaves.delete(meetingId);
  clearTimeout(expiries.get(meetingId));
  expiries.delete(meetingId);
}
