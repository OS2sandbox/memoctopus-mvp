// The audit log auditing itself.
import { z } from 'zod';
import { count, defineEvent } from './types';

// Server limits, or `client_outbox`: the browser's queue lost events (self-reported).
const DROP_REASONS = ['daily_cap', 'rate_limit', 'client_outbox'] as const;
export type DropReason = (typeof DROP_REASONS)[number];

export const auditEvents = {
  'audit.export': defineEvent({
    sources: ['server'],
    entityType: null,
    entityIdRequired: false,
    // truncated: the export hit its hard row cap, so the file is not the whole result.
    details: z.object({ rowCount: count(), format: z.enum(['csv']), truncated: z.boolean().optional() }).strict(),
  }),
  // A count and a reason, never what was skipped. The server's own rows are exempt from every cap.
  'audit.events_dropped': defineEvent({
    sources: ['system', 'client'],
    entityType: null,
    entityIdRequired: false,
    details: z.object({ reason: z.enum(DROP_REASONS), count: count().min(1) }).strict(),
  }),
  'audit.prune': defineEvent({
    sources: ['system'],
    entityType: null,
    entityIdRequired: false,
    details: z.object({ deletedCount: count(), olderThanDays: count() }).strict(),
  }),
} as const;
