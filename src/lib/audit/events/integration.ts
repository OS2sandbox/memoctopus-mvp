// A Rollekatalog run: trigger, closed status and code, and COUNTS only; never a name, person, role,
// key or URL, and not who got or lost which role.
import { z } from 'zod';
import { SYNC_COUNT_KEYS } from '@/lib/rollekatalog/types';
import { count, code, defineEvent } from './types';

/** The counters of a role/group catalogue refresh (CatalogueRefreshCounts in rollekatalog/catalogue-sync.ts). */
export const CATALOGUE_COUNT_KEYS = ['fetched', 'added', 'updated', 'deactivated', 'skipped'] as const;

/** Every counter an integration run may report, flat (details allow no nesting), all optional. */
export const INTEGRATION_COUNT_KEYS = [...SYNC_COUNT_KEYS, ...CATALOGUE_COUNT_KEYS] as const;

const counts = Object.fromEntries(INTEGRATION_COUNT_KEYS.map((k) => [k, count().optional()])) as Record<
  (typeof INTEGRATION_COUNT_KEYS)[number],
  z.ZodOptional<ReturnType<typeof count>>
>;

export const integrationEvents = {
  'integration.sync_run': defineEvent({
    sources: ['system', 'server'],
    entityType: null,
    entityIdRequired: false,
    details: z
      .object({
        kind: z.enum(['org_sync', 'role_catalogue']),
        trigger: z.enum(['cron', 'manual']),
        status: z.enum(['success', 'aborted', 'error']),
        code: code().optional(),
        ...counts,
      })
      .strict(),
  }),
} as const;
