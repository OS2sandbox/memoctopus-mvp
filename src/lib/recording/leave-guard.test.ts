// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { setLeaveGuard, isLeaveGuarded, useLeaveGuard, pauseBeforeLeaving } from './leave-guard';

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
  it('asks before unloading only while guarded', () => {
    expect(leave()).toBe(false);

    setLeaveGuard(stop);
    expect(isLeaveGuarded()).toBe(true);
    expect(leave()).toBe(true);

    setLeaveGuard(null);
    expect(isLeaveGuarded()).toBe(false);
    expect(leave()).toBe(false);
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
