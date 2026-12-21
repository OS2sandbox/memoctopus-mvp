// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const saveAudio = vi.hoisted(() => vi.fn());
vi.mock('@/lib/storage/audio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storage/audio')>()),
  saveAudio,
}));

// The VAD needs a real microphone and WASM; the test plays its part by calling the
// callbacks the hook handed it.
const vad = vi.hoisted(() => ({ start: vi.fn(), destroy: vi.fn() }));
vi.mock('@ricky0123/vad-web', () => ({ MicVAD: { new: vi.fn(async () => vad) } }));

import { MicVAD } from '@ricky0123/vad-web';
import { useNoteRecorder } from './use-note-recorder';

const stopTrack = vi.fn();

// Hands over everything recorded as one chunk when stopped, like a recorder started
// with a timeslice that has not yet flushed.
// Like a real one, it throws when stopped a second time.
class FakeMediaRecorder {
  static isTypeSupported = () => true;
  static last: FakeMediaRecorder | null = null;
  mimeType = 'audio/webm';
  state = 'inactive';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    FakeMediaRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    if (this.state === 'inactive') throw new DOMException('already stopped', 'InvalidStateError');
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['lyd'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

// The transcribe-batches route's NDJSON stream, fed line by line by the test.
function ndjsonResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: { ok: true, status: 200, body } as unknown as Response,
    send: (event: object) => controller.enqueue(encoder.encode(JSON.stringify(event) + '\n')),
    close: () => controller.close(),
  };
}

const seg = (text: string, start: number) => ({ speaker: 'Taler 1', start, end: start + 2, text });

const fetchMock = vi.fn();

// Says `seconds` of speech once the VAD has started listening.
async function speak(seconds = 1) {
  await waitFor(() => expect(vad.start).toHaveBeenCalled());
  const options = vi.mocked(MicVAD.new).mock.calls.at(-1)![0]!;
  await act(async () => {
    await options.onSpeechEnd!(new Float32Array(16_000 * seconds));
  });
}

// The VAD's callbacks once it listens. From then on the partial tick runs on fake
// time; waitFor polls on real intervals, so it is faked only now.
async function listening() {
  await waitFor(() => expect(vad.start).toHaveBeenCalled());
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  return vi.mocked(MicVAD.new).mock.calls.at(-1)![0]!;
}

// Starts an utterance and hears a frame of it.
async function startSpeaking(options: Awaited<ReturnType<typeof listening>>) {
  await act(async () => {
    await options.onSpeechStart!();
    await options.onFrameProcessed!({ isSpeech: 1, notSpeech: 0 }, new Float32Array(512));
  });
}

const tick = () => act(() => vi.advanceTimersByTimeAsync(1500));

const utteranceCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/utterance'));

// Answers the utterance route with `utterance` and the batch pass with `batches`.
function route(utterance: (init: RequestInit) => Promise<unknown>, batches: () => unknown) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) =>
    url.endsWith('/utterance') ? utterance(init) : batches());
}

const said = (text: string) => async () => ({ ok: true, status: 200, json: async () => ({ text }) });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('useNoteRecorder', () => {
  it('shows live text while recording and replaces it with the transcribed take on stop, keeping no audio', async () => {
    const stream = ndjsonResponse();
    const replies = [said('Hej'), said('med dig')];
    route(() => replies.shift()!(), () => stream.response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));

    await act(() => result.current.start());
    expect(result.current.state).toBe('recording');

    await speak();
    await waitFor(() => expect(result.current.text).toBe('Hej'));
    await speak();
    await waitFor(() => expect(result.current.text).toBe('Hej med dig'));
    const [url, init] = utteranceCalls()[0];
    expect(url).toBe('/api/meetings/note-1/utterance');
    expect(((init.body as FormData).get('audio') as Blob).type).toBe('audio/wav');

    let finished!: Promise<string>;
    act(() => {
      finished = result.current.stop();
    });
    await waitFor(() => expect(result.current.state).toBe('transcribing'));
    expect(stopTrack).toHaveBeenCalled();
    expect(vad.destroy).toHaveBeenCalled();
    // The draft stays until the final text is back.
    expect(result.current.text).toBe('Hej med dig');

    const batchCall = fetchMock.mock.calls.find(([u]) => u === '/api/meetings/note-1/transcribe-batches')!;
    expect(await ((batchCall[1].body as FormData).get('audio') as Blob).text()).toBe('lyd');

    // Batches finish out of order; the text still reads in spoken order.
    stream.send({ type: 'done', segments: [seg('dig.', 27), seg('Hej med', 0)], failedSeconds: 0 });
    stream.close();

    await act(async () => {
      expect(await finished).toBe('Hej med dig.');
    });
    expect(result.current.text).toBe('Hej med dig.');
    expect(result.current.state).toBe('idle');
    expect(result.current.error).toBeNull();
    expect(saveAudio).not.toHaveBeenCalled();
  });

  it('sends a long utterance in parts the transcription server accepts', async () => {
    route(said('del'), () => ndjsonResponse().response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());

    await speak(20);

    await waitFor(() => expect(result.current.text).toBe('del del'));
    expect(utteranceCalls()).toHaveLength(2);
  });

  it('keeps recording when a live request fails, says so, and still delivers the take on stop', async () => {
    const replies = [
      async () => ({ ok: false, status: 502, json: async () => ({ error: 'Transcription failed' }) }),
      said('igen'),
    ];
    route(() => replies.shift()!(), () => ndjsonResponse().response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());

    await speak();
    await waitFor(() => expect(result.current.liveUnavailable).toBe(true));
    expect(result.current.state).toBe('recording');
    expect(result.current.error).toBeNull();

    await speak();
    await waitFor(() => expect(result.current.text).toBe('igen'));
    expect(result.current.liveUnavailable).toBe(false);
  });

  it('records without live text when the VAD cannot start, and still delivers the take on stop', async () => {
    vi.mocked(MicVAD.new).mockRejectedValueOnce(new Error('no wasm'));
    const stream = ndjsonResponse();
    route(said('aldrig'), () => stream.response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));

    await act(() => result.current.start());
    await waitFor(() => expect(result.current.liveUnavailable).toBe(true));
    expect(result.current.state).toBe('recording');

    let finished!: Promise<string>;
    act(() => {
      finished = result.current.stop();
    });
    await waitFor(() => expect(result.current.state).toBe('transcribing'));
    stream.send({ type: 'done', segments: [seg('Hej', 0)], failedSeconds: 0 });
    stream.close();

    await act(async () => {
      expect(await finished).toBe('Hej');
    });
    expect(utteranceCalls()).toHaveLength(0);
  });

  it('drops a live request still in flight when stopped', async () => {
    const stream = ndjsonResponse();
    let inFlight!: AbortSignal;
    // Like fetch, rejects once its signal is aborted.
    route((init) => {
      inFlight = init.signal!;
      return new Promise((_, reject) => inFlight.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }, () => stream.response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    await speak();
    await waitFor(() => expect(utteranceCalls()).toHaveLength(1));

    let finished!: Promise<string>;
    act(() => {
      finished = result.current.stop();
    });
    await waitFor(() => expect(result.current.state).toBe('transcribing'));
    expect(inFlight.aborted).toBe(true);
    stream.send({ type: 'done', segments: [seg('Hej', 0)], failedSeconds: 0 });
    stream.close();

    await act(async () => {
      expect(await finished).toBe('Hej');
    });
    expect(result.current.text).toBe('Hej');
    expect(result.current.liveUnavailable).toBe(false);
  });

  it('shows what is being said while speaking and replaces it with the utterance text when it ends', async () => {
    const replies = [said('Hej med'), said('Hej med dig')];
    route(() => replies.shift()!(), () => ndjsonResponse().response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    const options = await listening();

    await startSpeaking(options);
    await tick();
    expect(result.current.interim).toBe('Hej med');
    expect(result.current.text).toBe('');
    const [url, init] = utteranceCalls()[0];
    expect(url).toBe('/api/meetings/note-1/utterance');
    expect(((init.body as FormData).get('audio') as Blob).type).toBe('audio/wav');

    await act(async () => {
      await options.onSpeechEnd!(new Float32Array(16_000));
    });
    expect(result.current.text).toBe('Hej med dig');
    expect(result.current.interim).toBe('');
  });

  // Regression: the next utterance's start cleared the caption before the previous
  // utterance's text had come back, so its words vanished for a moment.
  it('keeps an ended utterance\'s words on screen until its text arrives, also when the next one starts', async () => {
    let answer: (text: string) => void = () => {};
    const replies = [
      said('Hej med'),
      () => new Promise((resolve) => { answer = (text) => resolve(said(text)()); }),
    ];
    route(() => replies.shift()!(), () => ndjsonResponse().response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    const options = await listening();

    await startSpeaking(options);
    await tick();
    expect(result.current.interim).toBe('Hej med');
    await act(async () => {
      void options.onSpeechEnd!(new Float32Array(16_000));
      options.onSpeechStart!();
    });
    expect(result.current.interim).toBe('Hej med');

    await act(async () => answer('Hej med dig'));
    await waitFor(() => expect(result.current.text).toBe('Hej med dig'));
    expect(result.current.interim).toBe('');
  });

  it('keeps held utterances on screen in spoken order and drops one whose text fails', async () => {
    const held: Array<{ resolve: (text: string) => void; reject: () => void }> = [];
    const hold = () => new Promise((resolve, reject) => {
      held.push({ resolve: (text) => resolve(said(text)()), reject: () => reject(new Error('network')) });
    });
    const replies = [said('En'), hold, said('To'), hold];
    route(() => replies.shift()!(), () => ndjsonResponse().response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    const options = await listening();

    for (const words of ['En', 'En To']) {
      await startSpeaking(options);
      await tick();
      expect(result.current.interim).toBe(words);
      await act(async () => {
        void options.onSpeechEnd!(new Float32Array(16_000));
      });
    }
    expect(result.current.interim).toBe('En To');

    await act(async () => held[0].reject());
    await waitFor(() => expect(result.current.interim).toBe('To'));
    expect(result.current.liveUnavailable).toBe(true);

    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1].resolve('To tre'));
    await waitFor(() => expect(result.current.text).toBe('To tre'));
    expect(result.current.interim).toBe('');
  });

  it('sends one partial at a time, ignores a failed one and clears the caption when stopped', async () => {
    let pending!: AbortSignal;
    const replies = [
      async () => ({ ok: false, status: 502, json: async () => ({ error: 'Transcription failed' }) }),
      said('Hej'),
      (init: RequestInit) => {
        pending = init.signal!;
        return new Promise((_, reject) => pending.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      },
    ];
    route((init) => replies.shift()!(init), () => ndjsonResponse().response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    const options = await listening();
    await startSpeaking(options);

    await tick();
    expect(result.current.liveUnavailable).toBe(false);
    await tick();
    expect(result.current.interim).toBe('Hej');
    await tick();
    await tick();
    expect(utteranceCalls()).toHaveLength(3);

    await act(async () => {
      void result.current.stop();
    });
    expect(pending.aborted).toBe(true);
    expect(result.current.interim).toBe('');
  });

  it('reports a failed transcription and hands back no text', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502, body: null } as unknown as Response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));

    await act(() => result.current.start());
    let text: string | undefined;
    await act(async () => {
      text = await result.current.stop();
    });

    expect(text).toBe('');
    expect(result.current.state).toBe('idle');
    expect(result.current.error).toMatch(/kunne ikke transskriberes/);
  });

  // Regression: a failed final transcription lost the whole take, live text included.
  it('hands back the live text, and says so, when the final transcription fails', async () => {
    route(said('Husk at ringe til Bo'), async () => ({ ok: false, status: 502, body: null }));
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    await speak();
    expect(result.current.text).toBe('Husk at ringe til Bo');

    let text: string | undefined;
    await act(async () => {
      text = await result.current.stop();
    });

    expect(text).toBe('Husk at ringe til Bo');
    expect(result.current.text).toBe('Husk at ringe til Bo');
    expect(result.current.error).toMatch(/kan mangle enkelte ord/);
  });

  it('transcribes what was recorded when the recorder stopped by itself because the microphone went away', async () => {
    const stream = ndjsonResponse();
    fetchMock.mockResolvedValue(stream.response);
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());

    // A MediaRecorder stops itself when its track ends.
    FakeMediaRecorder.last!.stop();

    let finished!: Promise<string>;
    act(() => {
      finished = result.current.stop();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(stopTrack).toHaveBeenCalled();
    expect(await ((fetchMock.mock.calls[0][1].body as FormData).get('audio') as Blob).text()).toBe('lyd');
    stream.send({ type: 'done', segments: [seg('Hej', 0)], failedSeconds: 0 });
    stream.close();

    await act(async () => {
      expect(await finished).toBe('Hej');
    });
    expect(result.current.state).toBe('idle');
    expect(result.current.error).toBeNull();
  });

  it('releases the microphone and reports the lost take when the recorder cannot be stopped', async () => {
    const { result } = renderHook(() => useNoteRecorder('note-1'));
    await act(() => result.current.start());
    FakeMediaRecorder.last!.stop = () => {
      throw new DOMException('broken', 'UnknownError');
    };

    let text: string | undefined;
    await act(async () => {
      text = await result.current.stop();
    });

    expect(text).toBe('');
    expect(stopTrack).toHaveBeenCalled();
    expect(result.current.state).toBe('idle');
    expect(result.current.error).toMatch(/er ikke gemt/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to start without microphone access', async () => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValue(new DOMException('nej', 'NotAllowedError'));
    const { result } = renderHook(() => useNoteRecorder('note-1'));

    await act(() => result.current.start());

    expect(result.current.state).toBe('idle');
    expect(result.current.error).toMatch(/mikrofon/);
  });
});
