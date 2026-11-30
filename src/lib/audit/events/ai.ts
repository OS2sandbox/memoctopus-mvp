// What a person asked the server to do with a meeting. Pipeline steps are not events: the upload is.
// Counts, sizes, durations and booleans only; never text, the typed instruction or an error message.
import { z } from 'zod';
import { amount, code, count, defineEvent } from './types';

const outcomeCode = () => code().optional();

const meetingRef = {
  sources: ['server'] as const,
  entityType: 'meeting',
  entityIdRequired: false,
};

export const aiEvents = {
  // live = utterances of a live recording, logged at most once per person and meeting per 5 minutes.
  'audio.upload': defineEvent({
    ...meetingRef,
    details: z
      .object({
        channel: z.enum(['batch', 'upload', 'live']),
        bytes: count(),
        durationMs: amount().optional(),
        outcomeCode: outcomeCode(),
      })
      .strict(),
  }),
  'minutes.generate': defineEvent({
    ...meetingRef,
    secondaryEntityTypes: ['template', 'central_template'],
    details: z
      .object({
        templateSource: z.enum(['personal', 'default', 'none', 'central']),
        templateVersion: count().min(1).optional(),
        // Whether there was an extra instruction; never its text.
        userInstruction: z.boolean(),
        durationMs: amount(),
        segmentCount: count(),
        outcomeCode: outcomeCode(),
      })
      .strict(),
  }),
  'export.download': defineEvent({
    ...meetingRef,
    // 'docx' is legacy: the export no longer offers it, but rows written by older versions must still parse.
    details: z.object({ format: z.enum(['pdf', 'docx', 'md']) }).strict(),
  }),
} as const;
