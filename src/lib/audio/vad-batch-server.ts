import { HviskeProvider, isEnsembleDiarization } from '@/lib/ai/transcription';
import { energyVAD } from '@/lib/audio/vad-client';
import {
  BATCH_DURATION_S,
  newVadBatchState,
  runWithConcurrency,
  sealCurrentBatch,
  splitTextWithIntervals,
  type ReadyBatch,
  type VadInterval,
} from '@/lib/audio/vad-batch';
import { decodeToMono16k } from '@/lib/audio/decode-server';
import { cleanTranscribedText } from '@/lib/audio/hallucinations';
import { speakerRegions } from '@/lib/audio/speaker-regions';
import { speakerLabel } from '@/lib/audio/speaker-labels';
import type { SpeakerTurn } from '@/lib/ai/diarization';
import type { TranscriptSegment } from '@/types';

const SAMPLE_RATE = 16_000;
// Per-request timeout for batch transcription. Longer than the live-caption 20 s
// because at full fan-out individual requests queue on the hviske server.
const BATCH_TIMEOUT_MS = 60_000;

let _provider: HviskeProvider | null = null;
function getProvider() {
  if (!_provider) _provider = new HviskeProvider();
  return _provider;
}

export { isEnsembleDiarization };

// Ensemble path: one call to the transcription server returns diarized, timestamped
// segments — no VAD batching, no separate diarization pass. Used when
// HVISKE_DIARIZE=true (platform.syv.ai). See HviskeProvider.transcribeEnsemble.
export async function transcribeEnsemble(buffer: Buffer, mimeType: string): Promise<TranscriptSegment[]> {
  return getProvider().transcribeEnsemble(buffer, mimeType);
}

/** Requests kept in flight to hviske when HVISKE_BATCH_CONCURRENCY is not set. */
export const DEFAULT_HVISKE_BATCH_CONCURRENCY = 8;

/**
 * How many batch requests to keep in flight to hviske at once, for `taskCount`
 * tasks. Node's undici has no per-origin connection cap (unlike the browser's ~6
 * on HTTP/1.1), so without a bound an hour-long meeting sends well over a hundred
 * requests to the GPU box at the same moment. HVISKE_BATCH_CONCURRENCY overrides
 * the default. Shared by every server-side fan-out (VAD batches, Teams cue slices).
 */
export function hviskeBatchConcurrency(taskCount: number): number {
  const env = Number(process.env.HVISKE_BATCH_CONCURRENCY);
  const limit = Number.isFinite(env) && env > 0 ? env : DEFAULT_HVISKE_BATCH_CONCURRENCY;
  return Math.max(1, Math.min(limit, taskCount));
}

export interface BatchEvent {
  segments: TranscriptSegment[];
  batchSeconds: number;
  completedBatches: number;
  totalBatches: number;
  failed: boolean;
}

export interface VadBatchResult {
  segments: TranscriptSegment[];
  totalBatches: number;
  totalSpeechSeconds: number;
  /** Seconds of speech that failed transcription even after the retry pass. */
  failedSeconds: number;
}

// VAD over samples[from, to) packed into <=27 s batches. Interval times are recording
// seconds (offset by `from`), so batches cut from a region line up with the whole file.
function packVadBatches(samples: Float32Array, from = 0, to = samples.length): ReadyBatch[] {
  const state = newVadBatchState();
  const offset = from / SAMPLE_RATE;

  for (const seg of energyVAD(samples.subarray(from, to), SAMPLE_RATE)) {
    const interval: VadInterval = {
      originalStart: offset + seg.start,
      originalEnd: offset + seg.end,
      wavOffset: state.pendingWavDuration,
      wavDuration: seg.audio.length / SAMPLE_RATE,
    };
    state.pendingAudio.push(seg.audio);
    state.pendingIntervals.push(interval);
    state.pendingWavDuration += interval.wavDuration;
    if (state.pendingWavDuration >= BATCH_DURATION_S) sealCurrentBatch(state);
  }
  sealCurrentBatch(state);
  return state.readyBatches;
}

// Decode + VAD only — exposed so callers can report batch counts before fan-out.
export async function prepareVadBatches(buffer: Buffer): Promise<ReadyBatch[]> {
  return packVadBatches(await decodeToMono16k(buffer));
}

async function transcribeOneBatch(batch: ReadyBatch): Promise<TranscriptSegment[]> {
  const wavBuf = Buffer.from(await batch.wav.arrayBuffer());
  const { text } = await getProvider().transcribeRaw(wavBuf, 'audio/wav', { timeoutMs: BATCH_TIMEOUT_MS });
  // Keeps the real words a degenerating window produced before it span out; the
  // old guard dropped the whole batch and lost them with the loop.
  const cleaned = cleanTranscribedText(text ?? '');
  if (!cleaned) return [];
  const segments = splitTextWithIntervals(cleaned, batch.intervals, batch.totalWavDuration);
  // A batch cut from one speaker region (transcribeBySpeaker) carries its speaker.
  return batch.speaker ? segments.map((s) => ({ ...s, speaker: batch.speaker! })) : segments;
}

// Server-side equivalent of the VAD batch pipeline in upload-confirm.client.tsx.
// Decodes audio with ffmpeg, strips silence, splits into 27 s chunks, and dispatches
// ALL batches to hviske simultaneously. Batches that error are retried once in a
// second pass after the first wave drains, so a transient failure neither blocks a
// lane for the whole run nor silently drops 27 s of audio.
export async function transcribeVadBatches(
  batches: ReadyBatch[],
  onBatch?: (event: BatchEvent) => void,
): Promise<VadBatchResult> {
  const totalSpeechSeconds = batches.reduce((s, b) => s + b.totalWavDuration, 0);
  if (batches.length === 0) {
    return { segments: [], totalBatches: 0, totalSpeechSeconds: 0, failedSeconds: 0 };
  }

  let completed = 0;
  const failedIndices: number[] = [];
  const perBatch: TranscriptSegment[][] = Array.from({ length: batches.length }, () => []);

  const tasks = batches.map((batch, i) => async () => {
    try {
      perBatch[i] = await transcribeOneBatch(batch);
    } catch (err) {
      console.error(`[vad-batch-server] batch ${i} failed (will retry):`, err);
      failedIndices.push(i);
      return;
    }
    onBatch?.({
      segments: perBatch[i],
      batchSeconds: batch.totalWavDuration,
      completedBatches: ++completed,
      totalBatches: batches.length,
      failed: false,
    });
  });

  await runWithConcurrency(tasks, hviskeBatchConcurrency(tasks.length));

  // Second pass: one application-level retry of everything that failed.
  let failedSeconds = 0;
  await Promise.all(failedIndices.map(async (i) => {
    let failed = false;
    try {
      perBatch[i] = await transcribeOneBatch(batches[i]);
    } catch (err) {
      console.error(`[vad-batch-server] batch ${i} failed permanently:`, err);
      perBatch[i] = [];
      failedSeconds += batches[i].totalWavDuration;
      failed = true;
    }
    onBatch?.({
      segments: perBatch[i],
      batchSeconds: batches[i].totalWavDuration,
      completedBatches: ++completed,
      totalBatches: batches.length,
      failed,
    });
  }));

  const segments = perBatch.flat().sort((a, b) => a.start - b.start);
  return { segments, totalBatches: batches.length, totalSpeechSeconds, failedSeconds };
}

// Convenience wrapper retained for callers that just want the segments.
export async function transcribeWithVadBatches(buffer: Buffer): Promise<TranscriptSegment[]> {
  const batches = await prepareVadBatches(buffer);
  const { segments } = await transcribeVadBatches(batches);
  return segments;
}

/**
 * Transcribe a recording one speaker region at a time, so every segment's speaker is
 * known rather than guessed (see speaker-regions.ts, OS2sandbox/memoctopus-mvp#130).
 * The audio is cut at the diarizer's speaker changes, each region is VAD-batched as
 * usual, and every batch is labelled with its region's speaker. Raw diarizer labels
 * become 'Taler 1', 'Taler 2', … in order of first appearance, as in assignSpeakers.
 *
 * Returns null when it cannot give a trustworthy answer — no turns, a batch failed even
 * after its retry (a region would be missing), or no text at all — so the caller keeps
 * the transcript it already has and merges the turns onto it the old way. Never [].
 *
 * Cost: the recording is transcribed a second time (the first pass is discarded when
 * this one is used), so hviske load per meeting roughly doubles — measured at ~12 s of
 * hviske time per 30 min of speech. It also decodes the whole recording in memory
 * (~230 MB of Float32 per hour of audio).
 */
export async function transcribeBySpeaker(
  buffer: Buffer,
  turns: SpeakerTurn[],
): Promise<TranscriptSegment[] | null> {
  if (turns.length === 0) return null;
  const samples = await decodeToMono16k(buffer);
  const regions = speakerRegions(turns, samples.length / SAMPLE_RATE);

  const labels = new Map<string, string>();
  const batches: ReadyBatch[] = [];
  for (const region of regions) {
    const from = Math.max(0, Math.floor(region.start * SAMPLE_RATE));
    const to = Math.min(samples.length, Math.ceil(region.end * SAMPLE_RATE));
    if (to <= from) continue;
    if (!labels.has(region.speaker)) labels.set(region.speaker, speakerLabel(labels.size + 1));
    for (const batch of packVadBatches(samples, from, to)) {
      batches.push({ ...batch, speaker: labels.get(region.speaker) });
    }
  }

  const { segments, failedSeconds } = await transcribeVadBatches(batches);
  if (failedSeconds > 0) {
    console.error(`[vad-batch-server] transcribeBySpeaker: ${failedSeconds.toFixed(0)} s failed; keeping the merged transcript`);
    return null;
  }
  // Nothing came out (every turn was flicker, or the hallucination filter emptied it
  // all). An empty transcript is never better than the first pass, so say so.
  return segments.length > 0 ? segments : null;
}
