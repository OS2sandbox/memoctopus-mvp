import { describe, expect, it } from 'vitest';
import { formatTimestamp, transcriptFileName, transcriptToText } from './transcript-export';

const segments = [
  { speaker: 'Taler 1', start: 0.4, end: 3.2, text: 'Velkommen til mødet.' },
  { speaker: 'Anne', start: 65, end: 70, text: '  Tak, skal vi   starte? ' },
  { speaker: 'Taler 1', start: 3661, end: 3665, text: '' },
  { speaker: 'Taler 1', start: 3700, end: 3705, text: 'Ja.' },
];

describe('formatTimestamp', () => {
  it('renders mm:ss below an hour and h:mm:ss above', () => {
    expect(formatTimestamp(0)).toBe('00:00');
    expect(formatTimestamp(65.9)).toBe('01:05');
    expect(formatTimestamp(3661)).toBe('1:01:01');
  });

  it('tolerates bad input', () => {
    expect(formatTimestamp(-5)).toBe('00:00');
    expect(formatTimestamp(NaN)).toBe('00:00');
  });
});

describe('transcriptToText', () => {
  it('writes one line per utterance with timestamp and speaker, skipping empty segments', () => {
    expect(transcriptToText(segments)).toBe(
      ['[00:00] Taler 1: Velkommen til mødet.', '[01:05] Anne: Tak, skal vi starte?', '[1:01:40] Taler 1: Ja.'].join('\n'),
    );
  });

  it('can leave out timestamps', () => {
    expect(transcriptToText(segments, { timestamps: false })).toBe(
      ['Taler 1: Velkommen til mødet.', 'Anne: Tak, skal vi starte?', 'Taler 1: Ja.'].join('\n'),
    );
  });

  it('prefixes a title when given one', () => {
    expect(transcriptToText(segments.slice(0, 1), { title: ' Bestyrelsesmøde ' })).toBe(
      'Bestyrelsesmøde\n\n[00:00] Taler 1: Velkommen til mødet.',
    );
  });

  it('handles a segment without a speaker and an empty transcript', () => {
    expect(transcriptToText([{ speaker: '', start: 1, end: 2, text: 'Hej' }])).toBe('[00:01] Hej');
    expect(transcriptToText([])).toBe('');
  });
});

describe('transcriptFileName', () => {
  it('uses the meeting title and strips characters a file system rejects', () => {
    expect(transcriptFileName('Møde: budget/2026?')).toBe('Møde budget 2026 - transskription.txt');
  });

  it('falls back when there is no title', () => {
    expect(transcriptFileName('')).toBe('transskription - transskription.txt');
    expect(transcriptFileName(null)).toBe('transskription - transskription.txt');
  });
});
