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

  // Reported in review: a turn wholly inside the previous one used to produce regions
  // that handed the surrounding speaker's audio to it, or overlapped (audio twice).
  it('absorbs a turn lying wholly inside the previous one', () => {
    const regions = speakerRegions([turn('A', 0, 10), turn('B', 4, 6), turn('A', 12, 20)], 20);
    expect(regions).toEqual([{ speaker: 'A', start: 0, end: 20 }]);
  });

  it('never overlaps regions when several turns sit inside one long turn', () => {
    const regions = speakerRegions([turn('A', 0, 20), turn('B', 2, 4), turn('C', 5, 7)], 30);
    expect(regions).toEqual([{ speaker: 'A', start: 0, end: 30 }]);
  });

  it('always tiles the recording in order, without overlaps or gaps, for random turns', () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 200; run++) {
      const turns = Array.from({ length: 2 + Math.floor(rand() * 15) }, () => {
        const start = rand() * 100;
        return turn(['A', 'B', 'C'][Math.floor(rand() * 3)], start, start + rand() * 20);
      });
      const regions = speakerRegions(turns, 130);
      if (regions.length === 0) continue;
      expect(regions[0].start).toBe(0);
      expect(regions[regions.length - 1].end).toBe(130);
      for (const r of regions) expect(r.end).toBeGreaterThan(r.start);
      for (let i = 1; i < regions.length; i++) expect(regions[i].start).toBe(regions[i - 1].end);
    }
  });

  it('accepts turns out of order', () => {
    const regions = speakerRegions([turn('B', 12, 20), turn('A', 1, 10)], 30);
    expect(regions.map((r) => r.speaker)).toEqual(['A', 'B']);
  });
});
