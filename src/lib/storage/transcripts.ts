import { getDB, StoredTranscript } from './db';
import type { TranscriptSegment, PiiReplacement } from '@/types';
import type { TranscriptChapter } from '@/lib/ai/chapters';
import { reportAuditEvent } from '@/lib/audit/client';
import { reportedWrite } from './reported-write';

function newId(): string {
  return crypto.randomUUID();
}

export async function getTranscript(meetingId: string): Promise<StoredTranscript | null> {
  const db = await getDB();
  const results = await db.getAllFromIndex('transcripts', 'by-meeting', meetingId);
  return results[0] ?? null;
}

export async function saveTranscript(
  meetingId: string,
  data: {
    rawText: string;
    segments: TranscriptSegment[];
    chapters: TranscriptChapter[];
    piiReplacements: PiiReplacement[];
    piiRemovedAt?: string | null;
    diarizationStatus?: 'pending' | 'done' | 'failed';
  },
): Promise<StoredTranscript> {
  const db = await getDB();
  const existing = (await db.getAllFromIndex('transcripts', 'by-meeting', meetingId))[0];
  const transcript: StoredTranscript = {
    id: existing?.id ?? newId(),
    meetingId,
    rawText: data.rawText,
    segments: data.segments,
    chapters: data.chapters,
    piiReplacements: data.piiReplacements,
    piiRemovedAt: data.piiRemovedAt ?? existing?.piiRemovedAt ?? null,
    diarizationStatus: data.diarizationStatus ?? existing?.diarizationStatus,
  };
  // The text going from something to nothing while the meeting stays (the redact flow) is a deletion of the transcript.
  const hadText = !!existing && (existing.rawText.length > 0 || (existing.segments ?? []).length > 0);
  const cleared = hadText && data.rawText === '' && data.segments.length === 0;
  await reportedWrite(() => db.put('transcripts', transcript), (o) => {
    if (cleared) reportAuditEvent('meeting.transcript_delete', meetingId, undefined, o);
  });
  return transcript;
}

// saveTranscriptSegments reports a change of WHO SPOKE as meeting.metadata_edit (field 'speakers', a count)
// and of the TEXT as meeting.transcript_edit; chapters, machine writes (a diarizationStatus) and a write
// that repeats what is stored report nothing. Never the names or the text.

/** The speakers in order with consecutive repeats collapsed: splitting one speaker's segment leaves it unchanged. */
function speakerSequence(segments: TranscriptSegment[]): string {
  const runs: string[] = [];
  for (const seg of segments) if (runs[runs.length - 1] !== seg.speaker) runs.push(seg.speaker);
  return runs.join('\u0000');
}

const textOf = (segments: TranscriptSegment[]) => segments.map((s) => s.text).join(' ');
export async function saveTranscriptChapters(
  meetingId: string,
  chapters: TranscriptChapter[],
): Promise<void> {
  const db = await getDB();
  const existing = (await db.getAllFromIndex('transcripts', 'by-meeting', meetingId))[0];
  if (!existing) return;
  await db.put('transcripts', { ...existing, chapters });
}

export async function saveTranscriptSegments(
  meetingId: string,
  segments: TranscriptSegment[],
  diarizationStatus?: 'pending' | 'done' | 'failed',
): Promise<void> {
  const db = await getDB();
  const existing = (await db.getAllFromIndex('transcripts', 'by-meeting', meetingId))[0];
  if (!existing) return;
  const rawText = segments.map((s) => s.text).join(' ');
  // Worked out BEFORE the write, so a failed write is reported as failed for the same things. Best effort:
  // a malformed stored row must cost the audit report, never the edit.
  let speakersChanged = false;
  let textChanged = false;
  if (diarizationStatus === undefined) {
    try {
      const before = existing.segments ?? [];
      speakersChanged = speakerSequence(before) !== speakerSequence(segments);
      textChanged = textOf(before) !== textOf(segments);
    } catch {}
  }
  const speakerCount = new Set(segments.map((s) => s.speaker)).size;
  await reportedWrite(
    () => db.put('transcripts', { ...existing, segments, rawText, ...(diarizationStatus ? { diarizationStatus } : {}) }),
    (o) => {
      if (speakersChanged) reportAuditEvent('meeting.metadata_edit', meetingId, { field: 'speakers', count: speakerCount }, o);
      if (textChanged) reportAuditEvent('meeting.transcript_edit', meetingId, undefined, o);
    },
  );
}
