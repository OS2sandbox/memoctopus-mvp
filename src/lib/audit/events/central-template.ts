// Central templates, written in the same transaction as the change (central.ts). Ids, counts and
// FIELD NAMES only: never the name, prompt or change note (looked up at read time, change-notes.ts).
import { z } from 'zod';
import { CENTRAL_CONTENT_FIELDS } from '@/lib/skabeloner/central-types';
import { count, defineEvent } from './types';

// Only the NUMBER of role/group targets is logged, never which ones.
const CHANGED_FIELDS = [...CENTRAL_CONTENT_FIELDS, 'targets', 'principalTargets'] as const;

const base = {
  sources: ['server'] as const,
  entityType: 'central_template',
  entityIdRequired: true,
  // The owning org unit; absent for an organisation-wide template.
  secondaryEntityTypes: ['org_unit'] as const,
};

const version = () => count().min(1);

export const centralTemplateEvents = {
  'central_template.create': defineEvent({
    ...base,
    details: z.object({ version: version(), targetCount: count(), principalTargetCount: count() }).strict(),
  }),
  'central_template.update': defineEvent({
    ...base,
    details: z
      .object({
        version: version(),
        changedFields: z.array(z.enum(CHANGED_FIELDS)).max(CHANGED_FIELDS.length),
      })
      .strict(),
  }),
  'central_template.retarget': defineEvent({
    ...base,
    details: z.object({ version: version(), targetCount: count(), principalTargetCount: count() }).strict(),
  }),
  'central_template.archive': defineEvent({ ...base, details: z.object({ version: version() }).strict() }),
  'central_template.restore': defineEvent({ ...base, details: z.object({ version: version() }).strict() }),
} as const;
