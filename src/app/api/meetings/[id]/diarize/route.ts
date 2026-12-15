import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { getDiarizationProvider } from '@/lib/ai/diarization';
import { DIARIZE_PING_INTERVAL_MS } from '@/lib/audio/diarize-stream';
import { transcribeBySpeaker } from '@/lib/audio/vad-batch-server';

interface Params {
  params: Promise<{ id: string }>;
}

// Diarizing a long meeting takes tens of minutes on CPU, during which a plain
// JSON response would carry zero bytes — and any middlebox between the browser
// and this route (VPN, firewall, proxy) may silently drop the idle connection
// long before DIARIZATION_TIMEOUT_MS. Observed in production: the service
// finished a 48-minute job twice while the browser had been cut off at ~5-10
// minutes each time. The response is therefore an NDJSON stream that emits a
// ping while waiting, so bytes keep flowing end to end — the same reason the
// transcribe-batches route streams.
type DiarizeEvent =
  | { type: 'ping' }
  // `segments`: the recording re-transcribed one speaker region at a time (see
  // transcribeBySpeaker). Absent when that pass failed — the client then merges `turns`.
  | { type: 'done'; turns: unknown[]; segments?: unknown[] }
  | { type: 'error' };

function ndjsonLine(event: DiarizeEvent): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(event) + '\n');
}

function ndjsonResponse(stream: ReadableStream<Uint8Array>): Response {
  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

function singleEventStream(event: DiarizeEvent): Response {
  return ndjsonResponse(new ReadableStream({
    start(controller) {
      controller.enqueue(ndjsonLine(event));
      controller.close();
    },
  }));
}

// Speaker diarization for the batch processing pass. Stateless compute: takes the
// full recording (the original compressed file of the whole meeting), runs the
// self-hosted pyannote service, and streams back the speaker turns plus the recording
// re-transcribed per speaker region. No persistence — the client applies them to its
// transcript (see finishDiarization in diarize-client.ts)
// and stores the result in IndexedDB. Diarization must run over the WHOLE recording
// in one pass because speaker identity is global, so this is a single request, not
// per-utterance. The time limit is DIARIZATION_TIMEOUT_MS, enforced by the provider
// against the diarization service.
export async function POST(req: NextRequest, { params }: Params) {
  const { id: _id } = await params;
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const formData = await req.formData();
  const audioFile = formData.get('audio') as File | null;
  if (!audioFile) return NextResponse.json({ error: 'Missing audio' }, { status: 400 });

  const buffer = Buffer.from(await audioFile.arrayBuffer());
  if (buffer.length < 2_000) return singleEventStream({ type: 'done', turns: [] });

  const t0 = Date.now();
  return ndjsonResponse(new ReadableStream({
    async start(controller) {
      // Enqueueing after the browser disconnected throws — swallow it, the result
      // is simply undeliverable (and logged below either way).
      const send = (event: DiarizeEvent) => {
        try { controller.enqueue(ndjsonLine(event)); } catch { /* client gone */ }
      };
      const ping = setInterval(() => send({ type: 'ping' }), DIARIZE_PING_INTERVAL_MS);
      try {
        const turns = await getDiarizationProvider().diarize(buffer, audioFile.type || 'audio/wav');
        console.log(`[diarize] ${buffer.length} bytes → ${turns.length} turns in ${Date.now() - t0} ms`);
        // Re-transcribe per speaker so each line's speaker is known, not guessed from
        // estimated timestamps (#130). Fail-soft: the turns alone are still useful.
        const t1 = Date.now();
        let segments: unknown[] | undefined;
        try {
          segments = (await transcribeBySpeaker(buffer, turns)) ?? undefined;
          if (segments) console.log(`[diarize] re-transcribed by speaker → ${segments.length} segments in ${Date.now() - t1} ms`);
        } catch (err) {
          console.error(`[diarize] re-transcription by speaker failed after ${Date.now() - t1} ms:`, err);
        }
        send({ type: 'done', turns, segments });
      } catch (err) {
        // Non-fatal: the client falls back to manual speaker assignment.
        console.error(`[diarize] failed after ${Date.now() - t0} ms:`, err);
        send({ type: 'error' });
      } finally {
        clearInterval(ping);
        try { controller.close(); } catch { /* already closed */ }
      }
    },
  }));
}
