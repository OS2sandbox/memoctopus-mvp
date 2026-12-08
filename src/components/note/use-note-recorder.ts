'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { transcribeBatchesOnServer } from '@/lib/audio/transcribe-batches-client';
import { pickRecordingMimeType } from '@/lib/audio/recording-format';
import { float32ToWavBlob } from '@/lib/audio/vad-batch';
import type { TranscriptSegment } from '@/types';

type NoteRecorderState = 'idle' | 'recording' | 'transcribing';

// The most audio one utterance request carries (15 s at 16 kHz), the same cap as the
// meeting recorder's (MAX_CHUNK_SAMPLES in RecordingScreen): hviske times out on more.
const MAX_UTTERANCE_SAMPLES = 16_000 * 15;

// Batches stream back in the order they finish, not the order they were spoken.
function textOf(segments: TranscriptSegment[]): string {
  return [...segments]
    .sort((a, b) => a.start - b.start)
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join(' ');
}

function startErrorMessage(err: unknown): string {
  if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
    return 'Browseren har ikke adgang til mikrofonen. Giv adgang i adresselinjen, og prøv igen.';
  }
  if (err instanceof DOMException && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')) {
    return 'Browseren kan ikke finde en mikrofon. Tjek, at den er tilsluttet.';
  }
  return 'Optagelsen kunne ikke starte. Prøv igen.';
}

// Live text while recording: the VAD cuts the stream into utterances, each is sent
// to the utterance route, and the text comes back in spoken order (one request at a
// time). It is only a draft; the take's text is the batch pass run on stop. Aborting
// `signal` stops listening and drops whatever is still in flight.
async function listen(
  noteId: string,
  stream: MediaStream,
  signal: AbortSignal,
  on: { text: (text: string) => void; unavailable: () => void },
) {
  let queue = Promise.resolve();

  async function transcribe(audio: Float32Array) {
    for (let from = 0; from < audio.length; from += MAX_UTTERANCE_SAMPLES) {
      const form = new FormData();
      form.append('audio', float32ToWavBlob(audio, from, from + MAX_UTTERANCE_SAMPLES), 'utterance.wav');
      try {
        const res = await fetch(`/api/meetings/${noteId}/utterance`, { method: 'POST', body: form, signal });
        if (!res.ok) throw new Error(`utterance route answered ${res.status}`);
        const { text } = (await res.json()) as { text: string };
        if (!signal.aborted) on.text(text);
      } catch (err) {
        if (signal.aborted) return;
        console.warn('[note] live text failed, the batch pass on stop still runs:', err);
        on.unavailable();
      }
    }
  }

  try {
    const { MicVAD } = await import('@ricky0123/vad-web');
    // Asset paths and tuning as in RecordingScreen's loadVAD, which explains them.
    const vad = await MicVAD.new({
      getStream: () => Promise.resolve(stream),
      pauseStream: async () => {},
      resumeStream: async (s) => s,
      baseAssetPath: '/',
      onnxWASMBasePath: '/',
      ortConfig: (ort) => { ort.env.wasm.numThreads = 1; },
      model: 'v5',
      redemptionMs: 1200,
      preSpeechPadMs: 300,
      positiveSpeechThreshold: 0.6,
      negativeSpeechThreshold: 0.35,
      onSpeechEnd: (audio) => {
        queue = queue.then(() => transcribe(audio));
      },
    });
    // Stopped while the model was loading.
    if (signal.aborted) {
      void vad.destroy();
      return;
    }
    signal.addEventListener('abort', () => void vad.destroy(), { once: true });
    await vad.start();
  } catch (err) {
    if (signal.aborted) return;
    console.warn('[note] VAD could not start, recording without live text:', err);
    on.unavailable();
  }
}

// Records a note in memory, shows live text while recording and transcribes the
// whole take when stopped. The audio exists only in this hook's refs until the
// transcription is back, and is never stored.
// shortcut: a failed transcription loses the take, revisit if users report lost dictations.
export function useNoteRecorder(noteId: string) {
  const [state, setState] = useState<NoteRecorderState>('idle');
  // The take's text: the live draft while recording, the final text once transcribed.
  const [text, setText] = useState('');
  // The live text has stopped arriving; the final text still comes on stop.
  const [liveUnavailable, setLiveUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const liveRef = useRef<AbortController | null>(null);

  const releaseMicrophone = useCallback(() => {
    liveRef.current?.abort();
    liveRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  useEffect(
    () => () => {
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
      recorderRef.current = null;
      chunksRef.current = [];
      releaseMicrophone();
    },
    [releaseMicrophone],
  );

  const start = useCallback(async () => {
    setError(null);
    setText('');
    setLiveUnavailable(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = pickRecordingMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.start(1000);
      recorderRef.current = recorder;
      setState('recording');
      // The recorder runs before the VAD has loaded, so nothing said meanwhile is
      // missing from the final text, only from the draft.
      const live = new AbortController();
      liveRef.current = live;
      void listen(noteId, stream, live.signal, {
        text: (spoken) => {
          setLiveUnavailable(false);
          const added = spoken.trim();
          if (added) setText((draft) => (draft ? `${draft} ${added}` : added));
        },
        unavailable: () => setLiveUnavailable(true),
      });
    } catch (err) {
      releaseMicrophone();
      setError(startErrorMessage(err));
    }
  }, [noteId, releaseMicrophone]);

  // Resolves with the take's text: '' when nothing was said or the transcription
  // failed (then `error` says so).
  const stop = useCallback(async (): Promise<string> => {
    const recorder = recorderRef.current;
    if (!recorder) return '';
    recorderRef.current = null;
    let audio: Blob;
    try {
      // A recorder whose microphone went away has already stopped by itself, with its
      // last chunk delivered, and stopping it again throws.
      if (recorder.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          recorder.onstop = () => resolve();
          recorder.stop();
        });
      }
      audio = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
    } catch (err) {
      console.error('[note] recording could not be stopped:', err);
      setError('Optagelsen kunne ikke stoppes og er ikke gemt. Optag igen.');
      setState('idle');
      return '';
    } finally {
      chunksRef.current = [];
      releaseMicrophone();
    }

    // The draft stays on screen until the final text replaces it.
    setState('transcribing');
    try {
      const result = await transcribeBatchesOnServer(noteId, audio);
      const final = textOf(result.segments);
      setText(final);
      return final;
    } catch (err) {
      console.error('[note] transcription failed:', err);
      setError('Optagelsen kunne ikke transskriberes og er ikke gemt. Optag igen.');
      return '';
    } finally {
      setState('idle');
    }
  }, [noteId, releaseMicrophone]);

  return { state, text, liveUnavailable, error, start, stop };
}
