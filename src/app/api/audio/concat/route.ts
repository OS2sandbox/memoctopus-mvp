import { NextRequest, NextResponse } from 'next/server';
import { withHandler } from '@/lib/api-handler';
import { requireAppAccess } from '@/lib/authz/app-access';
import { concatToMono16kFlac } from '@/lib/audio/concat-server';
import { CONCAT_TOO_LARGE_MESSAGE, exceedsConcatLimits, MAX_CONCAT_TOTAL_BYTES } from '@/lib/audio/concat-limits';

// Joins two or more uploaded recordings of one meeting, in form order (repeated
// `audio` fields), into one 16 kHz mono FLAC. The client then runs its ordinary
// single-file upload pipeline on the result. Each part's length in seconds on the
// joined timeline comes back in `X-Audio-Part-Seconds`, comma-separated in form
// order. Stateless: nothing is stored, and the temp files ffmpeg needs are removed
// before the response goes out.
//
// Size: a declared Content-Length over the total is refused unread; any other body is
// counted as it arrives and cut off at the total, so a chunked or understated body
// never sits whole in memory. Each file's size is checked once the form is parsed.
export const POST = withHandler('audio/concat', async (req: NextRequest) => {
  const access = await requireAppAccess();
  if (access instanceof NextResponse) return access;

  const tooLarge = () => NextResponse.json({ error: CONCAT_TOO_LARGE_MESSAGE }, { status: 413 });
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_CONCAT_TOTAL_BYTES) return tooLarge();
  const form = await readFormCapped(req, MAX_CONCAT_TOTAL_BYTES);
  if (form === null) return tooLarge();

  const entries = form.getAll('audio');
  if (entries.length < 2) {
    return NextResponse.json({ error: 'At least two audio files are required' }, { status: 400 });
  }
  const files: File[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string' || entry.size === 0) {
      return NextResponse.json({ error: 'Every audio field must be a non-empty file' }, { status: 400 });
    }
    files.push(entry);
  }
  if (exceedsConcatLimits(files.map((f) => f.size))) return tooLarge();

  const buffers = await Promise.all(files.map(async (file) => Buffer.from(await file.arrayBuffer())));
  const { flac, partSeconds } = await concatToMono16kFlac(buffers);

  return new NextResponse(new Uint8Array(flac), {
    status: 200,
    headers: {
      'Content-Type': 'audio/flac',
      'Cache-Control': 'no-store',
      'X-Audio-Part-Seconds': partSeconds.join(','),
    },
  });
});

/** The request's form, or null as soon as its body passes `max` bytes. */
async function readFormCapped(req: NextRequest, max: number): Promise<FormData | null> {
  if (!req.body) return req.formData();
  let total = 0;
  let exceeded = false;
  const body = req.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > max) {
        exceeded = true;
        controller.error(new Error('request body over the limit'));
      } else {
        controller.enqueue(chunk);
      }
    },
  }));
  try {
    // `duplex` is required for a streamed body and missing from TypeScript's RequestInit.
    return await new Request(req.url, { method: 'POST', headers: req.headers, body, duplex: 'half' } as RequestInit).formData();
  } catch (err) {
    if (exceeded) return null;
    throw err;
  }
}
