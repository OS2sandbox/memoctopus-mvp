// The configuration fingerprint at start: it says that settings changed (their names), never values.
import { z } from 'zod';
import { code, defineEvent } from './types';

export const systemEvents = {
  'system.config_changed': defineEvent({
    sources: ['system'],
    entityType: null,
    entityIdRequired: false,
    details: z
      .object({
        fingerprint: z.string().regex(/^[0-9a-f]{16}$/),
        // false = the first fingerprint ever stored (the baseline), true = it differs from the stored one.
        changed: z.boolean(),
        // Names, never values, only on a change.
        changedKeys: z.array(code()).max(32).optional(),
      })
      .strict(),
  }),
} as const;
