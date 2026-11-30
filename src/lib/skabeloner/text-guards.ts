// Shared by central-schemas.ts and change-note.ts (bundled into the client: no zod or server imports).

/** Postgres text and jsonb cannot hold U+0000. */
export const noNul = (v: string): boolean => !v.includes('\u0000');

/** No lone surrogate (jsonb rejects it); in u-mode \p{Cs} only matches an unpaired half. */
export const wellFormed = (v: string): boolean => !/\p{Cs}/u.test(v);
