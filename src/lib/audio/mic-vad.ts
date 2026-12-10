import type { RealTimeVADOptions } from '@ricky0123/vad-web';

// The most audio one hviske utterance request carries: 15 s at 16 kHz. hviske times
// out on more. The meeting recorder also commits a caption early at this length.
export const MAX_UTTERANCE_SAMPLES = 16_000 * 15;

// How the browser VAD is loaded and tuned, shared by the meeting recorder
// (RecordingScreen) and the note recorder so both hear speech the same way.
export const MIC_VAD_OPTIONS = {
  baseAssetPath: '/',
  onnxWASMBasePath: '/',
  // Force single-threaded ORT — no SharedArrayBuffer (COOP/COEP) required.
  ortConfig: (ort) => { ort.env.wasm.numThreads = 1; },
  model: 'v5',
  // 1200ms silence before declaring speech end — patient enough to ride out
  // natural mid-sentence pauses so the VAD doesn't chop utterances into short,
  // imprecise fragments.
  redemptionMs: 1200,
  // 300ms pre-roll captures soft onsets.
  preSpeechPadMs: 300,
  // Higher start threshold makes the VAD less twitchy — it won't fire on faint
  // background noise, only on clear speech.
  positiveSpeechThreshold: 0.6,
  // Slightly higher threshold gives natural pauses more room before ending speech.
  negativeSpeechThreshold: 0.35,
} satisfies Partial<RealTimeVADOptions>;
