import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockTranscribe = vi.hoisted(() => vi.fn());
const mockDiarize = vi.hoisted(() => vi.fn());
const mockStoreTranscript = vi.hoisted(() => vi.fn());
const mockEnsemble = vi.hoisted(() => vi.fn());
const mockIsEnsemble = vi.hoisted(() => vi.fn(() => false));
const mockBySpeaker = vi.hoisted(() => vi.fn());

vi.mock('@/lib/audio/vad-batch-server', () => ({
  transcribeWithVadBatches: mockTranscribe,
  transcribeBySpeaker: mockBySpeaker,
  transcribeEnsemble: mockEnsemble,
  isEnsembleDiarization: mockIsEnsemble,
}));

vi.mock('@/lib/ai/diarization', () => ({
  getDiarizationProvider: () => ({ diarize: mockDiarize }),
}));

vi.mock('@/lib/pending-artifacts', () => ({
  storePendingTranscript: mockStoreTranscript,
}));

import { transcribeRecording } from './transcribe-recording';

const SEGMENTS = [
  { speaker: 'Taler 1', start: 0, end: 3, text: 'hej' },
  { speaker: 'Taler 1', start: 4, end: 8, text: 'med dig' },
];
const TURNS = [
  { speaker: 'SPEAKER_00', start: 0, end: 3.5 },
  { speaker: 'SPEAKER_01', start: 3.5, end: 9 },
];

beforeEach(() => {
  // null = per-speaker pass unavailable, so the existing tests exercise the merge path.
  mockBySpeaker.mockReset().mockResolvedValue(null);
  mockTranscribe.mockReset();
  mockDiarize.mockReset();
  mockStoreTranscript.mockReset().mockResolvedValue(undefined);
  mockEnsemble.mockReset();
  mockIsEnsemble.mockReset().mockReturnValue(false);
});

describe('transcribeRecording', () => {
  it('ensemble mode: stashes diarized segments from one call, skipping the diarization pass', async () => {
    mockIsEnsemble.mockReturnValue(true);
    const ENSEMBLE_SEGMENTS = [
      { speaker: 'Taler 1', start: 0, end: 3, text: 'hej' },
      { speaker: 'Taler 2', start: 3, end: 6, text: 'dav' },
    ];
    mockEnsemble.mockResolvedValueOnce(ENSEMBLE_SEGMENTS);

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');

    expect(mockEnsemble).toHaveBeenCalledOnce();
    expect(mockTranscribe).not.toHaveBeenCalled();
    expect(mockDiarize).not.toHaveBeenCalled();
    const [meetingId, transcript] = mockStoreTranscript.mock.calls[0];
    expect(meetingId).toBe('m1');
    expect(transcript).toMatchObject({ status: 'ready', diarized: true });
    expect(transcript.segments).toEqual(ENSEMBLE_SEGMENTS);
  });

  it('stashes a ready transcript with diarized speaker labels', async () => {
    mockTranscribe.mockResolvedValueOnce(SEGMENTS);
    mockDiarize.mockResolvedValueOnce(TURNS);

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');

    expect(mockStoreTranscript).toHaveBeenCalledTimes(1);
    const [meetingId, transcript] = mockStoreTranscript.mock.calls[0];
    expect(meetingId).toBe('m1');
    expect(transcript.status).toBe('ready');
    expect(transcript.diarized).toBe(true);
    // Speaker turns merged in: the two segments overlap different turns.
    expect(transcript.segments).toHaveLength(2);
    expect(transcript.segments[0].speaker).not.toBe(transcript.segments[1].speaker);
  });

  it('uses the per-speaker re-transcription when it succeeds', async () => {
    const perSpeaker = [
      { speaker: 'Taler 1', start: 0, end: 3.5, text: 'hej med' },
      { speaker: 'Taler 2', start: 3.5, end: 8, text: 'dig' },
    ];
    mockTranscribe.mockResolvedValueOnce(SEGMENTS);
    mockDiarize.mockResolvedValueOnce(TURNS);
    mockBySpeaker.mockResolvedValueOnce(perSpeaker);

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');

    expect(mockBySpeaker).toHaveBeenCalledWith(Buffer.from('audio'), TURNS);
    expect(mockStoreTranscript.mock.calls[0][1].segments).toEqual(perSpeaker);
  });

  it('falls back to merging the turns when the per-speaker pass throws', async () => {
    mockTranscribe.mockResolvedValueOnce(SEGMENTS);
    mockDiarize.mockResolvedValueOnce(TURNS);
    mockBySpeaker.mockRejectedValueOnce(new Error('decode failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');

    const transcript = mockStoreTranscript.mock.calls[0][1];
    expect(transcript.status).toBe('ready');
    expect(transcript.segments.map((s: { text: string }) => s.text)).toEqual(['hej', 'med dig']);
  });

  it('runs transcription and diarization in parallel on the same buffer', async () => {
    let diarizeStarted = false;
    mockDiarize.mockImplementationOnce(async () => { diarizeStarted = true; return []; });
    mockTranscribe.mockImplementationOnce(async () => {
      // Diarization must have been dispatched before transcription resolves.
      await Promise.resolve();
      expect(diarizeStarted).toBe(true);
      return SEGMENTS;
    });

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');
    expect(mockDiarize).toHaveBeenCalledOnce();
    expect(mockDiarize.mock.calls[0][1]).toBe('audio/webm');
  });

  it('ships the transcript with default labels when diarization fails', async () => {
    mockTranscribe.mockResolvedValueOnce(SEGMENTS);
    mockDiarize.mockRejectedValueOnce(new Error('tunnel down'));

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');

    const [, transcript] = mockStoreTranscript.mock.calls[0];
    expect(transcript.status).toBe('ready');
    expect(transcript.diarized).toBe(false);
    expect(transcript.segments).toEqual(SEGMENTS);
  });

  it('marks the stash failed when transcription fails', async () => {
    mockTranscribe.mockRejectedValueOnce(new Error('ffmpeg missing'));
    mockDiarize.mockResolvedValueOnce(TURNS);

    await transcribeRecording('m1', Buffer.from('audio'), 'audio/webm');

    expect(mockStoreTranscript).toHaveBeenCalledWith('m1', { status: 'failed' });
  });

  it('never throws — a failure is recorded in the stash', async () => {
    mockTranscribe.mockRejectedValueOnce(new Error('boom'));
    mockDiarize.mockRejectedValueOnce(new Error('boom'));
    mockStoreTranscript.mockRejectedValue(new Error('disk full'));

    await expect(transcribeRecording('m1', Buffer.from('audio'), 'audio/webm')).resolves.toBeUndefined();
  });
});
