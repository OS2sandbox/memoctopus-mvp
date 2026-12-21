// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { setStorageUserId } from '@/lib/storage/scope';
import { createMeeting, getMeeting, updateMeeting } from '@/lib/storage/meetings';
import { saveAudio } from '@/lib/storage/audio';
import { getTranscript } from '@/lib/storage/transcripts';
import {
  putBatch,
  completeBatch,
  listBatches,
  getPendingAudio,
  PENDING_AUDIO_TTL_MS,
  PAUSED_RECORDING_TTL_MS,
} from '@/lib/storage/recording';
import { setRecordingLive } from '@/lib/recording/paused-expiry';
import { RecordingRecovery } from './RecordingRecovery';

const mockReport = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audit/client', () => ({ reportAuditEvent: mockReport }));

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setStorageUserId(crypto.randomUUID());
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const ok = (text: string) => new Response(JSON.stringify({ text }), { status: 200 });
const wav = () => new Uint8Array(16).fill(1).buffer;

function batch(meetingId: string, seq: number) {
  return {
    meetingId,
    seq,
    session: 0,
    status: 'pending' as const,
    intervals: [{ originalStart: seq * 27, originalEnd: seq * 27 + 27, wavOffset: 0, wavDuration: 27 }],
    totalWavDuration: 27,
  };
}

// A recording stopped with seq 0 left for longer than the audio is kept and seq 1
// still waiting: the state a closed tab leaves behind.
async function stoppedRecording(status: 'processing' | 'recording') {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const meeting = await createMeeting({ title: 'Møde', status });
  await putBatch(batch(meeting.id, 0), wav());
  vi.setSystemTime(T0 + PENDING_AUDIO_TTL_MS);
  await putBatch(batch(meeting.id, 1), wav());
  vi.setSystemTime(T0 + PENDING_AUDIO_TTL_MS + 1);
  return meeting.id;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await act(() => new Promise((resolve) => setImmediate(resolve)));
  }
  throw new Error('condition never held');
}

describe('RecordingRecovery', () => {
  it('on mount sweeps expired audio, sends what waits and turns the ledger into the transcript', async () => {
    fetchMock.mockResolvedValue(ok('Hej.'));
    const meetingId = await stoppedRecording('processing');

    render(<RecordingRecovery />);
    await until(async () => (await getMeeting(meetingId))?.status === 'review');

    expect(await getMeeting(meetingId)).toMatchObject({ status: 'review', audioDeleted: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await getTranscript(meetingId))?.segments).toEqual([
      { speaker: 'Taler 1', start: 0, end: 27, text: '[Lyden fra 00:00 til 00:27 kunne ikke transskriberes]' },
      { speaker: 'Taler 1', start: 27, end: 54, text: 'Hej.' },
    ]);
    expect((await getTranscript(meetingId))?.diarizationStatus).toBe('done');
    expect(await listBatches(meetingId)).toEqual([]);
    expect(await getPendingAudio(meetingId, 1)).toBeNull();
  });

  it('keeps the stored recording of a meeting that has one and leaves diarization to the review', async () => {
    fetchMock.mockResolvedValue(ok('Hej.'));
    const meetingId = await stoppedRecording('processing');
    await saveAudio(meetingId, new Blob(['lyd']), 'audio/webm');

    render(<RecordingRecovery />);
    await until(async () => (await getMeeting(meetingId))?.status === 'review');

    expect((await getMeeting(meetingId))?.audioDeleted).toBe(false);
    expect((await getTranscript(meetingId))?.diarizationStatus).toBe('pending');
  });

  // Regression: an interrupted recording's waiting audio sat untranscribed until it expired.
  it('sends an interrupted recording\'s waiting audio but leaves resuming it to the user', async () => {
    fetchMock.mockResolvedValue(ok('Hej.'));
    const meetingId = await stoppedRecording('recording');

    render(<RecordingRecovery />);
    await until(async () => (await listBatches(meetingId))[1]?.status === 'done');

    expect((await getMeeting(meetingId))?.status).toBe('recording');
    expect((await listBatches(meetingId)).map((b) => b.status)).toEqual(['lost', 'done']);
    expect(await getPendingAudio(meetingId, 1)).toBeNull();
  });

  // Regression: another tab's live checkpoint was sent half-filled and its audio deleted.
  it('leaves the open checkpoint of an interrupted recording alone', async () => {
    fetchMock.mockResolvedValue(ok('Hej.'));
    const meeting = await createMeeting({ title: 'Møde', status: 'recording' });
    await putBatch({ ...batch(meeting.id, 0), status: 'open' }, wav());
    await putBatch(batch(meeting.id, 1), wav());

    render(<RecordingRecovery />);
    await until(async () => (await listBatches(meeting.id))[1]?.status === 'done');

    expect((await listBatches(meeting.id))[0]?.status).toBe('open');
    expect(await getPendingAudio(meeting.id, 0)).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('runs again when the connection comes back', async () => {
    fetchMock.mockResolvedValue(ok('Hej.'));
    const meetingId = await stoppedRecording('recording');
    render(<RecordingRecovery />);
    await until(async () => (await listBatches(meetingId))[0]?.status === 'lost');

    // Stopped after the first run had passed it by.
    await updateMeeting(meetingId, { status: 'processing' });
    window.dispatchEvent(new Event('online'));
    await until(async () => (await getMeeting(meetingId))?.status === 'review');

    expect((await getTranscript(meetingId))?.segments.at(-1)?.text).toBe('Hej.');
  });

  // A paused recording can be continued for a day; after that it is finished from
  // the text it has, without audio, whichever page of the app is opened.
  describe('a paused recording at its time limit', () => {
    // Paused at T0 with one transcribed slice and one whose audio still waits.
    async function pausedAtT0() {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
      const meeting = await createMeeting({ title: 'Møde', status: 'recording' });
      await putBatch(batch(meeting.id, 0), wav());
      await completeBatch(batch(meeting.id, 0), [{ speaker: 'Taler 1', start: 0, end: 27, text: 'Sagt før pausen.' }]);
      await putBatch(batch(meeting.id, 1), wav());
      return meeting.id;
    }

    it('finishes it after 24 hours, keeping the text and deleting the waiting audio unsent', async () => {
      fetchMock.mockResolvedValue(ok('Hej.'));
      mockReport.mockClear();
      const meetingId = await pausedAtT0();
      vi.setSystemTime(T0 + PAUSED_RECORDING_TTL_MS);

      render(<RecordingRecovery />);
      await until(async () => (await getMeeting(meetingId))?.status === 'review');

      expect(await getMeeting(meetingId)).toMatchObject({ status: 'review', audioDeleted: true });
      expect((await getTranscript(meetingId))?.segments.map((x) => x.text)).toEqual([
        'Sagt før pausen.',
        '[Lyden fra 00:27 til 00:54 kunne ikke transskriberes]',
      ]);
      expect(await getPendingAudio(meetingId, 1)).toBeNull();
      expect(await listBatches(meetingId)).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockReport).toHaveBeenCalledWith('meeting.recording_stop', meetingId, { trigger: 'auto_expired' });
    });

    it('leaves it to be continued a minute before', async () => {
      fetchMock.mockResolvedValue(ok('Hej.'));
      const meetingId = await pausedAtT0();
      vi.setSystemTime(T0 + PAUSED_RECORDING_TTL_MS - 60_000);

      render(<RecordingRecovery />);
      await until(async () => (await listBatches(meetingId))[1]?.status === 'done');

      expect((await getMeeting(meetingId))?.status).toBe('recording');
    });

    // Paused with its own Pause button, a recording writes nothing; it is not left.
    it('leaves a recording going on in this tab alone', async () => {
      fetchMock.mockResolvedValue(ok('Hej.'));
      const meetingId = await pausedAtT0();
      vi.setSystemTime(T0 + PAUSED_RECORDING_TTL_MS);
      setRecordingLive(meetingId, true);
      try {
        render(<RecordingRecovery />);
        // The slice's own audio limit has passed too, so the sweep gives it up.
        await until(async () => (await listBatches(meetingId))[1]?.status === 'lost');
        // Let the rest of the run (the expiry step comes after the sweep) finish.
        for (let i = 0; i < 50; i++) await act(() => new Promise((resolve) => setImmediate(resolve)));
        expect((await getMeeting(meetingId))?.status).toBe('recording');
        expect(mockReport).not.toHaveBeenCalledWith('meeting.recording_stop', meetingId, { trigger: 'auto_expired' });
      } finally {
        setRecordingLive(meetingId, false);
      }
    });
  });
});
