import { describe, it, expect } from 'vitest';
import { exceedsConcatLimits, MAX_CONCAT_PART_BYTES, MAX_CONCAT_TOTAL_BYTES } from './concat-limits';

describe('exceedsConcatLimits', () => {
  it.each([
    ['two files at the per-file limit', [MAX_CONCAT_PART_BYTES, MAX_CONCAT_PART_BYTES], false],
    ['one file over the per-file limit', [MAX_CONCAT_PART_BYTES + 1, 1], true],
    ['files that together pass the total', [MAX_CONCAT_PART_BYTES, MAX_CONCAT_PART_BYTES, MAX_CONCAT_TOTAL_BYTES - 2 * MAX_CONCAT_PART_BYTES + 1], true],
    ['small files', [1, 2, 3], false],
  ])('%s', (_label, sizes, expected) => {
    expect(exceedsConcatLimits(sizes)).toBe(expected);
  });
});
