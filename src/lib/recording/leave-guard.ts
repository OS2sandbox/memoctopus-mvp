import { useSyncExternalStore } from 'react';

// "Leaving now would pause a recording." Whatever is recording registers how to
// pause it for leaving. The app's own navigation (TopBar) reads the guard through
// useLeaveGuard and pauses the recording through pauseBeforeLeaving before it
// navigates, so its batches are usually stored first, but it waits at most
// PAUSE_WAIT_MS: leaving is never held up, and the writes go on in the background.
//
// Nothing asks the browser to hold a page (no beforeunload). Its question also stops
// the back button whenever Back leaves the document (the meeting was opened by URL,
// reloaded, or opened in a new tab), which trapped people on a running recording.
// A tab close, reload or Back across documents leaves the recording paused like any
// other leave, from what the checkpoints stored.

/** How long leaving waits for a recording's pause to be stored before it goes anyway. */
export const PAUSE_WAIT_MS = 3_000;

let pauseRecording: (() => Promise<void>) | null = null;
const listeners = new Set<() => void>();

/** Raises the guard with how to pause the recording for leaving, or lowers it with null. */
export function setLeaveGuard(pause: (() => Promise<void>) | null): void {
  const wasGuarded = pauseRecording !== null;
  pauseRecording = pause;
  if (wasGuarded === (pause !== null)) return;
  for (const listener of listeners) listener();
}

export function isLeaveGuarded(): boolean {
  return pauseRecording !== null;
}

/**
 * Pauses the recording that guards leaving; resolves once what it recorded is stored,
 * or after PAUSE_WAIT_MS, whichever comes first. Rejects if the pause fails.
 */
export async function pauseBeforeLeaving(): Promise<void> {
  const pausing = pauseRecording?.();
  if (!pausing) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pausing, new Promise<void>((resolve) => { timer = setTimeout(resolve, PAUSE_WAIT_MS); })]);
  } finally {
    clearTimeout(timer);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLeaveGuard(): boolean {
  return useSyncExternalStore(subscribe, isLeaveGuarded, () => false);
}
