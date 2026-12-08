import { useSyncExternalStore } from 'react';

// "Leaving now would interrupt a recording." Whatever is recording registers how to
// stop it. The app's own navigation (TopBar) reads the guard through useLeaveGuard
// and stops the recording through stopBeforeLeaving before it navigates, so leaving
// that way settles the recording as the stop button does. The browser cannot wait for
// that: a tab close, reload or crash only gets the beforeunload confirmation, attached
// while the guard is up, and leaves an interrupted recording to resume later.

let stopRecording: (() => Promise<void>) | null = null;
const listeners = new Set<() => void>();

function confirmLeave(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Older browsers show the confirmation only when returnValue is set.
  event.returnValue = '';
}

/** Raises the guard with the recording's stop, or lowers it with null. */
export function setLeaveGuard(stop: (() => Promise<void>) | null): void {
  const wasGuarded = stopRecording !== null;
  stopRecording = stop;
  if (wasGuarded === (stop !== null)) return;
  if (stop) window.addEventListener('beforeunload', confirmLeave);
  else window.removeEventListener('beforeunload', confirmLeave);
  for (const listener of listeners) listener();
}

export function isLeaveGuarded(): boolean {
  return stopRecording !== null;
}

/** Stops the recording that guards leaving; resolves once the stop is stored. */
export async function stopBeforeLeaving(): Promise<void> {
  await stopRecording?.();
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
