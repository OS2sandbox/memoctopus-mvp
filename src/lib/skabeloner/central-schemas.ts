import { z } from 'zod';
import { CENTRAL_LIMITS, PRINCIPAL_KINDS, principalKey } from './central-types';
import { CHANGE_NOTE_MESSAGE, meaningfulLength, stripInvisible } from './change-note';
import { noNul, wellFormed } from './text-guards';

// Request bodies of the manager-side central template routes: strict objects, Danish messages, parsed
// once at the edge (http.ts parseBody). Everything stored is NFC.

const NUL_MESSAGE = 'Teksten må ikke indeholde nul-tegn';
const MALFORMED_MESSAGE = 'Teksten indeholder ugyldige tegn (ufuldstændigt Unicode-tegn)';
const nfc = (v: string) => v.normalize('NFC');

const CHANGE_NOTE_TOO_LONG_MESSAGE = `Ændringsbeskrivelsen er for lang (højst ${CENTRAL_LIMITS.changeNoteMax} tegn)`;

// NUL is checked on the raw value; the raw cap bounds the strip. Then only visible, non-whitespace code
// points count towards the minimum (the table CHECKs are plain length bounds: this is the only place the
// rule is enforced). The stored note is the normalised one.
export const changeNoteSchema = z
  .string({ required_error: CHANGE_NOTE_MESSAGE, invalid_type_error: CHANGE_NOTE_MESSAGE })
  .max(CENTRAL_LIMITS.changeNoteMax * 4, CHANGE_NOTE_TOO_LONG_MESSAGE)
  .refine(noNul, NUL_MESSAGE)
  .refine(wellFormed, MALFORMED_MESSAGE)
  .transform((v) => nfc(stripInvisible(v)))
  .pipe(
    z
      .string()
      .max(CENTRAL_LIMITS.changeNoteMax, CHANGE_NOTE_TOO_LONG_MESSAGE)
      .refine((v) => meaningfulLength(v) >= CENTRAL_LIMITS.changeNoteMin, CHANGE_NOTE_MESSAGE),
  );

const uuidSchema = z.string().uuid().transform((v) => v.toLowerCase());

const centralTargetSchema = z
  .object({
    orgUnitUuid: uuidSchema,
    includeDescendants: z.boolean().default(true),
  })
  .strict();

/** The first entry per key wins; order is kept. */
function dedupeBy<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((t) => !seen.has(key(t)) && !!seen.add(key(t)));
}

export const centralTargetsSchema = z
  .array(centralTargetSchema)
  .max(CENTRAL_LIMITS.targets, `Højst ${CENTRAL_LIMITS.targets} enheder`)
  .transform((targets) => dedupeBy(targets, (t) => t.orgUnitUuid.toLowerCase()));

// Compared exactly as the IdP sends it: only trimmed, no case folding or normalisation.
const principalIdentifierSchema = z
  .string()
  .trim()
  .min(1, 'Rollen eller gruppen mangler en identifikator')
  .max(CENTRAL_LIMITS.principalIdentifier, 'Identifikatoren er for lang')
  .refine(noNul, NUL_MESSAGE)
  .refine(wellFormed, MALFORMED_MESSAGE)
  .refine((v) => !/\p{Cc}/u.test(v), 'Identifikatoren indeholder ugyldige tegn');

const centralPrincipalTargetSchema = z
  .object({ kind: z.enum(PRINCIPAL_KINDS), identifier: principalIdentifierSchema })
  .strict();

const centralPrincipalTargetsSchema = z
  .array(centralPrincipalTargetSchema)
  .max(CENTRAL_LIMITS.principalTargets, `Højst ${CENTRAL_LIMITS.principalTargets} roller og grupper`)
  .transform((targets) => dedupeBy(targets, principalKey));

/** NUL and lone surrogates are refused on the raw value (bounded by rawMax), then `clean` runs and `stored` checks the result. */
const text = (rawMax: number, tooLong: string, clean: (v: string) => string, stored: z.ZodString) =>
  z.string().max(rawMax, tooLong).refine(noNul, NUL_MESSAGE).refine(wellFormed, MALFORMED_MESSAGE).transform(clean).pipe(stored);

const NAME_TOO_LONG = `Navnet er for langt (højst ${CENTRAL_LIMITS.name} tegn)`;
const DESCRIPTION_TOO_LONG = `Beskrivelsen er for lang (højst ${CENTRAL_LIMITS.description} tegn)`;
const PROMPT_TOO_LONG = `Prompten er for lang (højst ${CENTRAL_LIMITS.prompt} tegn)`;
// Invisible characters are stripped from the name, so a name of only invisible characters is empty.
const nameSchema = text(CENTRAL_LIMITS.name * 4, NAME_TOO_LONG, (v) => nfc(stripInvisible(v)), z.string().min(1, 'Navn er påkrævet').max(CENTRAL_LIMITS.name, NAME_TOO_LONG));
const descriptionSchema = text(CENTRAL_LIMITS.description, DESCRIPTION_TOO_LONG, nfc, z.string().max(CENTRAL_LIMITS.description, DESCRIPTION_TOO_LONG));
const promptSchema = text(CENTRAL_LIMITS.prompt * 4, PROMPT_TOO_LONG, (v) => nfc(v).trim(), z.string().min(1, 'Prompten er påkrævet').max(CENTRAL_LIMITS.prompt, PROMPT_TOO_LONG));

const off = z.boolean().default(false);
export const createCentralTemplateSchema = z
  .object({
    name: nameSchema,
    description: descriptionSchema.default(''),
    prompt: promptSchema,
    includeDeltagere: off,
    includeBeslutningspunkter: off,
    includeDagsorden: off,
    includeDato: off,
    allowUserInstruction: off,
    allowToggleOverrides: off,
    targets: centralTargetsSchema.default([]),
    principalTargets: centralPrincipalTargetsSchema.default([]),
    changeNote: changeNoteSchema,
  })
  .strict();

const baseVersionSchema = z.number().int().min(1).max(1_000_000);

const maybe = z.boolean().optional();
export const updateCentralTemplateSchema = z
  .object({
    baseVersion: baseVersionSchema,
    changeNote: changeNoteSchema,
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    prompt: promptSchema.optional(),
    includeDeltagere: maybe,
    includeBeslutningspunkter: maybe,
    includeDagsorden: maybe,
    includeDato: maybe,
    allowUserInstruction: maybe,
    allowToggleOverrides: maybe,
    targets: centralTargetsSchema.optional(),
    principalTargets: centralPrincipalTargetsSchema.optional(),
  })
  .strict();

export const centralStateChangeSchema = z
  .object({ baseVersion: baseVersionSchema, changeNote: changeNoteSchema })
  .strict();

export const centralStatusFilterSchema = z.enum(['active', 'archived', 'all']);
export type CentralStatusFilter = z.output<typeof centralStatusFilterSchema>;
