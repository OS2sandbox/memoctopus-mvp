import { describe, it, expect } from 'vitest';
import { diffLines, hasChanges } from './diff';

const compact = (r: ReturnType<typeof diffLines>) => r.lines.map((l) => (l.type === 'equal' ? ' ' : l.type === 'insert' ? '+' : '-') + l.text);

describe('diffLines', () => {
  it.each([
    ['identical text', 'a\nb\nc', 'a\nb\nc', [' a', ' b', ' c']],
    ['an insertion', 'a\nc', 'a\nb\nc', [' a', '+b', ' c']],
    ['a deletion', 'a\nb\nc', 'a\nc', [' a', '-b', ' c']],
    ['a replacement (delete, then insert)', 'a\nb\nc', 'a\nX\nc', [' a', '-b', '+X', ' c']],
    ['empty before', '', 'a\nb', ['+a', '+b']],
    ['empty after', 'a\nb', '', ['-a', '-b']],
    ['both empty', '', '', []],
    ['interleaved changes (longest common subsequence)', '1\n2\n3\n4\n5', '2\n3\nX\n5\n6', ['-1', ' 2', ' 3', '-4', '+X', ' 5', '+6']],
    ['a blank line versus no line', 'a\n\nb', 'a\nb', [' a', '-', ' b']],
    ['CRLF and CR line endings', 'a\r\nb\rc', 'a\nb\nc', [' a', ' b', ' c']],
  ])('%s', (_l, before, after, expected) => {
    const r = diffLines(before, after);
    expect(compact(r)).toEqual(expected);
    expect(hasChanges(r)).toBe(expected.some((l) => l[0] !== ' '));
    expect(r.approximate).toBe(false);
  });

  it('reconstructs both sides exactly', () => {
    const [before, after] = ['x\ny\nz\nx\ny', 'y\nx\nz\nz\ny'];
    const r = diffLines(before, after);
    expect(r.lines.filter((l) => l.type !== 'insert').map((l) => l.text).join('\n')).toBe(before);
    expect(r.lines.filter((l) => l.type !== 'delete').map((l) => l.text).join('\n')).toBe(after);
  });

  it('replaces the middle wholesale above the cell limit, but stays exact when head and tail are shared', () => {
    const block = (p: string) => ['head', ...Array.from({ length: 1500 }, (_, i) => `${p}${i}`), 'tail'].join('\n');
    const r = diffLines(block('a'), block('b'));
    expect(r.approximate).toBe(true);
    expect([r.lines[0].text, r.lines.at(-1)!.text]).toEqual(['head', 'tail']);
    expect(r.lines.filter((l) => l.type === 'delete')).toHaveLength(1500);
    expect(diffLines('a\nb\nc', 'x\ny\nz', 4).approximate).toBe(true);

    const lines = Array.from({ length: 20000 }, (_, i) => `line ${i}`);
    const changed = [...lines];
    changed[10000] = 'edited';
    const big = diffLines(lines.join('\n'), changed.join('\n'));
    expect(big.approximate).toBe(false);
    expect(big.lines.filter((l) => l.type !== 'equal')).toHaveLength(2);
  });
});
