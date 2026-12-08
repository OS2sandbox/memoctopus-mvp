import type { TranscriptSegment } from '@/types';
import type { StoredMeeting } from '@/lib/storage/db';

export interface PartBreak {
  /** The file's place in the upload order, counted from 1. */
  number: number;
  name: string;
}

/**
 * Where each uploaded file after the first begins in a meeting joined from several
 * files: the index of the first segment that starts at or after the file's start,
 * mapped to the files that begin there. Several files map to one segment when the
 * earlier ones had no speech; a file that starts after the last segment has no break.
 */
export function partBreaks(
  segments: TranscriptSegment[],
  parts: StoredMeeting['audioParts'],
): Map<number, PartBreak[]> {
  const breaks = new Map<number, PartBreak[]>();
  parts?.forEach((part, i) => {
    if (i === 0) return;
    const at = segments.findIndex((seg) => seg.start >= part.start);
    if (at < 0) return;
    breaks.set(at, [...(breaks.get(at) ?? []), { number: i + 1, name: part.name }]);
  });
  return breaks;
}

/**
 * The transcript as plain text for pasting elsewhere: one paragraph per speaker
 * turn (`Navn: tekst`, consecutive segments by one speaker joined), separated by
 * a blank line. Callers pass the segments as displayed, so masked PII stays masked.
 * A meeting joined from several files gets a `– Del 2 · filnavn –` paragraph where
 * each later file begins, as on screen.
 */
export function transcriptToText(
  segments: TranscriptSegment[],
  parts?: StoredMeeting['audioParts'],
): string {
  const breaks = partBreaks(segments, parts);
  const blocks: ({ speaker: string; texts: string[] } | { divider: string })[] = [];
  segments.forEach((seg, i) => {
    for (const b of breaks.get(i) ?? []) blocks.push({ divider: `– Del ${b.number} · ${b.name} –` });
    const text = seg.text.trim();
    if (!text) return;
    const last = blocks[blocks.length - 1];
    if (last && 'speaker' in last && last.speaker === seg.speaker) last.texts.push(text);
    else blocks.push({ speaker: seg.speaker, texts: [text] });
  });
  return blocks.map((b) => ('divider' in b ? b.divider : `${b.speaker}: ${b.texts.join(' ')}`)).join('\n\n');
}
