import { describe, it, expect, vi, afterEach } from 'vitest';
import { recordLeave, leftAudio, forgetLeave, type LeftAudio } from './left-recordings';

const audio: LeftAudio = { blob: new Blob(['a']), mimeType: 'audio/webm', durationSeconds: 3, resumedAt: undefined };

afterEach(() => {
  vi.useRealTimers();
  forgetLeave('m');
});

describe('left recordings', () => {
  it('waits for the leave and returns its audio until forgotten', async () => {
    recordLeave('m', Promise.resolve(audio));
    expect(await leftAudio('m')).toBe(audio);
    forgetLeave('m');
    expect(await leftAudio('m')).toBeNull();
  });

  it('turns a failed leave into no audio', async () => {
    recordLeave('m', Promise.reject(new Error('quota')));
    expect(await leftAudio('m')).toBeNull();
  });

  // Reopening the meeting must not hang on a store that is slow or stuck.
  it('gives up after waitMs, and the audio can be asked for again later', async () => {
    vi.useFakeTimers();
    let finish: (a: LeftAudio) => void = () => {};
    recordLeave('m', new Promise<LeftAudio>((resolve) => { finish = resolve; }));
    const bounded = leftAudio('m', { waitMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await bounded).toBeNull();

    finish(audio);
    expect(await leftAudio('m')).toBe(audio);
  });
});
