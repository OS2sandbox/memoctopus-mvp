// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PAUSED_RECORDING_TTL_MS, PAUSED_TTL_OVERRIDE_KEY, pausedRecordingTtlMs } from '@/lib/storage/recording';
import { isPausedRecordingExpired, pausedDeadline } from './paused-expiry';

afterEach(() => {
  localStorage.clear();
  vi.unstubAllEnvs();
});

describe('paused recording time limit', () => {
  it('is reached 24 hours after the pause, not a minute before', () => {
    const pausedAt = Date.parse('2026-03-10T13:32:00Z');
    expect(PAUSED_RECORDING_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(pausedDeadline(pausedAt)).toBe(pausedAt + PAUSED_RECORDING_TTL_MS);
    expect(isPausedRecordingExpired(pausedAt, pausedAt + PAUSED_RECORDING_TTL_MS - 60_000)).toBe(false);
    expect(isPausedRecordingExpired(pausedAt, pausedAt + PAUSED_RECORDING_TTL_MS)).toBe(true);
  });

  // So expiry can be tried in development without waiting a day.
  it('can be shortened in development, never lengthened, and not at all in production', () => {
    localStorage.setItem(PAUSED_TTL_OVERRIDE_KEY, '60000');
    expect(pausedRecordingTtlMs()).toBe(60_000);
    localStorage.setItem(PAUSED_TTL_OVERRIDE_KEY, String(PAUSED_RECORDING_TTL_MS * 2));
    expect(pausedRecordingTtlMs()).toBe(PAUSED_RECORDING_TTL_MS);
    localStorage.setItem(PAUSED_TTL_OVERRIDE_KEY, 'nonsense');
    expect(pausedRecordingTtlMs()).toBe(PAUSED_RECORDING_TTL_MS);

    localStorage.setItem(PAUSED_TTL_OVERRIDE_KEY, '60000');
    vi.stubEnv('NODE_ENV', 'production');
    expect(pausedRecordingTtlMs()).toBe(PAUSED_RECORDING_TTL_MS);
  });
});
