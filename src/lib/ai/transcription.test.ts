import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { describeError } from '@/lib/audit/safe-log';

const mockTranscriptionsCreate = vi.hoisted(() => vi.fn());

vi.mock('openai', () => ({
  default: class OpenAI {
    audio = { transcriptions: { create: mockTranscriptionsCreate } };
  },
}));

import { HviskeProvider, isEnsembleDiarization, hviskeBaseURL } from './transcription';

// ─── HviskeProvider.transcribe ────────────────────────────────────────────────

describe('HviskeProvider.transcribe', () => {
  let provider: HviskeProvider;

  beforeEach(() => {
    provider = new HviskeProvider();
    mockTranscriptionsCreate.mockReset();
  });

  it('sends response_format json to the API', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Hej.' });

    await provider.transcribe(Buffer.from('a'), 'audio/webm');

    const call = mockTranscriptionsCreate.mock.calls[0][0];
    expect(call.response_format).toBe('json');
  });

  it('sends language=da to the API', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Hej.' });

    await provider.transcribe(Buffer.from('a'), 'audio/webm');

    const call = mockTranscriptionsCreate.mock.calls[0][0];
    expect(call.language).toBe('da');
  });

  it('returns an empty array when the API returns empty text', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: '' });

    const result = await provider.transcribe(Buffer.from('a'), 'audio/webm');

    expect(result).toHaveLength(0);
  });

  it('returns a single segment when text has no sentence boundaries', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Ingen punktum her' });

    const result = await provider.transcribe(Buffer.from('a'), 'audio/webm');

    expect(result).toHaveLength(1);
    expect(result[0].text).toBe('Ingen punktum her');
    expect(result[0].speaker).toBe('Taler 1');
  });

  it('splits text into multiple segments on sentence boundaries', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Første sætning. Anden sætning. Tredje sætning.' });

    const result = await provider.transcribe(Buffer.alloc(8000), 'audio/webm');

    expect(result).toHaveLength(3);
    expect(result[0].text).toBe('Første sætning.');
    expect(result[1].text).toBe('Anden sætning.');
    expect(result[2].text).toBe('Tredje sætning.');
  });

  it('labels all segments as Taler 1', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'A. B. C.' });

    const result = await provider.transcribe(Buffer.alloc(8000), 'audio/webm');

    expect(result.every(s => s.speaker === 'Taler 1')).toBe(true);
  });

  it('timestamps are monotonically increasing across segments', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Første. Anden. Tredje.' });

    const result = await provider.transcribe(Buffer.alloc(16_000), 'audio/webm');

    for (let i = 1; i < result.length; i++) {
      expect(result[i].start).toBeGreaterThanOrEqual(result[i - 1].end);
    }
  });

  it('total duration spans the estimated audio length', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Hej. Verden.' });

    // 8000 bytes → ~1 second estimated (8000 / 8000)
    const result = await provider.transcribe(Buffer.alloc(8_000), 'audio/webm');

    const lastEnd = result[result.length - 1].end;
    expect(lastEnd).toBeCloseTo(1.0, 1);
  });

  it('distributes duration proportionally by word count', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Et ord. Tre separate ord her.' });

    // 8000 bytes → 1 s total
    const result = await provider.transcribe(Buffer.alloc(8_000), 'audio/webm');

    // Sentence 1: 2 words; sentence 2: 4 words → total 6
    // Sentence 1 end ≈ 2/6 = 0.333 s
    expect(result[0].end).toBeCloseTo(2 / 6, 2);
    expect(result[1].start).toBeCloseTo(2 / 6, 2);
  });

  it.each([
    ['audio/webm', 'webm'],
    ['audio/mp4', 'mp4'],
    ['audio/mpeg', 'mp3'],
    ['audio/mp3', 'mp3'],
    ['audio/wav', 'wav'],
    ['audio/ogg', 'ogg'],
    ['audio/flac', 'flac'],
    ['audio/x-m4a', 'm4a'],
    ['audio/unknown', 'webm'],
  ])('maps mime type %s to file extension .%s', async (mime, ext) => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'x.' });

    await provider.transcribe(Buffer.from('a'), mime);

    const call = mockTranscriptionsCreate.mock.calls[0][0];
    expect(call.file.name).toMatch(new RegExp(`\\.${ext}$`));
  });

  it('trims whitespace from the full text before splitting', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: '  Hej verden.  ' });

    const result = await provider.transcribe(Buffer.alloc(8_000), 'audio/webm');

    expect(result[0].text).toBe('Hej verden.');
  });
});

// ─── HviskeProvider.transcribeRaw ─────────────────────────────────────────────

describe('HviskeProvider.transcribeRaw', () => {
  let provider: HviskeProvider;

  beforeEach(() => {
    provider = new HviskeProvider();
    mockTranscriptionsCreate.mockReset();
  });

  it('returns the text string from the API response', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'Hej verden' });

    const result = await provider.transcribeRaw(Buffer.from('audio'), 'audio/wav');

    expect(result.text).toBe('Hej verden');
  });

  it('returns empty string when API returns no text', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: '' });

    const result = await provider.transcribeRaw(Buffer.from('audio'), 'audio/wav');

    expect(result.text).toBe('');
  });

  it('uses response_format json (not verbose_json)', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'x' });

    await provider.transcribeRaw(Buffer.from('a'), 'audio/wav');

    const call = mockTranscriptionsCreate.mock.calls[0][0];
    expect(call.response_format).toBe('json');
  });

  it('does not request timestamp_granularities', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'x' });

    await provider.transcribeRaw(Buffer.from('a'), 'audio/wav');

    const call = mockTranscriptionsCreate.mock.calls[0][0];
    expect(call.timestamp_granularities).toBeUndefined();
  });

  it('sends the correct file extension for audio/wav', async () => {
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: 'x' });

    await provider.transcribeRaw(Buffer.from('a'), 'audio/wav');

    const call = mockTranscriptionsCreate.mock.calls[0][0];
    expect(call.file.name).toMatch(/\.wav$/);
  });
});

// ─── HviskeProvider.transcribeEnsemble (platform.syv.ai diarized path) ────────

describe('HviskeProvider.transcribeEnsemble', () => {
  const ENV = process.env;
  // A stand-in for the hosted service, on a real socket: the call goes through undici
  // as in production, so its timers are the real ones.
  let reply: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;
  let received: { method?: string; url?: string; headers: IncomingMessage['headers']; form: FormData }[];
  let server: Server;

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(chunks);
        const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
        received.push({ method: req.method, url: req.url, headers: req.headers, form });
        reply(req, res, body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    process.env = {
      ...ENV,
      HVISKE_URL: `http://127.0.0.1:${port}/v1`,
      HVISKE_API_KEY: 'hv_test',
      HVISKE_MODEL: 'syv-transcribe',
      ASR_LANGUAGE: 'da',
    };
  });

  afterEach(async () => {
    process.env = ENV;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const answer = (body: unknown, status = 200) => (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  it('maps verbose_json segments to labelled, timed TranscriptSegments', async () => {
    reply = answer({
      speakers: 2,
      segments: [
        { start: 0, end: 3, text: ' Hej', speaker: 0 },
        { start: 3, end: 6, text: 'med dig ', speaker: 1 },
      ],
    });

    const segs = await new HviskeProvider().transcribeEnsemble(Buffer.from('a'), 'audio/webm');

    expect(segs).toEqual([
      { speaker: 'Taler 1', start: 0, end: 3, text: 'Hej' },
      { speaker: 'Taler 2', start: 3, end: 6, text: 'med dig' },
    ]);
  });

  it('POSTs the audio with diarize=true + verbose_json and bearer auth to <base>/audio/transcriptions', async () => {
    reply = answer({ segments: [] });

    await new HviskeProvider().transcribeEnsemble(Buffer.from('lyd'), 'audio/wav');

    const [{ method, url, headers, form }] = received;
    expect(method).toBe('POST');
    expect(url).toBe('/v1/audio/transcriptions');
    expect(headers.authorization).toBe('Bearer hv_test');
    expect(form.get('diarize')).toBe('true');
    expect(form.get('response_format')).toBe('verbose_json');
    expect(form.get('model')).toBe('syv-transcribe');
    expect(form.get('language')).toBe('da');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.wav');
    expect(await file.text()).toBe('lyd');
  });

  it('drops empty-text segments and defaults a missing speaker to Taler 1', async () => {
    reply = answer({
      segments: [
        { start: 0, end: 1, text: '   ', speaker: 0 },
        { start: 1, end: 2, text: 'noget', speaker: null },
      ],
    });

    const segs = await new HviskeProvider().transcribeEnsemble(Buffer.from('a'), 'audio/wav');

    expect(segs).toEqual([{ speaker: 'Taler 1', start: 1, end: 2, text: 'noget' }]);
  });

  it('throws when the server responds non-ok', async () => {
    reply = answer({}, 500);
    await expect(
      new HviskeProvider().transcribeEnsemble(Buffer.from('a'), 'audio/wav'),
    ).rejects.toThrow('500');
  });

  // Regression: Node's fetch gave up waiting for the answer after its default 300 s
  // headers timeout ("TypeError: fetch failed"), though the call allows 600 s and a
  // long meeting takes the hosted service over 5 minutes. Here the default is shrunk
  // to 100 ms and the server answers after 2.5 s (undici's timers tick about once a
  // second, so a shorter wait would not show it).
  it('waits for a slow answer past Node fetch\'s default headers timeout', { timeout: 10_000 }, async () => {
    const before = getGlobalDispatcher();
    setGlobalDispatcher(new Agent({ headersTimeout: 100, bodyTimeout: 100 }));
    reply = (req, res) => {
      setTimeout(() => answer({ segments: [{ start: 0, end: 1, text: 'Langt møde', speaker: 0 }] })(req, res), 2500);
    };
    try {
      const segs = await new HviskeProvider().transcribeEnsemble(Buffer.from('a'), 'audio/wav');
      expect(segs.map((s) => s.text)).toEqual(['Langt møde']);
    } finally {
      setGlobalDispatcher(before);
    }
  });

  // Regression: the log said only "name=TypeError" for a request that failed below HTTP.
  it('fails with the reason the log can name, not a bare TypeError', async () => {
    reply = (req) => req.socket.destroy();

    const err = await new HviskeProvider().transcribeEnsemble(Buffer.from('a'), 'audio/wav').catch((e: unknown) => e);

    expect(describeError(err)).toMatchObject({ name: 'SocketError', code: 'UND_ERR_SOCKET' });
  });
});

describe('backend selection (local vs hosted, mirrors the LLM selector)', () => {
  const ENV = process.env;

  beforeEach(() => {
    process.env = { ...ENV };
    delete process.env.HVISKE_URL;
    delete process.env.HVISKE_API_KEY;
    delete process.env.HVISKE_MODEL;
    delete process.env.HVISKE_DIARIZE;
    mockTranscriptionsCreate.mockReset().mockResolvedValue({ text: 'x' });
  });
  afterEach(() => { process.env = ENV; });

  describe('hviskeBaseURL', () => {
    it('defaults to the self-hosted vLLM ASR when no key/URL is configured', () => {
      expect(hviskeBaseURL()).toBe('http://vllm-asr:8000/v1');
    });
    it('uses the hosted syv.ai platform when an API key is set', () => {
      process.env.HVISKE_API_KEY = 'hv_x';
      expect(hviskeBaseURL()).toBe('https://platform.syv.ai/v1');
    });
    it('honours an explicit HVISKE_URL (trailing slash trimmed)', () => {
      process.env.HVISKE_URL = 'http://my-stt:8000/v1/';
      expect(hviskeBaseURL()).toBe('http://my-stt:8000/v1');
    });
  });

  describe('model selection', () => {
    async function modelOf(): Promise<string> {
      mockTranscriptionsCreate.mockClear();
      await new HviskeProvider().transcribe(Buffer.from('a'), 'audio/wav');
      return mockTranscriptionsCreate.mock.calls[0][0].model;
    }
    it('defaults to the self-hosted hviske-ensemble when no key is set', async () => {
      expect(await modelOf()).toBe('syvai/hviske-ensemble');
    });
    it('uses syv-transcribe on the hosted syv.ai platform', async () => {
      process.env.HVISKE_API_KEY = 'hv_x';
      expect(await modelOf()).toBe('syv-transcribe');
    });
    it('HVISKE_MODEL overrides the default', async () => {
      process.env.HVISKE_MODEL = 'custom-asr';
      expect(await modelOf()).toBe('custom-asr');
    });
  });

  describe('isEnsembleDiarization (inline diarization auto-detection)', () => {
    it('auto-enables on the hosted syv.ai platform (key set, no URL)', () => {
      process.env.HVISKE_API_KEY = 'hv_x';
      expect(isEnsembleDiarization()).toBe(true);
    });
    it('auto-disables for the self-hosted default (no key)', () => {
      expect(isEnsembleDiarization()).toBe(false);
    });
    it('auto-disables for an explicit self-hosted HVISKE_URL', () => {
      process.env.HVISKE_URL = 'http://hviske:8000/v1';
      expect(isEnsembleDiarization()).toBe(false);
    });
    it('auto-enables for an explicit platform.syv.ai HVISKE_URL', () => {
      process.env.HVISKE_URL = 'https://platform.syv.ai/v1';
      expect(isEnsembleDiarization()).toBe(true);
    });
    it('HVISKE_DIARIZE overrides the auto-detection (case-insensitive)', () => {
      process.env.HVISKE_API_KEY = 'hv_x'; // would auto-enable
      process.env.HVISKE_DIARIZE = 'FALSE';
      expect(isEnsembleDiarization()).toBe(false);
      delete process.env.HVISKE_API_KEY; // would auto-disable
      process.env.HVISKE_DIARIZE = 'true';
      expect(isEnsembleDiarization()).toBe(true);
    });
  });
});
