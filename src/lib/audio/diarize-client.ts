import type { SpeakerTurn } from '@/lib/ai/diarization';
import { assignSpeakers } from './merge-speakers';
import { DEFAULT_SPEAKER_LABEL } from './speaker-labels';
import { getTranscript, saveTranscriptChapters, saveTranscriptSegments, transcriptText } from '@/lib/storage';
import { notifyTranscriptUpdated } from '@/lib/transcript-events';
import type { TranscriptChapter } from '@/lib/ai/chapters';
import type { TranscriptSegment } from '@/types';

// The recording re-transcribed one speaker region at a time, as returned with the
// turns by the diarize route (transcribeBySpeaker, OS2sandbox/memoctopus-mvp#130),
// keyed by meeting until finishDiarization applies it. Kept beside the turns rather
// than in the return value so every caller that just passes the turns on is unchanged.
const retranscribed = new Map<string, TranscriptSegment[]>();

function isSegment(x: unknown): x is TranscriptSegment {
  const s = x as TranscriptSegment;
  return !!s && typeof s.speaker === 'string' && typeof s.text === 'string'
    && typeof s.start === 'number' && typeof s.end === 'number';
}

// Client-side helpers for the speaker-diarization pass. Diarization runs once over
// the WHOLE recording (speaker identity is global) and the returned turns are merged
// onto the transcript segments by time-overlap (see assignSpeakers in merge-speakers).
// Every helper is fail-soft: on any error it returns [] so the caller keeps the
// default single-speaker labels instead of breaking the recording flow.

// POST the recording to the diarize route and return the speaker turns. The blob is
// sent in its ORIGINAL compressed format (webm/opus, mp3, m4a, …) — the diarization
// service decodes it with ffmpeg. Shipping the compressed file instead of a decoded
// 16-bit PCM WAV cuts the payload ~4-10x (a 100-min meeting is ~190 MB as WAV) and
// skips the in-browser full-file decode that used to gate this request.
// Returns the speaker turns, or `null` when the diarization service could not be
// reached / errored. `null` is distinct from `[]` (ran but found no turns): the
// caller marks the transcript 'failed' on null so the review UI can tell the user
// automatic speaker recognition is unavailable rather than silently showing one
// speaker as if diarization had succeeded.
// No time limit of its own: the route enforces DIARIZATION_TIMEOUT_MS against the
// diarization service. The response is an NDJSON stream whose pings keep bytes
// flowing during the minutes-to-an-hour wait, so idle-connection middleboxes
// (VPN/firewall/proxy) don't cut the request before the turns arrive.
export async function fetchDiarizationTurns(meetingId: string, audio: Blob): Promise<SpeakerTurn[] | null> {
  try {
    const fd = new FormData();
    fd.append('audio', audio, 'recording');

    const res = await fetch(`/api/meetings/${meetingId}/diarize`, {
      method: 'POST',
      body: fd,
    });
    if (!res.ok || !res.body) {
      console.error('[diarize] non-OK response:', res.status);
      return null;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (!line) continue;
        const event = JSON.parse(line) as { type: string; turns?: SpeakerTurn[]; segments?: unknown[] };
        if (event.type === 'done') {
          if (Array.isArray(event.segments) && event.segments.length > 0 && event.segments.every(isSegment)) {
            retranscribed.set(meetingId, event.segments);
          } else {
            retranscribed.delete(meetingId);
          }
          return Array.isArray(event.turns) ? event.turns : [];
        }
        if (event.type === 'error') return null;
        // 'ping' and unknown events: keep reading.
      }
    }
    // Stream ended without a terminal event — the connection was cut mid-wait.
    console.error('[diarize] stream ended without result');
    return null;
  } catch (err) {
    console.error('[diarize] request failed:', err);
    return null;
  }
}

// Meetings whose diarization request is currently in flight in this session. Lets
// the review screen tell "someone is already diarizing this" from "the page was
// reloaded mid-pass and nobody is" — so it only re-triggers in the latter case.
const diarizationInFlight = new Set<string>();

export function isDiarizationInFlight(meetingId: string): boolean {
  return diarizationInFlight.has(meetingId);
}

// Start the diarization request and register it as in-flight. Callers save the
// transcript with diarizationStatus:'pending' and later hand the resolved turns to
// finishDiarization. Kept separate from finishDiarization so the request can run in
// parallel with transcription and only be applied once the transcript is saved.
export function startDiarization(meetingId: string, audio: Blob): Promise<SpeakerTurn[] | null> {
  diarizationInFlight.add(meetingId);
  return fetchDiarizationTurns(meetingId, audio);
}

// Resolve the diarization for a saved transcript: merge speaker labels if we got
// any (and the user hasn't already relabelled — never clobber manual edits), then
// ALWAYS clear the 'pending' status to 'done' so the review UI leaves the
// uncertainty state even when diarization found nothing or failed. Notifies the
// review screen and clears the in-flight marker. Re-reads current segments rather
// than trusting a stale copy.
export async function finishDiarization(meetingId: string, turns: SpeakerTurn[] | null): Promise<void> {
  // `null` means the diarization service couldn't be reached — mark 'failed' so the
  // review UI surfaces it; `[]` means it ran but found no turns (treated as 'done').
  const failed = turns === null;
  try {
    const current = await getTranscript(meetingId);
    // No transcript saved yet — nothing to label or clear. The `finally` below
    // still drops the in-flight marker so a later retrigger isn't blocked.
    if (!current) return;
    // A transcript exists but has no segments (silent recording / failed STT).
    // There is nothing to label, but we MUST still flip 'pending' → terminal or the
    // review screen's diarization spinner hangs forever (and the safety-net
    // retrigger would loop on the same empty transcript).
    if (!current.segments?.length) {
      if (current.diarizationStatus === 'pending') {
        await saveTranscriptSegments(meetingId, current.segments ?? [], failed ? 'failed' : 'done');
        notifyTranscriptUpdated(meetingId);
      }
      return;
    }
    if (turns === null) {
      // Service unreachable: keep the existing (default) labels but record the
      // failure so the assignment UI can explain that recognition is unavailable.
      await saveTranscriptSegments(meetingId, current.segments, 'failed');
      notifyTranscriptUpdated(meetingId);
      return;
    }
    const unlabelled = turns.length > 0 && current.segments.every((s) => s.speaker === DEFAULT_SPEAKER_LABEL);
    const fresh = retranscribed.get(meetingId);
    // Replace the whole transcript with the per-speaker one only if the user has not
    // touched it: same text as the first pass saved (no edits, no redaction) and no
    // manual speaker labels. Otherwise their work wins and the turns are merged onto
    // it by time as before.
    if (unlabelled && fresh && untouchedSinceTranscription(current)) {
      await saveTranscriptSegments(meetingId, fresh, 'done');
      // Chapters point at segments by index; the new segments are different ones.
      if (current.chapters?.length) {
        await saveTranscriptChapters(meetingId, remapChapters(current.chapters, fresh));
      }
      notifyTranscriptUpdated(meetingId);
      return;
    }

    const segments = unlabelled ? assignSpeakers(current.segments, turns) : current.segments;

    await saveTranscriptSegments(meetingId, segments, 'done');
    notifyTranscriptUpdated(meetingId);
  } catch (err) {
    console.error('[diarize] finish failed:', err);
    // Best-effort: clear the 'pending' diarization status so the review UI's
    // "Genkender taler…" spinner doesn't hang forever after an unexpected throw.
    // Fetch current segments rather than assuming they're available from before the throw.
    try {
      const current = await getTranscript(meetingId);
      if (current && current.diarizationStatus === 'pending') {
        await saveTranscriptSegments(meetingId, current.segments ?? [], 'done');
        notifyTranscriptUpdated(meetingId);
      }
    } catch (innerErr) {
      console.error('[diarize] failed to clear pending status after error — UI may be stuck:', innerErr);
    }
  } finally {
    diarizationInFlight.delete(meetingId);
    retranscribed.delete(meetingId);
  }
}

// True when the stored segments still hold exactly the text the first transcription
// saved (saveTranscript records it while diarization is pending). A transcript saved
// before that field existed has none, and is treated as possibly edited.
function untouchedSinceTranscription(t: { segments: TranscriptSegment[]; transcribedText?: string }): boolean {
  return t.transcribedText !== undefined && t.transcribedText === transcriptText(t.segments);
}

// Re-point chapters at new segments by time: a chapter keeps its start time and takes
// every segment that starts before the next chapter does. Times stay as they were.
export function remapChapters(chapters: TranscriptChapter[], segments: TranscriptSegment[]): TranscriptChapter[] {
  const sorted = [...chapters].sort((a, b) => a.startTime - b.startTime);
  return sorted.map((ch, i) => {
    const from = i === 0 ? -Infinity : ch.startTime;
    const to = i === sorted.length - 1 ? Infinity : sorted[i + 1].startTime;
    const segmentIndices = segments.flatMap((s, j) => (s.start >= from && s.start < to ? [j] : []));
    return { ...ch, segmentIndices };
  });
}

// Start and finish in one place (the safety net below).
async function diarizeAndApply(meetingId: string, audio: Blob): Promise<void> {
  await finishDiarization(meetingId, await startDiarization(meetingId, audio));
}

// Safety net for the review screen: if a transcript is still 'pending' but no
// diarization is running in this session (e.g. the tab was reloaded mid-pass, so
// the original background request died), run it again from the stored audio so the
// labels don't hang in the uncertainty state forever. No-op if one is already running.
export async function ensureDiarization(meetingId: string, audio: Blob): Promise<void> {
  if (diarizationInFlight.has(meetingId)) return;
  await diarizeAndApply(meetingId, audio);
}
