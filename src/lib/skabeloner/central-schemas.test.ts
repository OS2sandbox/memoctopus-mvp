import { describe, expect, it } from 'vitest';
import { CHANGE_NOTE_MESSAGE } from './change-note';
import { centralStateChangeSchema, centralTargetsSchema, changeNoteSchema, createCentralTemplateSchema, updateCentralTemplateSchema } from './central-schemas';

const UNIT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNIT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOTE = 'Første version til hele afdelingen';
const validCreate = { name: 'Dialogmøde', prompt: 'Skriv kort.', changeNote: NOTE };
const message = (r: { success: boolean; error?: { issues: Array<{ message: string }> } }) => (r.success ? 'ok' : r.error!.issues[0].message);

describe('changeNoteSchema', () => {
  it.each([
    ['empty', ''],
    ['nine characters', '  123456789  '],
    ['whitespace only', '\n\t\n\t\n\t\n\t\n\t'],
    ['five emoji (code points, not UTF-16 units)', '😀'.repeat(5)],
    ['short text padded with invisible characters', 'kort' + '​'.repeat(20)],
    ['interior NBSP, em space, newlines or CRLF', 'a' + '  \n\r\n '.repeat(2) + 'b'],
    ...['​', '‍', '⁠', '﻿', '­', 'ㅤ', 'ᅟ', '⠀', 'ﾠ', '\u0007', '͏', '️', '឵', '᠋', '\u{e0100}', '\u{e0041}'].map(
      (ch) => [`only U+${ch.codePointAt(0)!.toString(16)}`, ch.repeat(12)] as [string, string],
    ),
  ])('refuses %s with the Danish minimum message', (_l, v) => {
    expect(message(changeNoteSchema.safeParse(v))).toBe(CHANGE_NOTE_MESSAGE);
  });

  it('accepts real notes and stores them normalised: trimmed, invisible characters removed, line breaks and tabs kept', () => {
    expect(changeNoteSchema.parse('   Ret tekst nu   ')).toBe('Ret tekst nu');
    expect(changeNoteSchema.parse('Rettet​ tone­ i afsnit 2')).toBe('Rettet tone i afsnit 2');
    expect(changeNoteSchema.parse('Linje et\r\nLinje to\tende')).toBe('Linje et\r\nLinje to\tende');
    expect(changeNoteSchema.safeParse('😀'.repeat(10)).success).toBe(true);
    expect(changeNoteSchema.safeParse('a'.repeat(2000)).success).toBe(true);
  });

  it('refuses NUL on the raw value, over 2000 characters, an unbounded raw input and non-strings', () => {
    expect(message(changeNoteSchema.safeParse('Rettet tone i afsnit 2\u0000'))).toMatch(/nul-tegn/);
    for (const bad of ['a'.repeat(2001), '​'.repeat(100_000), undefined, 12345678901]) expect(changeNoteSchema.safeParse(bad).success).toBe(false);
  });
});

it('centralTargetsSchema: deduplicates by unit (first wins, case-insensitive), defaults includeDescendants, and refuses bad input', () => {
  expect(centralTargetsSchema.parse([{ orgUnitUuid: UNIT_A }, { orgUnitUuid: UNIT_B, includeDescendants: false }, { orgUnitUuid: UNIT_A.toUpperCase(), includeDescendants: false }])).toEqual([
    { orgUnitUuid: UNIT_A, includeDescendants: true },
    { orgUnitUuid: UNIT_B, includeDescendants: false },
  ]);
  const many = Array.from({ length: 201 }, (_, i) => ({ orgUnitUuid: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
  expect(centralTargetsSchema.safeParse(many.slice(0, 200)).success).toBe(true);
  for (const bad of [[{ orgUnitUuid: 'not-a-uuid' }], [{ orgUnitUuid: UNIT_A, extra: 1 }], many]) expect(centralTargetsSchema.safeParse(bad).success).toBe(false);
});

describe('createCentralTemplateSchema', () => {
  it('applies the defaults (nothing user-editable, no recipients) and deduplicates role/group targets', () => {
    const out = createCentralTemplateSchema.parse({ ...validCreate, principalTargets: [{ kind: 'role', identifier: ' a ' }, { kind: 'role', identifier: 'a' }, { kind: 'group', identifier: 'a' }] });
    expect(out).toMatchObject({ description: '', includeDeltagere: false, includeDato: false, allowUserInstruction: false, allowToggleOverrides: false, targets: [] });
    expect(out.principalTargets).toEqual([{ kind: 'role', identifier: 'a' }, { kind: 'group', identifier: 'a' }]);
  });

  it.each([
    ['an unknown key', { status: 'archived' }],
    ['an owner unit (a template belongs to its creator)', { ownerOrgUnitUuid: UNIT_A }],
    ['no change note', { changeNote: undefined }],
    ['a blank or invisible name', { name: '   ' }],
    ...['​', '͏', 'ㅤ', ' ', '\u{e0100}'].map((ch) => ['an invisible name', { name: ch.repeat(5) }] as [string, object]),
    ['a 121 character name', { name: 'a'.repeat(121) }],
    ['a 1001 character description', { description: 'a'.repeat(1001) }],
    ['a blank prompt', { prompt: ' ' }],
    ['a 20001 character prompt', { prompt: 'a'.repeat(20001) }],
    ['an unknown principal kind', { principalTargets: [{ kind: 'user', identifier: 'x' }] }],
    ['an empty identifier', { principalTargets: [{ kind: 'role', identifier: '  ' }] }],
    ['a control character in an identifier', { principalTargets: [{ kind: 'role', identifier: 'a\u0007' }] }],
    ['more than 200 roles and groups', { principalTargets: Array.from({ length: 201 }, (_, i) => ({ kind: 'role', identifier: `r${i}` })) }],
  ])('refuses %s', (_l, extra) => {
    expect(createCentralTemplateSchema.safeParse({ ...validCreate, ...extra }).success).toBe(false);
  });

  it('accepts the caps exactly and strips invisible characters from the name', () => {
    expect(createCentralTemplateSchema.safeParse({ ...validCreate, name: 'a'.repeat(120), prompt: 'a'.repeat(20000) }).success).toBe(true);
    expect(createCentralTemplateSchema.parse({ ...validCreate, name: ' ​Dialog͏møde ' }).name).toBe('Dialogmøde');
  });

  it.each(['name', 'description', 'prompt', 'changeNote'] as const)('refuses NUL and lone surrogates in %s but accepts emoji, and stores it as NFC', (field) => {
    const wrap = (s: string) => (field === 'changeNote' ? `Første version ${s}` : `Tekst ${s}`);
    for (const bad of ['\u0000', '\ud800', 'ab\udc00cd', 'x\ud83d']) {
      const r = createCentralTemplateSchema.safeParse({ ...validCreate, [field]: wrap(bad) });
      expect(r.success).toBe(false);
      expect(r.error!.issues[0].path[0]).toBe(field);
    }
    const nfd = 'Møde åå Ægir 😀'.normalize('NFD');
    const out = createCentralTemplateSchema.parse({ ...validCreate, [field]: wrap(nfd) });
    expect(out[field]).toBe(wrap(nfd).normalize('NFC'));
  });

  it('counts the prompt limit on the NFC text', () => {
    expect(createCentralTemplateSchema.safeParse({ ...validCreate, prompt: 'é'.repeat(15000) }).success).toBe(true);
  });
});

describe('updateCentralTemplateSchema and centralStateChangeSchema', () => {
  it('need baseVersion and a change note, are strict, and leave absent fields undefined (a partial update resets nothing)', () => {
    const out = updateCentralTemplateSchema.parse({ baseVersion: 3, changeNote: NOTE, name: 'Nyt navn' });
    expect([out.includeDato, out.allowUserInstruction, out.targets, out.principalTargets, out.prompt]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    for (const bad of [
      { changeNote: NOTE, prompt: 'Ny' },
      { baseVersion: 1, prompt: 'Ny' },
      { baseVersion: 0, changeNote: NOTE },
      { baseVersion: 1.5, changeNote: NOTE },
      { baseVersion: 1, changeNote: NOTE, ownerOrgUnitUuid: UNIT_B },
      { baseVersion: 1, changeNote: NOTE, prompt: 'a\ud800b' },
    ]) {
      expect(updateCentralTemplateSchema.safeParse(bad).success).toBe(false);
    }
    expect(centralStateChangeSchema.safeParse({ baseVersion: 2, changeNote: NOTE }).success).toBe(true);
    for (const bad of [{ baseVersion: 2, changeNote: 'kort' }, { baseVersion: 2, changeNote: NOTE, name: 'x' }, { baseVersion: 1, changeNote: `${NOTE}\udfff` }]) {
      expect(centralStateChangeSchema.safeParse(bad).success).toBe(false);
    }
  });
});
