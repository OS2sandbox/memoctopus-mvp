import type { SpeakerTurn } from '@/lib/ai/diarization';

// Splits a recording into single-speaker regions from the diarizer's turns, so each
// region can be transcribed on its own and every word in it belongs to one speaker.
//
// Why: hviske returns text without timestamps, so merging it onto turns by time
// (merge-speakers.ts) has to guess where each sentence fell inside a 27 s batch from
// its word count. Around a speaker change that guess lands the wrong side of the
// change — the end of one person's sentence is labelled as the next person
// (OS2sandbox/memoctopus-mvp#130). Cutting the audio at the changes first removes the
// guess: a region holds one speaker, so its text does too.

// Turns shorter than this are pyannote "flicker" (a few frames flipping between
// speakers in a pause or a laugh). Cutting there would hand hviske slivers of audio it
// cannot transcribe; they are absorbed by the neighbouring regions instead.
export const MIN_TURN_SECONDS = 0.5;

export interface SpeakerRegion {
  speaker: string; // raw diarizer label, e.g. "SPEAKER_00"
  start: number;
  end: number;
}

// Regions tile [0, duration] with no gaps: a cut falls halfway between one speaker's
// end and the next speaker's start (or in the middle of an overlap), so speech the
// diarizer did not place — and the silence around it — still lands in some region and
// is never dropped. Consecutive turns of the same speaker form one region.
export function speakerRegions(turns: SpeakerTurn[], duration: number): SpeakerRegion[] {
  const kept = turns
    .filter((t) => t.end - t.start >= MIN_TURN_SECONDS)
    .sort((a, b) => a.start - b.start);

  const merged: SpeakerTurn[] = [];
  for (const t of kept) {
    const last = merged[merged.length - 1];
    // A turn lying wholly inside the previous one (a "ja, præcis" over a long turn) is
    // absorbed like flicker. Cut at, it would hand the surrounding speaker's audio to
    // the short turn, or make regions overlap and transcribe the same audio twice.
    // Skipping it keeps every turn ending after the one before, so the cuts below are
    // in order.
    if (last && t.end <= last.end) continue;
    if (last && last.speaker === t.speaker) last.end = t.end;
    else merged.push({ ...t });
  }

  return merged
    .map((t, i) => ({
      speaker: t.speaker,
      start: i === 0 ? 0 : (merged[i - 1].end + t.start) / 2,
      end: i === merged.length - 1 ? duration : (t.end + merged[i + 1].start) / 2,
    }))
    // Defensive: the skip above already rules out empty or inverted regions.
    .filter((r) => r.end > r.start);
}
