// Login and authorisation denials. Never the email: `emailHmac` is a keyed hash to correlate failures.
import { z } from 'zod';
import { code, count, defineEvent } from './types';

const method = () => z.enum(['password', 'oidc', 'microsoft', 'saml', 'unknown']);

export const authEvents = {
  'auth.login': defineEvent({
    sources: ['server'],
    entityType: null,
    entityIdRequired: false,
    details: z.object({ method: method(), provider: code() }).strict(),
  }),
  'auth.login_failed': defineEvent({
    sources: ['server'],
    entityType: null,
    entityIdRequired: false,
    defaultOutcome: 'error',
    details: z
      .object({
        reason: z.enum(['invalid_credentials', 'oauth_error', 'account_not_linked', 'rate_limited', 'burst_summary', 'unknown']),
        method: method().optional(),
        provider: code().optional(),
        emailHmac: z.string().regex(/^[0-9a-f]{16,64}$/).optional(),
        // burst_summary: further failures of that minute not stored one by one (login-hook.ts).
        droppedCount: count().min(1).optional(),
      })
      .strict(),
  }),
  'authz.denied': defineEvent({
    sources: ['server'],
    entityType: null,
    anyEntityType: true,
    entityIdRequired: false,
    defaultOutcome: 'denied',
    // burst_summary: further identical denials of that minute not stored one by one (authz-denied.ts).
    details: z.object({ required: code(), reason: code(), droppedCount: count().min(1).optional() }).strict(),
  }),
} as const;
