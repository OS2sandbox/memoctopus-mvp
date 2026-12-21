// The Microsoft Teams (Graph) integration (docs/central-access/audit.md). The entity is the meeting
// when its id is a UUID, never its subject, join URL or Graph id; booleans, closed enums and codes only.
import { z } from 'zod';
import { code, defineEvent } from './types';

const meeting = { entityType: 'meeting', entityIdRequired: false };
/** Set when the invite mailbox (src/lib/teams/invite-mailbox.ts) did it for the organizer. */
const inviteTrigger = z.enum(['invite']).optional();

export const teamsEvents = {
  // After a failure (outcome 'error', `code`) the meeting may or may not have been armed.
  // A person in the dashboard or the add-in is the server; the invite mailbox is the system, `trigger: invite`.
  'teams.meeting_register': defineEvent({
    ...meeting,
    sources: ['server', 'system'],
    details: z
      .object({
        armed: z.boolean().optional(),
        isOrganizer: z.boolean().optional(),
        armResult: z.enum(['armed', 'armed_in_progress', 'armed_late', 'not_organizer', 'policy_blocked']).optional(),
        code: code().optional(),
        trigger: inviteTrigger,
      })
      .strict(),
  }),
  // disarmed false = it may still be armed in Teams (outcome 'error', `code` says why).
  'teams.meeting_unregister': defineEvent({
    ...meeting,
    sources: ['server', 'system'],
    details: z.object({ disarmed: z.boolean(), code: code().optional(), trigger: inviteTrigger }).strict(),
  }),
  // A fetch reached a verdict (a poll that finds nothing yet is no event). poller = system, manual = server.
  'teams.artifacts_fetch': defineEvent({
    ...meeting,
    sources: ['system', 'server'],
    details: z
      .object({
        trigger: z.enum(['poller', 'manual']),
        result: z.enum(['ready', 'failed']),
        transcript: z.boolean(),
        recording: z.boolean(),
        code: code().optional(),
      })
      .strict(),
  }),
  // The recording's final verdict in the organizer's OneDrive; 'failed' is outcome 'error'.
  'teams.recording_delete': defineEvent({
    ...meeting,
    sources: ['system'],
    details: z.object({ status: z.enum(['deleted', 'recycled', 'not_found', 'failed']) }).strict(),
  }),
  // The server-held Teams transcript was deleted: handoff (server) or the ttl sweep (system).
  'teams.stash_delete': defineEvent({
    ...meeting,
    sources: ['system', 'server'],
    details: z.object({ trigger: z.enum(['handoff', 'ttl']) }).strict(),
  }),
} as const;
