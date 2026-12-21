import { describe, it, expect } from 'vitest';
import { changeNoteSchema } from '@/lib/skabeloner/central-schemas';
import { diffPrincipals, principalKey, principalsEqual } from '@/lib/skabeloner/central-types';
import {
  audienceEntries,
  changedContentFields,
  diffTargets,
  noteLength,
  noteProblem,
  truncateAudience,
  viewAgainstCatalogue,
} from './central-template-utils';

describe('noteProblem / noteLength (the UI counter)', () => {
  it('counts like the server: trimmed, visible code points only, and agrees with the schema on any input', () => {
    expect(noteProblem('   kort   ')).toBe('Beskriv ændringen (mindst 10 tegn)');
    expect(noteProblem('1234567890')).toBeNull();
    expect(noteLength('😀😀😀😀😀')).toBe(5);
    expect(noteLength(`a${' '.repeat(9)}b`)).toBe(2);
    expect(noteLength('\u200B'.repeat(10))).toBe(0);
    expect(noteProblem('x'.repeat(2001))).toMatch(/for lang/);
    for (const raw of ['123456789', '😀'.repeat(5), '😀'.repeat(7), 'abcde\u200Bfghij', '  hej  verden og mere  ', 'a\u00A0b\u3164c', 'x\n\ny\tz']) {
      expect(noteProblem(raw) === null, raw).toBe(changeNoteSchema.safeParse(raw).success);
    }
  });
});

describe('diff helpers', () => {
  it('lists changed content fields by name, and classifies added, removed and changed units', () => {
    const a = { name: 'a', description: '', prompt: 'p', includeDeltagere: false, includeBeslutningspunkter: false, includeDagsorden: false, includeDato: false, allowUserInstruction: false, allowToggleOverrides: false };
    expect(changedContentFields(a, { ...a, prompt: 'q', includeDato: true })).toEqual(['prompt', 'includeDato']);
    const d = diffTargets(
      [{ orgUnitUuid: 'a', includeDescendants: true }, { orgUnitUuid: 'b', includeDescendants: true }],
      [{ orgUnitUuid: 'b', includeDescendants: false }, { orgUnitUuid: 'c', includeDescendants: true }],
    );
    expect([d.added, d.removed, d.changed].map((l) => l.map((t) => t.orgUnitUuid))).toEqual([['c'], ['a'], ['b']]);
  });
});

describe('role/group targets', () => {
  type Kind = 'role' | 'group';
  const role = (identifier: string, name = identifier, status: 'active' | 'inactive' | 'unknown' = 'active') => ({ kind: 'role' as Kind, identifier, name, status, holders: 1 });
  const group = (identifier: string) => ({ kind: 'group' as Kind, identifier, name: identifier, status: 'active' as const, holders: 1 });

  it('diffs added and removed (a role and a group with one identifier differ), ignoring order, name and status', () => {
    expect(diffPrincipals([role('x')], [group('x')])).toEqual({ added: [group('x')], removed: [role('x')] });
    expect(principalsEqual([role('a'), group('b')], [group('b'), role('a', 'Andet navn', 'inactive')])).toBe(true);
    expect(diffPrincipals([role('a')], [role('a'), role('b')])).toEqual({ added: [role('b')], removed: [] });
  });

  it('re-reads a target against the catalogue: its name wins; withdrawn is inactive; missing is unknown', () => {
    const cat = new Map([
      [principalKey(role('a')), { kind: 'role' as const, identifier: 'a', name: 'Nyt navn', source: 'config' as const, active: true, holders: 1 }],
      [principalKey(role('b')), { kind: 'role' as const, identifier: 'b', name: 'B', source: 'rollekatalog' as const, active: false, holders: 1 }],
    ]);
    expect(viewAgainstCatalogue(role('a', 'Gammelt navn'), cat)).toEqual(role('a', 'Nyt navn'));
    expect(viewAgainstCatalogue(role('b'), cat).status).toBe('inactive');
    expect(viewAgainstCatalogue(role('c', 'Borte'), cat)).toEqual({ ...role('c', 'Borte', 'unknown'), holders: 0 });
    // Without a name the identifier is shown.
    expect(viewAgainstCatalogue({ kind: 'group', identifier: 'zz' }, cat).name).toBe('zz');
  });

  it('names the whole audience: roles and groups first, then units; flags withdrawn ones', () => {
    const entries = audienceEntries(
      { principalTargets: [role('a', 'Sagsbehandler'), role('b', 'Gammel', 'inactive'), group('g')], targets: [{ orgUnitUuid: 'u1', includeDescendants: true }, { orgUnitUuid: 'u2', includeDescendants: false }] },
      (u) => (u === 'u1' ? 'Børn' : 'Ukendt enhed'),
    );
    expect(entries.map((e) => e.label)).toEqual([
      'Rolle: Sagsbehandler',
      'Rolle: Gammel',
      'Gruppe: g',
      'Enhed: Børn (inkl. underenheder)',
      'Enhed: Ukendt enhed',
    ]);
    expect(entries.map((e) => e.flagged)).toEqual([false, true, false, false, false]);
  });

  it('truncates to N with the rest counted, and shows flagged entries first so they are never hidden', () => {
    const entries = audienceEntries(
      { principalTargets: [role('a'), role('b'), role('c'), role('d'), role('e', 'E', 'unknown')], targets: [] },
      () => '',
    );
    const t = truncateAudience(entries, 3);
    expect(t.shown.map((e) => e.label)).toEqual(['Rolle: E', 'Rolle: a', 'Rolle: b']);
    expect(t.more).toHaveLength(2);
    expect(truncateAudience(entries, 10).more).toEqual([]);
    expect(truncateAudience([], 3)).toEqual({ shown: [], more: [] });
  });
});
