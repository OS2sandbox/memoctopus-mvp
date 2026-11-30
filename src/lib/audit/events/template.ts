// Personal templates: the id and which fields changed, never names or prompts. A failed write is
// outcome 'error' and may have no id yet.
import { z } from 'zod';
import { count, defineEvent } from './types';

const TEMPLATE_FIELDS = [
  'name',
  'description',
  'prompt',
  'includeDeltagere',
  'includeBeslutningspunkter',
  'includeDagsorden',
  'includeDato',
] as const;

const base = { sources: ['server'] as const, entityType: 'template', entityIdRequired: false };

export const templateEvents = {
  'template.create': defineEvent({
    ...base,
    details: z.object({ hasPrompt: z.boolean().optional() }).strict(),
  }),
  'template.update': defineEvent({
    ...base,
    // Never the note itself: `version` lets the viewer look it up at read time.
    details: z
      .object({
        changedFields: z.array(z.enum(TEMPLATE_FIELDS)).max(TEMPLATE_FIELDS.length),
        hasChangeNote: z.boolean(),
        version: count().min(1).optional(),
      })
      .strict(),
  }),
  'template.delete': defineEvent({ ...base, details: z.object({}).strict() }),
} as const;
