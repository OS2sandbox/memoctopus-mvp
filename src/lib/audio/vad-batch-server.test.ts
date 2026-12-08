import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockTranscribeRaw = vi.hoisted(() => vi.fn());

vi.mock('@/lib/ai/transcription', () => ({
  HviskeProvider: class {
    transcribeRaw = mockTranscribeRaw;
  },
}));

const mockDecode = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audio/decode-server', () => ({
  decodeToMono16k: mockDecode,
}));

import { transcribeVadBatches, transcribeBySpeaker, type BatchEvent } from './vad-batch-server';
import type { ReadyBatch } from './vad-batch';

function makeBatch(startSecond: number, durationS = 27): ReadyBatch {
  return {
    wav: new Blob([new Uint8Array(100)], { type: 'audio/wav' }),
    intervals: [{
      originalStart: startSecond,
      originalEnd: startSecond + durationS,
      wavOffset: 0,
      wavDuration: durationS,
    }],
    totalWavDuration: durationS,
  };
}

beforeEach(() => {
  mockTranscribeRaw.mockReset();
  delete process.env.HVISKE_BATCH_CONCURRENCY;
});

describe('transcribeVadBatches', () => {
  it('returns empty result for zero batches', async () => {
    const result = await transcribeVadBatches([]);
    expect(result).toEqual({ segments: [], totalBatches: 0, totalSpeechSeconds: 0, failedSeconds: 0 });
  });

  it('keeps at most 8 batches in flight by default', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockTranscribeRaw.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { text: 'hej med dig', latencyMs: 5 };
    });

    const batches = Array.from({ length: 30 }, (_, i) => makeBatch(i * 27));
    await transcribeVadBatches(batches);
    expect(maxInFlight).toBe(8);
  });

  it('respects HVISKE_BATCH_CONCURRENCY as backpressure', async () => {
    process.env.HVISKE_BATCH_CONCURRENCY = '4';
    let inFlight = 0;
    let maxInFlight = 0;
    mockTranscribeRaw.mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return { text: 'hej', latencyMs: 2 };
    });

    await transcribeVadBatches(Array.from({ length: 12 }, (_, i) => makeBatch(i * 27)));
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  it('sorts segments across out-of-order batch completions', async () => {
    const texts = ['første batch.', 'anden batch.'];
    let call = 0;
    mockTranscribeRaw.mockImplementation(async () => {
      const i = call++;
      // First batch resolves LAST.
      await new Promise((r) => setTimeout(r, i === 0 ? 10 : 1));
      return { text: texts[i], latencyMs: 1 };
    });

    const { segments } = await transcribeVadBatches([makeBatch(0), makeBatch(27)]);
    expect(segments.map((s) => s.text)).toEqual(['første batch.', 'anden batch.']);
    expect(segments[0].start).toBeLessThan(segments[1].start);
  });

  it('retries failed batches once after the first wave instead of dropping them', async () => {
    let attempts = 0;
    mockTranscribeRaw.mockImplementation(async () => {
      if (attempts++ === 0) throw new Error('timeout');
      return { text: 'reddet batch', latencyMs: 1 };
    });

    const { segments, failedSeconds } = await transcribeVadBatches([makeBatch(0)]);
    expect(attempts).toBe(2);
    expect(failedSeconds).toBe(0);
    expect(segments.map((s) => s.text).join(' ')).toBe('reddet batch');
  });

  it('reports permanently failed seconds rather than silently dropping audio', async () => {
    mockTranscribeRaw.mockRejectedValue(new Error('server down'));

    const { segments, failedSeconds } = await transcribeVadBatches([makeBatch(0)]);
    expect(segments).toEqual([]);
    expect(failedSeconds).toBe(27);
  });

  it('emits one progress event per batch with running counts', async () => {
    mockTranscribeRaw.mockResolvedValue({ text: 'hej', latencyMs: 1 });
    const events: BatchEvent[] = [];

    await transcribeVadBatches([makeBatch(0), makeBatch(27), makeBatch(54)], (e) => events.push(e));

    expect(events).toHaveLength(3);
    expect(events.map((e) => e.completedBatches).sort()).toEqual([1, 2, 3]);
    expect(events.every((e) => e.totalBatches === 3)).toBe(true);
  });

  it('filters hallucinated repetitions to empty segments', async () => {
    mockTranscribeRaw.mockResolvedValue({ text: 'ja ja ja ja ja ja', latencyMs: 1 });
    const { segments } = await transcribeVadBatches([makeBatch(0)]);
    expect(segments).toEqual([]);
  });

  // The old guard answered a boolean and this path dropped the WHOLE batch, so a
  // window that transcribed correctly for eight seconds and then span out
  // contributed nothing at all. A pure-loop batch is empty either way, which is
  // why that case alone did not pin the change.
  it('keeps the real words a degenerating batch produced before the loop', async () => {
    mockTranscribeRaw.mockResolvedValue({
      text: 'Vi tager budgettet på næste møde. ' + 'det er fastet. '.repeat(20),
      latencyMs: 1,
    });

    const { segments } = await transcribeVadBatches([makeBatch(0)]);

    const text = segments.map((s) => s.text).join(' ');
    expect(text).toContain('Vi tager budgettet på næste møde.');
    expect(text.match(/fastet/g)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  // Subtitle credits are not repetitive, so the repetition guard never saw them
  // and they reached the referat as if somebody had said them.
  it('drops a subtitle credit emitted over near-silence', async () => {
    mockTranscribeRaw.mockResolvedValue({
      text: 'Danske tekster af Jesper Buhl Scandinavian Text Service 2018',
      latencyMs: 1,
    });
    const { segments } = await transcribeVadBatches([makeBatch(0)]);
    expect(segments).toEqual([]);
  });
});

// ─── transcribeBySpeaker (OS2sandbox/memoctopus-mvp#130) ─────────────────────────

describe('transcribeBySpeaker', () => {
  const SR = 16_000;
  // 12 s of audio: a tone 0.5–4 s (first speaker) and 6–10 s (second), silence elsewhere.
  function twoVoices(): Float32Array {
    const x = new Float32Array(12 * SR);
    for (const [a, b] of [[0.5, 4], [6, 10]]) {
      for (let i = a * SR; i < b * SR; i++) x[i] = 0.2 * Math.sin((2 * Math.PI * 220 * i) / SR);
    }
    return x;
  }
  const turns = [
    { speaker: 'SPEAKER_01', start: 0.5, end: 4 },
    { speaker: 'SPEAKER_00', start: 6, end: 10 },
  ];

  beforeEach(() => mockDecode.mockReset().mockResolvedValue(twoVoices()));

  it('transcribes each speaker region on its own and labels it with that speaker', async () => {
    mockTranscribeRaw.mockResolvedValue({ text: 'Hej med dig.', latencyMs: 1 });

    const segments = await transcribeBySpeaker(Buffer.from('x'), turns);

    expect(mockTranscribeRaw).toHaveBeenCalledTimes(2);
    expect(segments!.map((s) => s.speaker)).toEqual(['Taler 1', 'Taler 2']);
    // the second region's text is placed in the second region, not spread across both
    expect(segments![0].start).toBeLessThan(5);
    expect(segments![1].start).toBeGreaterThanOrEqual(5);
  });

  it('numbers speakers by first appearance, not by the diarizer label', async () => {
    mockTranscribeRaw.mockResolvedValue({ text: 'Ja.', latencyMs: 1 });
    const segments = await transcribeBySpeaker(Buffer.from('x'), turns);
    // SPEAKER_01 speaks first, so it is Taler 1
    expect(segments![0].speaker).toBe('Taler 1');
  });

  it('returns null without turns, so the caller keeps its transcript', async () => {
    expect(await transcribeBySpeaker(Buffer.from('x'), [])).toBeNull();
    expect(mockDecode).not.toHaveBeenCalled();
  });

  // Reported in review: [] was taken as success by the Teams path and stored an empty
  // transcript in place of the first pass.
  it('returns null, never [], when no text comes out', async () => {
    mockTranscribeRaw.mockResolvedValue({ text: '', latencyMs: 1 });
    expect(await transcribeBySpeaker(Buffer.from('x'), turns)).toBeNull();
  });

  it('returns null when every turn is too short to make a region', async () => {
    const flicker = [{ speaker: 'SPEAKER_00', start: 1, end: 1.2 }, { speaker: 'SPEAKER_01', start: 2, end: 2.1 }];
    expect(await transcribeBySpeaker(Buffer.from('x'), flicker)).toBeNull();
  });

  it('returns null when a region could not be transcribed even after the retry', async () => {
    mockTranscribeRaw.mockResolvedValueOnce({ text: 'Hej.', latencyMs: 1 }).mockRejectedValue(new Error('hviske down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await transcribeBySpeaker(Buffer.from('x'), turns)).toBeNull();
  });
});
