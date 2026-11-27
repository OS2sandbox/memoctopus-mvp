import { describe, expect, it } from 'vitest';
import { INVISIBLE_SOURCE, LOCAL_CHANGE_NOTE_MAX, changeNoteLength, parseLocalChangeNote, stripInvisible } from './change-note';

it('changeNoteLength (server schema and UI counter alike) counts visible code points only', () => {
  expect(changeNoteLength(`a${' '.repeat(9)}b`)).toBe(2);
  expect(changeNoteLength('​'.repeat(10))).toBe(0);
  expect(changeNoteLength('abcde­͏ㅤfghij')).toBe(10);
  expect(changeNoteLength('😀 😀😀😀😀')).toBe(5);
  expect(stripInvisible('  a\nb\tc  ')).toBe('a\nb\tc');
  // Code points that were once missing from the invisible set.
  for (const cp of [0x1, 0x7f, 0x84, 0x9f, 0x600, 0x61c, 0x6dd, 0x70f, 0x890, 0x8e2, 0xfff0, 0xfffb, 0x110bd, 0x13430, 0x1bca0, 0x1d173]) {
    expect(new RegExp(INVISIBLE_SOURCE, 'u').test(String.fromCodePoint(cp)), cp.toString(16)).toBe(true);
  }
});

describe('parseLocalChangeNote (the optional note of a personal template edit)', () => {
  it('absent, null, blank and invisible-only mean no note; there is no minimum; NFC, invisible characters stripped', () => {
    for (const raw of [undefined, null, '', '   ', '​ ​', '\n\t']) expect(parseLocalChangeNote(raw)).toEqual({ ok: true, note: null });
    expect(parseLocalChangeNote('ok')).toEqual({ ok: true, note: 'ok' });
    expect(parseLocalChangeNote('  a​b\nc  ')).toEqual({ ok: true, note: 'ab\nc' });
    expect(parseLocalChangeNote('é')).toEqual({ ok: true, note: 'é' });
    expect(parseLocalChangeNote('x'.repeat(LOCAL_CHANGE_NOTE_MAX))).toMatchObject({ ok: true });
  });

  it('refuses a non-string, an over-long note, NUL and a lone surrogate, without echoing the input', () => {
    for (const bad of [1, {}, 'x'.repeat(LOCAL_CHANGE_NOTE_MAX + 1), 'x'.repeat(LOCAL_CHANGE_NOTE_MAX * 4 + 1), 'hemmelig\u0000', 'a\ud800b']) {
      const r = parseLocalChangeNote(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).not.toContain('hemmelig');
    }
  });
});
