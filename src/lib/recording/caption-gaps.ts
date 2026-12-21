import type { TranscriptSegment } from '@/types';
import type { VadInterval } from '@/lib/audio/vad-batch';

// Live captions that never came (the request failed, timed out, or was not sent
// because the connection was gone) leave a gap in the live view. The batches the
// queue retries until they have their text cover the same speech, so each gap is
// filled from them once they are transcribed. All times are on the meeting's
// timeline, in seconds.

export type TimeRange = { from: number; to: number };

/** Speech without live captions. `slices` are the utterances themselves; the silence between them needs no text. */
export type CaptionGap = TimeRange & { slices: TimeRange[] };

/** A transcribed batch: the stretch of the recording it covers and its text. */
export type TranscribedSpan = TimeRange & { segments: TranscriptSegment[] };

export type FilledGap = {
  gap: CaptionGap;
  /** Batch text inside the gap, in time order. */
  segments: TranscriptSegment[];
  /** Where the speech no transcribed batch covers yet begins; null once the gap is filled. */
  missingFrom: number | null;
};

// Batch times are estimated from the VAD intervals, caption times from the clock;
// they agree to well within this.
const TOLERANCE_S = 0.5;

/**
 * Adds a slice whose caption never came. It extends the last gap when no caption
 * came in between (`continuesLast`), so an outage is one gap, not one per utterance.
 */
export function addMissedSlice(gaps: CaptionGap[], slice: TimeRange, continuesLast: boolean): CaptionGap[] {
  const last = gaps.at(-1);
  if (!last || !continuesLast) return [...gaps, { from: slice.from, to: slice.to, slices: [slice] }];
  return [
    ...gaps.slice(0, -1),
    { from: Math.min(last.from, slice.from), to: Math.max(last.to, slice.to), slices: [...last.slices, slice] },
  ];
}

export function spanOf(intervals: VadInterval[], segments: TranscriptSegment[]): TranscribedSpan | null {
  if (intervals.length === 0) return null;
  return {
    from: Math.min(...intervals.map((i) => i.originalStart)),
    to: Math.max(...intervals.map((i) => i.originalEnd)),
    segments,
  };
}

const midpoint = (r: TimeRange) => (r.from + r.to) / 2;
const within = (t: number, r: TimeRange) => t >= r.from - TOLERANCE_S && t <= r.to + TOLERANCE_S;

/** Each gap with the batch text that falls inside it, and how much of it is still waiting. */
export function fillGaps(gaps: CaptionGap[], spans: TranscribedSpan[]): FilledGap[] {
  return gaps.map((gap) => {
    const segments = spans
      .flatMap((span) => span.segments)
      .filter((seg) => within(midpoint({ from: seg.start, to: seg.end }), gap))
      .sort((a, b) => a.start - b.start);
    const uncovered = gap.slices
      .filter((slice) => !spans.some((span) => within(midpoint(slice), span)))
      .map((slice) => slice.from);
    return { gap, segments, missingFrom: uncovered.length > 0 ? Math.min(...uncovered) : null };
  });
}
