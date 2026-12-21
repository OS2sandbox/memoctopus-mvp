import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGetTranscript = vi.hoisted(() => vi.fn());
const mockSaveSegments = vi.hoisted(() => vi.fn());
const mockNotify = vi.hoisted(() => vi.fn());

vi.mock('@/lib/storage', () => ({
  getTranscript: mockGetTranscript,
  saveTranscriptSegments: mockSaveSegments,
}));
vi.mock('@/lib/transcript-events', () => ({ notifyTranscriptUpdated: mockNotify }));

import {
  fetchDiarizationTurns,
  startDiarization,
  finishDiarization,
  ensureDiarization,
  isDiarizationInFlight,
} from './diarize-client';
import type { SpeakerTurn } from '@/lib/ai/diarization';

// The diarize route answers with an NDJSON stream: pings while it waits, then a
// terminal done/error event. A successful body here includes a ping so every test
// exercises the skip-pings path.
function streamOf(lines: unknown[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(line) + '\n'));
      }
      controller.close();
    },
  });
}

function jsonResponse(body: { turns?: unknown }, ok = true): Response {
  const lines = ok ? [{ type: 'ping' }, { type: 'done', turns: body.turns }] : [];
  return { ok, status: ok ? 200 : 500, body: streamOf(lines) } as unknown as Response;
}

function ndjsonRawResponse(lines: unknown[]): Response {
  return { ok: true, status: 200, body: streamOf(lines) } as unknown as Response;
}

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal('fetch', mockFetch);
  mockGetTranscript.mockReset();
  mockSaveSegments.mockReset().mockResolvedValue(undefined);
  mockNotify.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

const wav = new Blob([new Uint8Array(3000)], { type: 'audio/wav' });
const TALER1 = 'Taler 1';
const seg = (start: number, end: number, speaker = TALER1) => ({ speaker, start, end, text: 'x' });

describe('fetchDiarizationTurns', () => {
  it('POSTs the WAV to the diarize route and returns the turns', async () => {
    const turns = [{ speaker: 'SPEAKER_00', start: 0, end: 2 }];
    mockFetch.mockResolvedValueOnce(jsonResponse({ turns }));

    const result = await fetchDiarizationTurns('meet-1', wav);

    expect(result).toEqual(turns);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('/api/meetings/meet-1/diarize');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
  });

  // The server enforces DIARIZATION_TIMEOUT_MS. A browser-side limit of its own could only
  // be shorter or equal, and was baked in at build time, so a long meeting died here first.
  it('sets no time limit of its own and waits for the server', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ turns: [] }));

    await fetchDiarizationTurns('meet-1', wav);

    expect(mockFetch.mock.calls[0][1].signal).toBeUndefined();
  });

  it('returns null when the response is not ok (service unreachable)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({}, false));
    expect(await fetchDiarizationTurns('m', wav)).toBeNull();
  });

  it('returns [] when it ran but turns is missing or not an array', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ turns: null }));
    expect(await fetchDiarizationTurns('m', wav)).toEqual([]);
  });

  it('returns null when the request throws (service/tunnel down)', async () => {
    mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await fetchDiarizationTurns('m', wav)).toBeNull();
  });

  it('returns null on a terminal error event from the route', async () => {
    mockFetch.mockResolvedValueOnce(ndjsonRawResponse([{ type: 'ping' }, { type: 'error' }]));
    expect(await fetchDiarizationTurns('m', wav)).toBeNull();
  });

  // The whole point of the stream: a connection cut mid-wait ends the stream
  // without a terminal event, and must read as failure, not as "no speakers".
  it('returns null when the stream ends without a done/error event', async () => {
    mockFetch.mockResolvedValueOnce(ndjsonRawResponse([{ type: 'ping' }, { type: 'ping' }]));
    expect(await fetchDiarizationTurns('m', wav)).toBeNull();
  });

  it('handles events split across chunk boundaries', async () => {
    const turns = [{ speaker: 'SPEAKER_00', start: 0, end: 2 }];
    const payload = JSON.stringify({ type: 'ping' }) + '\n' + JSON.stringify({ type: 'done', turns }) + '\n';
    const encoded = new TextEncoder().encode(payload);
    const mid = Math.floor(encoded.length / 2);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.slice(0, mid));
        controller.enqueue(encoded.slice(mid));
        controller.close();
      },
    });
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, body } as unknown as Response);
    expect(await fetchDiarizationTurns('m', wav)).toEqual(turns);
  });
});

describe('diarization lifecycle (start / finish / ensure)', () => {
  const TURNS: SpeakerTurn[] = [
    { speaker: 'SPEAKER_00', start: 0, end: 5 },
    { speaker: 'SPEAKER_01', start: 5, end: 10 },
  ];

  it('startDiarization marks the meeting in-flight; finishDiarization clears it', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ turns: [] }));
    mockGetTranscript.mockResolvedValueOnce({ segments: [seg(0, 5)], rawText: 'x' });

    const p = startDiarization('m-life', wav);
    expect(isDiarizationInFlight('m-life')).toBe(true);
    await finishDiarization('m-life', await p);
    expect(isDiarizationInFlight('m-life')).toBe(false);
  });

  it('finishDiarization merges speaker labels and marks status done', async () => {
    mockGetTranscript.mockResolvedValueOnce({
      segments: [seg(0, 5), seg(6, 10)],
      rawText: 'x x',
    });

    await finishDiarization('m1', TURNS);

    expect(mockSaveSegments).toHaveBeenCalledOnce();
    const [meetingId, segments, status] = mockSaveSegments.mock.calls[0];
    expect(meetingId).toBe('m1');
    expect(status).toBe('done');
    // Two distinct speakers assigned from the turns.
    expect(new Set(segments.map((s: { speaker: string }) => s.speaker)).size).toBe(2);
    expect(mockNotify).toHaveBeenCalledWith('m1');
  });

  it('finishDiarization clears the pending state to done even with zero turns', async () => {
    const segs = [seg(0, 5)];
    mockGetTranscript.mockResolvedValueOnce({ segments: segs, rawText: 'x' });

    await finishDiarization('m2', []);

    const [, savedSegments, status] = mockSaveSegments.mock.calls[0];
    expect(status).toBe('done');
    expect(savedSegments).toEqual(segs); // unchanged labels
    expect(mockNotify).toHaveBeenCalledWith('m2');
  });

  it('finishDiarization marks status failed (not done) when turns is null (service unreachable)', async () => {
    const segs = [seg(0, 5)];
    mockGetTranscript.mockResolvedValueOnce({ segments: segs, rawText: 'x' });

    await finishDiarization('m-fail', null);

    const [, savedSegments, status] = mockSaveSegments.mock.calls[0];
    expect(status).toBe('failed');
    expect(savedSegments).toEqual(segs); // labels untouched — nothing to assign
    expect(mockNotify).toHaveBeenCalledWith('m-fail');
  });

  it('finishDiarization clears pending when the transcript has zero segments (silent recording)', async () => {
    // The exact hang bug: an empty transcript saved with status 'pending' must still
    // be flipped to 'done', or the review screen's diarization spinner never stops
    // (and the safety-net retrigger loops forever on the same empty transcript).
    mockGetTranscript.mockResolvedValueOnce({ segments: [], rawText: '', diarizationStatus: 'pending' });

    await finishDiarization('m-empty', []);

    expect(mockSaveSegments).toHaveBeenCalledOnce();
    const [meetingId, savedSegments, status] = mockSaveSegments.mock.calls[0];
    expect(meetingId).toBe('m-empty');
    expect(savedSegments).toEqual([]);
    expect(status).toBe('done');
    expect(mockNotify).toHaveBeenCalledWith('m-empty');
  });

  it('finishDiarization does not re-save an empty transcript already marked done', async () => {
    mockGetTranscript.mockResolvedValueOnce({ segments: [], rawText: '', diarizationStatus: 'done' });
    await finishDiarization('m-empty-done', []);
    expect(mockSaveSegments).not.toHaveBeenCalled();
  });

  it('finishDiarization with an offset labels only the resumed session, from Taler 2', async () => {
    mockGetTranscript.mockResolvedValueOnce({
      segments: [seg(0, 5), seg(20, 25), seg(25, 30)],
      rawText: 'x x x',
    });

    await finishDiarization('m-resumed', TURNS, 20);

    const [, savedSegments, status] = mockSaveSegments.mock.calls[0];
    expect(savedSegments.map((s: { speaker: string }) => s.speaker)).toEqual(['Taler 1', 'Taler 2', 'Taler 3']);
    expect(status).toBe('done');
  });

  it('finishDiarization never clobbers manually relabelled speakers', async () => {
    const segs = [seg(0, 5, 'Anna'), seg(6, 10, 'Bo')];
    mockGetTranscript.mockResolvedValueOnce({ segments: segs, rawText: 'x x' });

    await finishDiarization('m3', TURNS);

    const [, savedSegments, status] = mockSaveSegments.mock.calls[0];
    expect(savedSegments).toEqual(segs); // user labels preserved
    expect(status).toBe('done'); // but pending still cleared
  });

  it('finishDiarization no-ops (no save) when no transcript is stored yet', async () => {
    mockGetTranscript.mockResolvedValueOnce(null);
    await finishDiarization('m4', TURNS);
    expect(mockSaveSegments).not.toHaveBeenCalled();
  });

  it('finishDiarization clears pending status and notifies even when the main try throws', async () => {
    // First getTranscript call (inside the try) throws; second call (in the catch
    // recovery block) returns a pending transcript so the UI is unblocked.
    mockGetTranscript
      .mockRejectedValueOnce(new Error('IndexedDB quota exceeded'))
      .mockResolvedValueOnce({ segments: [seg(0, 5)], rawText: 'x', diarizationStatus: 'pending' });

    await finishDiarization('m-throw', TURNS);

    // Recovery path: best-effort save should have been called to clear pending → done
    expect(mockSaveSegments).toHaveBeenCalledOnce();
    const [meetingId, , status] = mockSaveSegments.mock.calls[0];
    expect(meetingId).toBe('m-throw');
    expect(status).toBe('done');
    // notifyTranscriptUpdated must fire so the review screen exits the spinner
    expect(mockNotify).toHaveBeenCalledWith('m-throw');
    // in-flight marker must always be cleaned up
    expect(isDiarizationInFlight('m-throw')).toBe(false);
  });

  it('finishDiarization skips recovery save when transcript is already done after a throw', async () => {
    // Ensures we don't needlessly overwrite a transcript that was marked done by
    // a concurrent call.
    mockGetTranscript
      .mockRejectedValueOnce(new Error('tx conflict'))
      .mockResolvedValueOnce({ segments: [seg(0, 5)], rawText: 'x', diarizationStatus: 'done' });

    await finishDiarization('m-throw-done', TURNS);

    expect(mockSaveSegments).not.toHaveBeenCalled();
    expect(isDiarizationInFlight('m-throw-done')).toBe(false);
  });

  it('fetchDiarizationTurns logs a console.error when the response is non-OK', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce(jsonResponse({}, false));

    const result = await fetchDiarizationTurns('m-non-ok', wav);

    expect(result).toBeNull();
    // The call signature is ('[diarize] non-OK response:', res.status). res.status
    // is undefined in this fake, so only assert the label string was logged.
    expect(consoleSpy.mock.calls[0][0]).toContain('[diarize] non-OK');
    consoleSpy.mockRestore();
  });

  it('ensureDiarization runs a fresh pass when none is in flight', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ turns: TURNS }));
    mockGetTranscript.mockResolvedValueOnce({ segments: [seg(0, 5), seg(6, 10)], rawText: 'x x' });

    await ensureDiarization('m-ensure', wav);

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(mockSaveSegments).toHaveBeenCalledOnce();
    expect(isDiarizationInFlight('m-ensure')).toBe(false);
  });

  it('ensureDiarization no-ops when a pass is already in flight (no double work)', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ turns: [] }));
    startDiarization('m-dup', wav); // leaves it in-flight (not finished)
    mockFetch.mockClear();

    await ensureDiarization('m-dup', wav);

    expect(mockFetch).not.toHaveBeenCalled();
    // clean up the lingering in-flight marker for other tests
    await finishDiarization('m-dup', []);
  });
});
