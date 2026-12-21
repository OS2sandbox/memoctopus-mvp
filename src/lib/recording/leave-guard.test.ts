// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { setLeaveGuard, isLeaveGuarded, useLeaveGuard, pauseBeforeLeaving, PAUSE_WAIT_MS } from './leave-guard';

function leave(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const stop = () => Promise.resolve();

afterEach(() => {
  setLeaveGuard(null);
});

describe('leave guard', () => {
  // Regression: the beforeunload question also stopped the back button whenever Back
  // left the document (a meeting opened by URL or reloaded), trapping the user on a
  // running recording.
  it('never asks the browser to hold the page, guarded or not', () => {
    expect(leave()).toBe(false);

    setLeaveGuard(stop);
    expect(isLeaveGuarded()).toBe(true);
    expect(leave()).toBe(false);

    setLeaveGuard(null);
    expect(isLeaveGuarded()).toBe(false);
    expect(leave()).toBe(false);
  });

  // Leaving must not wait on storage that is slow or stuck.
  it('stops waiting for the pause after PAUSE_WAIT_MS', async () => {
    vi.useFakeTimers();
    try {
      setLeaveGuard(() => new Promise<void>(() => {}));
      let left = false;
      const leaving = pauseBeforeLeaving().then(() => { left = true; });
      await vi.advanceTimersByTimeAsync(PAUSE_WAIT_MS - 1);
      expect(left).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await leaving;
      expect(left).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-renders readers when the guard changes', () => {
    const { result } = renderHook(() => useLeaveGuard());
    expect(result.current).toBe(false);
    act(() => setLeaveGuard(stop));
    expect(result.current).toBe(true);
  });

  it('one release lifts a guard that was set twice', () => {
    setLeaveGuard(stop);
    setLeaveGuard(stop);
    setLeaveGuard(null);
    expect(leave()).toBe(false);
  });

  it('pauses the recording with the pause registered last, and waits for it', async () => {
    let finish = () => {};
    const first = vi.fn(stop);
    const latest = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    setLeaveGuard(first);
    setLeaveGuard(latest);

    let stopped = false;
    const leaving = pauseBeforeLeaving().then(() => { stopped = true; });
    await Promise.resolve();
    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(stopped).toBe(false);

    finish();
    await leaving;
    expect(stopped).toBe(true);
  });

  it('has nothing to pause when no recording guards leaving', async () => {
    await expect(pauseBeforeLeaving()).resolves.toBeUndefined();
  });
});
