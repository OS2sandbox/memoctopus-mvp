import { describe, it, expect } from 'vitest';
import { flattenOrgTree, indentedLabel, selfAndDescendants } from './org-tree';

const u = (uuid: string, name: string, parentUuid: string | null = null) => ({ uuid, name, parentUuid });
const shape = (units: ReturnType<typeof u>[]) => flattenOrgTree(units).map((r) => [r.unit.uuid, r.depth]);

describe('flattenOrgTree', () => {
  it('orders depth-first with siblings by name; a missing parent makes a root', () => {
    expect(shape([u('c', 'Skole', 'a'), u('b', 'Børn', 'a'), u('a', 'Kommune'), u('d', 'Børnehave', 'b')])).toEqual([
      ['a', 0], ['b', 1], ['d', 2], ['c', 1],
    ]);
    expect(shape([u('x', 'Skjult forælder', 'ghost'), u('y', 'Barn', 'x')])).toEqual([['x', 0], ['y', 1]]);
  });

  it('terminates on a cycle or self-parent and lists every unit once, at a capped depth', () => {
    expect(shape([u('a', 'A', 'b'), u('b', 'B', 'a'), u('r', 'Rod'), u('s', 'S', 's')]).map(([id]) => id).sort()).toEqual([
      'a', 'b', 'r', 's',
    ]);
    const chain = Array.from({ length: 200 }, (_, i) => u(`n${i}`, `N${i}`, i === 0 ? null : `n${i - 1}`));
    const rows = flattenOrgTree(chain);
    expect(rows).toHaveLength(200);
    expect(Math.max(...rows.map((r) => r.depth))).toBe(64);
  });
});

describe('selfAndDescendants / indentedLabel', () => {
  it('returns the unit and all descendants, terminating on a cycle', () => {
    expect([...selfAndDescendants([u('a', 'A'), u('b', 'B', 'a'), u('c', 'C', 'b'), u('d', 'D')], 'a')].sort()).toEqual(['a', 'b', 'c']);
    expect([...selfAndDescendants([u('a', 'A', 'b'), u('b', 'B', 'a')], 'a')].sort()).toEqual(['a', 'b']);
  });

  it('indents children only', () => {
    expect(indentedLabel('Rod', 0)).toBe('Rod');
    expect(indentedLabel('Barn', 2)).toBe('  └ Barn');
  });
});
