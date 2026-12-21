'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { transcribeBatchesOnServer } from '@/lib/audio/transcribe-batches-client';
import { pickRecordingMimeType } from '@/lib/audio/recording-format';
import { float32ToWavBlob } from '@/lib/audio/vad-batch';
import { MIC_VAD_OPTIONS, MAX_UTTERANCE_SAMPLES } from '@/lib/audio/mic-vad';
import { UtteranceReply } from '@/lib/recording/transcribe-batch';
import type { TranscriptSegment } from '@/types';

type NoteRecorderState = 'idle' | 'recording' | 'transcribing';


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

// How often the utterance in progress is sent for an interim caption, as in the
// meeting recorder.
const PARTIAL_INTERVAL_MS = 1500;
// The pre-roll the VAD adds to an utterance, so an interim covers the same start as
// the committed text that replaces it.
const PRE_ROLL_SAMPLES = (16_000 * MIC_VAD_OPTIONS.preSpeechPadMs) / 1000;

// Live text while recording: the VAD cuts the stream into utterances, each is sent
// to the utterance route, and the text comes back in spoken order (one request at a
// time). While an utterance is in progress, what has been said of it so far is sent
// every PARTIAL_INTERVAL_MS for an interim caption, which the utterance's text
// replaces. It is only a draft; the take's text is the batch pass run on stop.
// Aborting `signal` stops listening and drops whatever is still in flight.
async function listen(
  noteId: string,
  stream: MediaStream,
  signal: AbortSignal,
  on: { text: (text: string) => void; interim: (text: string) => void; unavailable: () => void },
) {
  let queue = Promise.resolve();
  // The utterance in progress, pre-roll included; outside speech only the pre-roll.
  let heard: Float32Array[] = [];
  let heardSamples = 0;
  let speaking = false;
  // The caption: the last interim of each ended utterance still waiting for its text,
  // in spoken order, then the utterance in progress. An ended utterance's words stay
  // until its own text replaces them, also when the next one has started.
  const ended: string[] = [];
  let live = '';
  const showCaption = () => on.interim([...ended, live].filter(Boolean).join(' '));
  let ticker: ReturnType<typeof setInterval> | undefined;
  let partial: AbortController | null = null;

  async function post(wav: Blob, requestSignal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append('audio', wav, 'utterance.wav');
    const res = await fetch(`/api/meetings/${noteId}/utterance`, { method: 'POST', body: form, signal: requestSignal });
    if (!res.ok) throw new Error(`utterance route answered ${res.status}`);
    return UtteranceReply.parse(await res.json()).text;
  }

  async function transcribe(audio: Float32Array) {
    for (let from = 0; from < audio.length; from += MAX_UTTERANCE_SAMPLES) {
      try {
        const text = await post(float32ToWavBlob(audio, from, from + MAX_UTTERANCE_SAMPLES), signal);
        if (signal.aborted) return;
        on.text(text);
      } catch (err) {
        if (signal.aborted) return;
        console.warn('[note] live text failed, the batch pass on stop still runs:', err);
        on.unavailable();
      }
      // Its first text (or failure) ends this utterance's wait on the caption.
      if (from === 0) {
        ended.shift();
        showCaption();
      }
    }
  }

  // At most one partial in flight: a slow server skips ticks rather than queueing them
  // in front of the committed text.
  function sendPartial() {
    if (partial) return;
    const request = new AbortController();
    partial = request;
    const audio = new Float32Array(heardSamples);
    let at = 0;
    for (const frame of heard) {
      audio.set(frame, at);
      at += frame.length;
    }
    post(float32ToWavBlob(audio), request.signal)
      .then((text) => {
        if (request.signal.aborted) return;
        live = text.trim();
        showCaption();
      })
      // A failed partial is only a missed caption: the utterance's committed text
      // reports an outage, and the next tick tries again.
      .catch(() => {})
      .finally(() => {
        if (partial === request) partial = null;
      });
  }

  function endSpeech() {
    speaking = false;
    clearInterval(ticker);
    partial?.abort();
    partial = null;
  }

  try {
    const { MicVAD } = await import('@ricky0123/vad-web');
    const vad = await MicVAD.new({
      getStream: () => Promise.resolve(stream),
      pauseStream: async () => {},
      resumeStream: async (s) => s,
      ...MIC_VAD_OPTIONS,
      onFrameProcessed: (_probabilities, frame) => {
        heard.push(frame);
        heardSamples += frame.length;
        // During speech, the last 15 s: the most one request carries.
        const keep = speaking ? MAX_UTTERANCE_SAMPLES : PRE_ROLL_SAMPLES;
        while (heardSamples - heard[0].length >= keep) heardSamples -= heard.shift()!.length;
      },
      onSpeechStart: () => {
        speaking = true;
        live = '';
        showCaption();
        ticker = setInterval(sendPartial, PARTIAL_INTERVAL_MS);
      },
      onVADMisfire: () => {
        endSpeech();
        live = '';
        showCaption();
      },
      onSpeechEnd: (audio) => {
        endSpeech();
        ended.push(live);
        live = '';
        queue = queue.then(() => transcribe(audio));
      },
    });
    // Stopped while the model was loading.
    if (signal.aborted) {
      void vad.destroy();
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        endSpeech();
        void vad.destroy();
      },
      { once: true },
    );
    await vad.start();
  } catch (err) {
    if (signal.aborted) return;
    console.warn('[note] VAD could not start, recording without live text:', err);
    on.unavailable();
  }
}

// Records a note in memory, shows live text while recording and transcribes the
// whole take when stopped. The audio exists only in this hook's refs until the
// transcription is back, and is never stored. If that final transcription fails, the
// take is the live text instead, so what was transcribed while speaking is kept.
export function useNoteRecorder(noteId: string) {
  const [state, setState] = useState<NoteRecorderState>('idle');
  // The take's text: the live draft while recording, the final text once transcribed.
  const [text, setText] = useState('');
  // The live text has stopped arriving; the final text still comes on stop.
  const [liveUnavailable, setLiveUnavailable] = useState(false);
  // What has been said of the utterance in progress, until its text joins the draft.
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const liveRef = useRef<AbortController | null>(null);
  // The live text so far, for `stop` to fall back on.
  const draftRef = useRef('');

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
    draftRef.current = '';
    setInterim('');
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
          if (!added) return;
          draftRef.current = draftRef.current ? `${draftRef.current} ${added}` : added;
          setText(draftRef.current);
        },
        interim: setInterim,
        unavailable: () => setLiveUnavailable(true),
      });
    } catch (err) {
      releaseMicrophone();
      setError(startErrorMessage(err));
    }
  }, [noteId, releaseMicrophone]);

  // Resolves with the take's text: '' when nothing was said, the live text when the
  // final transcription failed, '' when that failed with no live text either (then
  // `error` says so).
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
      setInterim('');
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
      const draft = draftRef.current;
      setError(draft
        ? 'Den samlede transskription mislykkedes, så noten har fået teksten, der blev vist under optagelsen. Den kan mangle enkelte ord.'
        : 'Optagelsen kunne ikke transskriberes og er ikke gemt. Optag igen.');
      return draft;
    } finally {
      setState('idle');
    }
  }, [noteId, releaseMicrophone]);

  return { state, text, interim, liveUnavailable, error, start, stop };
}
