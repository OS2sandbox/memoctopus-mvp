import { describe, it, expect } from 'vitest';
import { transcriptToText } from './transcript-text';
import type { TranscriptSegment } from '@/types';

const seg = (speaker: string, text: string, start = 0): TranscriptSegment => ({ speaker, start, end: start + 1, text });

describe('transcriptToText', () => {
  it.each<[string, TranscriptSegment[], string]>([
    ['no segments', [], ''],
    ['one segment', [seg('Anna', 'Hej.')], 'Anna: Hej.'],
    [
      'merges consecutive segments by one speaker',
      [seg('Anna', 'Hej.'), seg('Anna', 'Velkommen.')],
      'Anna: Hej. Velkommen.',
    ],
    [
      'puts a blank line between speakers',
      [seg('Anna', 'Hej.'), seg('Bo', 'Tak.'), seg('Anna', 'Godt.')],
      'Anna: Hej.\n\nBo: Tak.\n\nAnna: Godt.',
    ],
    [
      'skips segments with no text',
      [seg('Anna', ' Hej. '), seg('Bo', '  '), seg('Anna', 'Igen.')],
      'Anna: Hej. Igen.',
    ],
  ])('%s', (_name, segments, expected) => {
    expect(transcriptToText(segments)).toBe(expected);
  });
});

describe('transcriptToText with several files', () => {
  const twoParts = [{ name: 'a.mp3', start: 0 }, { name: 'b.mp3', start: 10 }];

  it.each<[string, TranscriptSegment[], { name: string; start: number }[], string]>([
    [
      'breaks a speaker turn where the second file begins',
      [seg('Anna', 'Hej.', 0), seg('Anna', 'Igen.', 10)],
      twoParts,
      'Anna: Hej.\n\n– Del 2 · b.mp3 –\n\nAnna: Igen.',
    ],
    [
      'puts the break before the first segment at or after the file start',
      [seg('Anna', 'Hej.', 0), seg('Bo', 'Tak.', 9.5), seg('Anna', 'Godt.', 12)],
      twoParts,
      'Anna: Hej.\n\nBo: Tak.\n\n– Del 2 · b.mp3 –\n\nAnna: Godt.',
    ],
    [
      'lists a file without speech next to the following one',
      [seg('Anna', 'Hej.', 0), seg('Anna', 'Igen.', 25)],
      [...twoParts, { name: 'c.mp3', start: 20 }],
      'Anna: Hej.\n\n– Del 2 · b.mp3 –\n\n– Del 3 · c.mp3 –\n\nAnna: Igen.',
    ],
    [
      'leaves out a file that starts after the last segment',
      [seg('Anna', 'Hej.', 0)],
      twoParts,
      'Anna: Hej.',
    ],
  ])('%s', (_name, segments, parts, expected) => {
    expect(transcriptToText(segments, parts)).toBe(expected);
  });
});
