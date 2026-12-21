import { z } from 'zod';
import type { MinutesContent } from '@/types';

const ErrorBody = z.object({ error: z.string() });

// Characters Windows or macOS refuse in a file name, and control characters.
// eslint-disable-next-line no-control-regex
const UNSAFE_IN_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f]/g;
// Room for the extension within the 255 characters most file systems allow.
const MAX_BASE_NAME = 200;

/**
 * A download's file name after the document's title: `test note` -> `test note.docx`.
 * Characters a file name cannot hold become `-`; an empty title falls back to `fallback`.
 */
export function fileNameFor(title: string, extension: string, fallback: string): string {
  const base = title
    .replace(UNSAFE_IN_FILE_NAME, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_BASE_NAME)
    // Windows refuses a name ending in a dot or space, so `Møde.` would not save as `Møde..docx`.
    .replace(/[. ]+$/, '');
  return `${base || fallback}.${extension}`;
}

/**
 * Renders a document through `POST /api/export/[id]` and saves the reply in the
 * browser under `filename`. Rejects with the server's error message when it gives
 * one, else with "Eksport fejlede".
 */
export async function downloadExport({ meetingId, title, content, format, filename }: {
  meetingId: string;
  title: string;
  content: MinutesContent;
  format: 'pdf' | 'docx' | 'md';
  filename: string;
}): Promise<void> {
  const res = await fetch(`/api/export/${meetingId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, content, format }),
  });
  if (!res.ok) {
    // A proxy in front can answer with an HTML error page; that is no message to show.
    const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
    throw new Error(parsed.success ? parsed.data.error : 'Eksport fejlede');
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
