// CLIENT-reported meeting events: meetings live only in the browser, so these are SELF-REPORTED,
// forgeable and not proof ('selvrapporteret'). An ACTION on the meeting (by uuid), never its content;
// a failure is outcome 'error', never 'denied'.
import { z } from 'zod';
import { count, defineEvent } from './types';

const base = { sources: ['client'] as const, entityType: 'meeting', entityIdRequired: true };
const noDetails = () => z.object({}).strict();

// `user` = the person asked; `auto_*` = the app did it on its own.
const CLIENT_DELETE_TRIGGERS = ['user', 'auto_generate', 'auto_leave', 'auto_pagehide', 'auto_empty'] as const;
export type DeleteTrigger = (typeof CLIENT_DELETE_TRIGGERS)[number];
const trigger = () => z.enum(CLIENT_DELETE_TRIGGERS).optional();

const METADATA_FIELDS = ['title', 'recorded_at', 'participants', 'speakers'] as const;

export const meetingEvents = {
  'meeting.delete': defineEvent({ ...base, details: z.object({ trigger: trigger() }).strict() }),
  // The transcript TEXT was blanked while the meeting stays (a redaction, with meeting.audio_delete).
  'meeting.transcript_delete': defineEvent({ ...base, details: noDetails() }),
  'meeting.audio_delete': defineEvent({ ...base, details: z.object({ trigger: trigger() }).strict() }),

  'meeting.minutes_view': defineEvent({ ...base, details: noDetails() }),
  'meeting.transcript_view': defineEvent({ ...base, details: noDetails() }),
  'meeting.audio_play': defineEvent({ ...base, details: noDetails() }),

  'meeting.recording_start': defineEvent({ ...base, details: noDetails() }),
  'meeting.recording_pause': defineEvent({ ...base, details: noDetails() }),
  'meeting.recording_resume': defineEvent({ ...base, details: noDetails() }),
  // `auto_expired`: a paused recording finished by the app at its time limit.
  'meeting.recording_stop': defineEvent({ ...base, details: z.object({ trigger: z.enum(['auto_expired']).optional() }).strict() }),

  // Edits are coalesced in the browser (one event per window).
  'meeting.minutes_save': defineEvent({ ...base, details: noDetails() }),
  'meeting.transcript_edit': defineEvent({ ...base, details: noDetails() }),
  // Which field, never the value; `count` = participants or speakers after the change.
  'meeting.metadata_edit': defineEvent({
    ...base,
    details: z.object({ field: z.enum(METADATA_FIELDS), count: count().optional() }).strict(),
  }),
  // snapshot = "Gem version", generate = regenerated, restore = an EARLIER version became current.
  'meeting.minutes_version': defineEvent({
    ...base,
    details: z.object({ versionNumber: count(), action: z.enum(['snapshot', 'generate', 'restore']) }).strict(),
  }),
  'meeting.minutes_version_prune': defineEvent({
    ...base,
    details: z.object({ prunedCount: count().min(1) }).strict(),
  }),
} as const;
