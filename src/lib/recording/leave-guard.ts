import { useSyncExternalStore } from 'react';

// "Leaving now would interrupt a recording." Whatever is recording registers how to
// pause it for leaving. The app's own navigation (TopBar) reads the guard through
// useLeaveGuard and pauses the recording through pauseBeforeLeaving before it
// navigates, so its batches are stored first. The browser cannot wait for that: a tab
// close, reload or crash only gets the beforeunload confirmation, attached while the
// guard is up. Either way the recording is left paused, to continue or finish later.

let pauseRecording: (() => Promise<void>) | null = null;
const listeners = new Set<() => void>();

function confirmLeave(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Older browsers show the confirmation only when returnValue is set.
  event.returnValue = '';
}

/** Raises the guard with how to pause the recording for leaving, or lowers it with null. */
export function setLeaveGuard(pause: (() => Promise<void>) | null): void {
  const wasGuarded = pauseRecording !== null;
  pauseRecording = pause;
  if (wasGuarded === (pause !== null)) return;
  if (pause) window.addEventListener('beforeunload', confirmLeave);
  else window.removeEventListener('beforeunload', confirmLeave);
  for (const listener of listeners) listener();
}

export function isLeaveGuarded(): boolean {
  return pauseRecording !== null;
}

/** Pauses the recording that guards leaving; resolves once what it recorded is stored. */
export async function pauseBeforeLeaving(): Promise<void> {
  await pauseRecording?.();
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
