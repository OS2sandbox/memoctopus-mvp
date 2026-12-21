import { describe, it, expect } from 'vitest';
import { addMissedSlice, fillGaps, spanOf, type CaptionGap } from './caption-gaps';

const seg = (start: number, end: number, text: string) => ({ speaker: '—', start, end, text });

describe('addMissedSlice', () => {
  it('extends the last gap while no caption came in between', () => {
    let gaps: CaptionGap[] = [];
    gaps = addMissedSlice(gaps, { from: 10, to: 14 }, false);
    gaps = addMissedSlice(gaps, { from: 16, to: 20 }, true);
    expect(gaps).toEqual([{ from: 10, to: 20, slices: [{ from: 10, to: 14 }, { from: 16, to: 20 }] }]);
  });

  it('starts a new gap after a caption came', () => {
    let gaps: CaptionGap[] = [];
    gaps = addMissedSlice(gaps, { from: 10, to: 14 }, false);
    gaps = addMissedSlice(gaps, { from: 30, to: 32 }, false);
    expect(gaps.map(({ from, to }) => [from, to])).toEqual([[10, 14], [30, 32]]);
  });
});

describe('spanOf', () => {
  it('covers the batch from its first interval to its last', () => {
    const intervals = [
      { originalStart: 3, originalEnd: 8, wavOffset: 0, wavDuration: 5 },
      { originalStart: 12, originalEnd: 20, wavOffset: 5, wavDuration: 8 },
    ];
    expect(spanOf(intervals, [])).toEqual({ from: 3, to: 20, segments: [] });
    expect(spanOf([], [])).toBeNull();
  });
});

describe('fillGaps', () => {
  const gap: CaptionGap = { from: 10, to: 30, slices: [{ from: 10, to: 14 }, { from: 25, to: 30 }] };

  it('waits for the whole gap while no batch is transcribed', () => {
    expect(fillGaps([gap], [])).toEqual([{ gap, segments: [], missingFrom: 10 }]);
  });

  it('fills the gap with the batch text inside it, in order, and leaves captions outside it alone', () => {
    const spans = [
      { from: 0, to: 20, segments: [seg(2, 6, 'før hullet'), seg(11, 14, 'første del')] },
      { from: 24, to: 40, segments: [seg(26, 29, 'anden del'), seg(33, 38, 'efter hullet')] },
    ];
    expect(fillGaps([gap], spans)).toEqual([
      { gap, segments: [seg(11, 14, 'første del'), seg(26, 29, 'anden del')], missingFrom: null },
    ]);
  });

  it('reports where the part still waiting for its batch begins', () => {
    const spans = [{ from: 0, to: 20, segments: [seg(11, 14, 'første del')] }];
    expect(fillGaps([gap], spans)[0]).toMatchObject({ segments: [seg(11, 14, 'første del')], missingFrom: 25 });
  });
});
