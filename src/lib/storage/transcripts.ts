import { getDB, StoredTranscript } from './db';
import type { TranscriptSegment, PiiReplacement } from '@/types';
import type { TranscriptChapter } from '@/lib/ai/chapters';

function newId(): string {
  return crypto.randomUUID();
}

// A transcript's text as one string (segment texts joined by newlines). Recorded as
// `transcribedText` while diarization is pending and compared against later, so the
// per-speaker re-transcription only replaces a transcript nobody has edited.
export function transcriptText(segments: TranscriptSegment[]): string {
  return segments.map((s) => s.text).join('\n');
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
  const diarizationStatus = data.diarizationStatus ?? existing?.diarizationStatus;
  // Snapshot the first-pass text while diarization is pending. Keep it only while it
  // still is, and never across a redaction: it is a copy of the unredacted text.
  const transcribedText = data.diarizationStatus === 'pending'
    ? transcriptText(data.segments)
    : diarizationStatus === 'pending' && !data.piiRemovedAt
      ? existing?.transcribedText
      : undefined;
  const transcript: StoredTranscript = {
    id: existing?.id ?? newId(),
    meetingId,
    rawText: data.rawText,
    segments: data.segments,
    chapters: data.chapters,
    piiReplacements: data.piiReplacements,
    piiRemovedAt: data.piiRemovedAt ?? existing?.piiRemovedAt ?? null,
    diarizationStatus,
    ...(transcribedText !== undefined ? { transcribedText } : {}),
  };
  await db.put('transcripts', transcript);
  return transcript;
}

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
  // The first-pass snapshot is only needed while diarization is pending; once it
  // resolves, drop it so no unredacted copy of the text outlives the wait.
  const { transcribedText, ...rest } = existing;
  const keepSnapshot = (diarizationStatus ?? existing.diarizationStatus) === 'pending';
  await db.put('transcripts', {
    ...rest,
    ...(keepSnapshot && transcribedText !== undefined ? { transcribedText } : {}),
    segments,
    rawText,
    ...(diarizationStatus ? { diarizationStatus } : {}),
  });
}
