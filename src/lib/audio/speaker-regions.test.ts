import { describe, it, expect } from 'vitest';
import { speakerRegions, MIN_TURN_SECONDS } from './speaker-regions';

const turn = (speaker: string, start: number, end: number) => ({ speaker, start, end });

describe('speakerRegions', () => {
  it('returns no regions when there are no turns', () => {
    expect(speakerRegions([], 60)).toEqual([]);
  });

  it('cuts halfway between one speaker ending and the next starting', () => {
    const regions = speakerRegions([turn('A', 1, 10), turn('B', 12, 20)], 30);
    expect(regions).toEqual([
      { speaker: 'A', start: 0, end: 11 },
      { speaker: 'B', start: 11, end: 30 },
    ]);
  });

  it('tiles the whole recording with no gaps', () => {
    const regions = speakerRegions([turn('A', 2, 5), turn('B', 7, 9), turn('A', 9.5, 14)], 20);
    expect(regions[0].start).toBe(0);
    expect(regions[regions.length - 1].end).toBe(20);
    for (let i = 1; i < regions.length; i++) expect(regions[i].start).toBe(regions[i - 1].end);
  });

  it('merges consecutive turns of the same speaker into one region', () => {
    const regions = speakerRegions([turn('A', 0, 4), turn('A', 5, 9), turn('B', 10, 12)], 12);
    expect(regions.map((r) => r.speaker)).toEqual(['A', 'B']);
    expect(regions[0]).toEqual({ speaker: 'A', start: 0, end: 9.5 });
  });

  it('cuts in the middle of an overlap', () => {
    const regions = speakerRegions([turn('A', 0, 10), turn('B', 8, 15)], 15);
    expect(regions[0].end).toBe(9);
    expect(regions[1].start).toBe(9);
  });

  it('absorbs flicker turns shorter than the minimum into their neighbours', () => {
    const short = MIN_TURN_SECONDS / 2;
    const regions = speakerRegions(
      [turn('A', 0, 10), turn('B', 10, 10 + short), turn('A', 10 + short, 20), turn('B', 21, 30)],
      30,
    );
    expect(regions.map((r) => r.speaker)).toEqual(['A', 'B']);
    expect(regions[0]).toEqual({ speaker: 'A', start: 0, end: 20.5 });
  });

  it('accepts turns out of order', () => {
    const regions = speakerRegions([turn('B', 12, 20), turn('A', 1, 10)], 30);
    expect(regions.map((r) => r.speaker)).toEqual(['A', 'B']);
  });
});
