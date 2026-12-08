import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runFfmpeg } from './decode-server';

const SAMPLE_RATE = 16_000;
// Raw 16-bit mono PCM: two bytes per sample.
const BYTES_PER_SAMPLE = 2;

// Joins several recordings of one meeting, in the order given, into one 16 kHz
// mono FLAC, so the upload pipeline transcribes and diarizes them as a single
// file (one diarization pass keeps the speakers consistent across the parts).
// Also returns each part's length in seconds on the joined timeline, so the
// transcript can mark where each file begins.
//
// Each part is first decoded to raw 16 kHz mono PCM, and the FLAC is encoded from
// those bytes laid end to end. A part's raw size is then its exact sample count in
// the joined file. Container metadata would not do: it leaves out the encoder delay
// and padding that decoding adds or trims (an AAC part is 1024 samples off).
//
// The inputs go through temp files rather than pipes because some M4A/MP4 files
// need a seekable input (see decodeToMono16k). The output goes to a temp file too:
// FLAC written to a pipe has no total-sample count in its header, which it gets
// when ffmpeg can seek back. FLAC rather than mp4 because the diarization service
// decodes its upload from a pipe. The temp dir is removed whatever happens, so
// nothing of the meeting stays on disk.
export async function concatToMono16kFlac(
  inputs: Buffer[],
): Promise<{ flac: Buffer; partSeconds: number[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'os2taletiltekst-concat-'));

  try {
    const inputPaths = inputs.map((_, i) => join(dir, `input-${i}`));
    const rawPaths = inputs.map((_, i) => join(dir, `part-${i}.raw`));
    await Promise.all(inputs.map((buffer, i) => writeFile(inputPaths[i], buffer)));

    await Promise.all(inputPaths.map((path, i) => runFfmpeg(
      [
        '-loglevel', 'error', '-nostdin',
        '-i', path,
        '-ar', String(SAMPLE_RATE), '-ac', '1', '-f', 's16le',
        rawPaths[i],
      ],
      { context: 'Joining uploaded audio files' },
    )));
    const partSeconds = await Promise.all(
      rawPaths.map(async (path) => (await stat(path)).size / BYTES_PER_SAMPLE / SAMPLE_RATE),
    );

    const outputPath = join(dir, 'joined.flac');
    await runFfmpeg(
      [
        '-loglevel', 'error', '-nostdin',
        '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1',
        '-i', `concat:${rawPaths.join('|')}`,
        '-c:a', 'flac',
        outputPath,
      ],
      { context: 'Joining uploaded audio files' },
    );

    return { flac: await readFile(outputPath), partSeconds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
