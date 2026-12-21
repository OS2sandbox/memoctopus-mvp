// The change-note counting rule, shared by the server schema and the admin UI counter (bundled into the
// client: no zod or server imports).

import { noNul, wellFormed } from './text-guards';

export const CHANGE_NOTE_MESSAGE = 'Beskriv ændringen (mindst 10 tegn)';

// Invisible characters (Default_Ignorable, control, format, and blank "letters" such as Hangul fillers and
// the braille blank) would let a note of "nothing" pass. Newlines, carriage returns and tabs are kept.
export const INVISIBLE_SOURCE =
  '(?![\\n\\r\\t])[\\p{Default_Ignorable_Code_Point}\\p{Cc}\\p{Cf}\\u115f\\u1160\\u2800\\u3164\\uffa0]';

/** Removes invisible characters and trims. */
export const stripInvisible = (v: string): string => v.replace(new RegExp(INVISIBLE_SOURCE, 'gu'), '').trim();

/** Non-whitespace code points (whitespace is stored but never counts; 5 emoji are 5 characters). */
export const meaningfulLength = (v: string): number => {
  let n = 0;
  for (const ch of v) if (!/\p{White_Space}/u.test(ch)) n++;
  return n;
};

/** The number that counts towards the minimum: strip, trim, drop whitespace, count code points. */
export const changeNoteLength = (note: string): number => meaningfulLength(stripInvisible(note));

/** Longest optional note on a PERSONAL template edit. */
export const LOCAL_CHANGE_NOTE_MAX = 2000;

type LocalChangeNote = { ok: true; note: string | null } | { ok: false; error: string };

/**
 * The OPTIONAL note of a personal template edit: absent or blank is null, no minimum. Stored only in the
 * person's own schema, never audited or logged. NFC, invisible characters stripped, NUL and lone surrogates refused.
 */
export function parseLocalChangeNote(raw: unknown): LocalChangeNote {
  if (raw === undefined || raw === null) return { ok: true, note: null };
  if (typeof raw !== 'string') return { ok: false, error: 'Ændringsbeskrivelsen skal være tekst' };
  if (raw.length > LOCAL_CHANGE_NOTE_MAX * 4) return { ok: false, error: tooLong() };
  if (!noNul(raw) || !wellFormed(raw)) {
    return { ok: false, error: 'Ændringsbeskrivelsen indeholder ugyldige tegn' };
  }
  const note = stripInvisible(raw).normalize('NFC');
  if (note.length > LOCAL_CHANGE_NOTE_MAX) return { ok: false, error: tooLong() };
  return { ok: true, note: note === '' ? null : note };
}

function tooLong(): string {
  return `Ændringsbeskrivelsen er for lang (højst ${LOCAL_CHANGE_NOTE_MAX} tegn)`;
}
