import type { TranscriptSegment } from '@/types';

// Plain-text rendering of a transcript, for the clipboard and for a .txt download.
// Used by the "Kopiér transskription" split button on the review page.
//
// With timestamps:   [00:12] Taler 1: Velkommen til mødet.
// Without:           Taler 1: Velkommen til mødet.
//
// Consecutive segments by the same speaker are kept as separate lines (one per
// utterance), so the text mirrors what the review page shows and a reader can
// find a passage again by its time.

export interface TranscriptTextOptions {
  timestamps?: boolean;
  title?: string | null;
}

export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = m.toString().padStart(2, '0');
  const ss = s.toString().padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function transcriptToText(
  segments: TranscriptSegment[],
  options: TranscriptTextOptions = {},
): string {
  const { timestamps = true, title } = options;
  const lines: string[] = [];
  if (title && title.trim()) {
    lines.push(title.trim(), '');
  }
  for (const seg of segments) {
    const text = (seg.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const speaker = (seg.speaker ?? '').trim();
    const prefix = timestamps ? `[${formatTimestamp(seg.start)}] ` : '';
    lines.push(speaker ? `${prefix}${speaker}: ${text}` : `${prefix}${text}`);
  }
  return lines.join('\n');
}

// A safe file name for the download: the meeting title, trimmed to something a
// file system accepts, falling back to "transskription".
export function transcriptFileName(title: string | null | undefined): string {
  const base = (title ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${base || 'transskription'} - transskription.txt`;
}
