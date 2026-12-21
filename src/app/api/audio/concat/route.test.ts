import { describe, it, expect, vi, beforeEach } from 'vitest';

// requireAppAccess: a plain bruger unless a test says otherwise.
vi.mock('@/lib/authz/principal', async () => ({ resolvePrincipal: vi.fn(async () => (await import('@/test/helpers')).makePrincipal()) }));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));

// Limits small enough to cross in a test: 10 bytes a file, a 1000-byte body (the
// multipart framing of a two-file form is a few hundred bytes).
vi.mock('@/lib/audio/concat-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audio/concat-limits')>()),
  MAX_CONCAT_TOTAL_BYTES: 1000,
  exceedsConcatLimits: (sizes: number[]) => sizes.some((s) => s > 10) || sizes.reduce((a, b) => a + b, 0) > 1000,
}));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

const mockConcat = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audio/concat-server', () => ({ concatToMono16kFlac: mockConcat }));

import { NextRequest } from 'next/server';
import { POST } from './route';
import { auth } from '@/lib/auth';
import { FAKE_SESSION, makePrincipal } from '@/test/helpers';
import { resolvePrincipal } from '@/lib/authz/principal';
import { CONCAT_TOO_LARGE_MESSAGE } from '@/lib/audio/concat-limits';

const mockGetSession = vi.mocked(auth.api.getSession);

function makeRequest(contents: string[]): NextRequest {
  const formData = new FormData();
  contents.forEach((text, i) => formData.append('audio', new File([text], `del-${i}.m4a`, { type: 'audio/mp4' })));
  return new NextRequest('http://localhost/api/audio/concat', { method: 'POST', body: formData });
}

beforeEach(() => {
  mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
  mockConcat.mockReset();
});

describe('POST /api/audio/concat', () => {
  it('returns 401 without a session', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    const res = await POST(makeRequest(['first', 'second']));
    expect(res.status).toBe(401);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it('returns 403 for a user without access to the app', async () => {
    vi.mocked(resolvePrincipal).mockResolvedValueOnce(makePrincipal({ disabled: true, roles: [], capabilities: [] }));
    const res = await POST(makeRequest(['first', 'second']));
    expect(res.status).toBe(403);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it('refuses a body declared over the total limit without reading it', async () => {
    let read = false;
    // highWaterMark 0: the stream asks its source for nothing until someone reads.
    const body = new ReadableStream<Uint8Array>({ pull() { read = true; } }, { highWaterMark: 0 });
    const req = new NextRequest('http://localhost/api/audio/concat', {
      method: 'POST', body, headers: { 'content-length': '1001' }, duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1]);
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe(CONCAT_TOO_LARGE_MESSAGE);
    expect(read).toBe(false);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it('stops reading a streamed body at the total limit', async () => {
    let chunksRead = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead++;
        controller.enqueue(new Uint8Array(10));
      },
    });
    const req = new NextRequest('http://localhost/api/audio/concat', {
      method: 'POST', body, headers: { 'content-type': 'multipart/form-data; boundary=x' }, duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1]);
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe(CONCAT_TOO_LARGE_MESSAGE);
    // An endless body: the route gave up just past 1000 bytes.
    expect(chunksRead).toBeLessThan(150);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it('refuses a file over the per-file limit', async () => {
    const res = await POST(makeRequest(['first', 'elleve byte']));
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe(CONCAT_TOO_LARGE_MESSAGE);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it.each([
    ['no files', []],
    ['one file', ['only']],
    ['an empty file', ['first', '']],
  ])('returns 400 with %s', async (_label, contents) => {
    const res = await POST(makeRequest(contents));
    expect(res.status).toBe(400);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it('returns 400 when an audio field is text rather than a file', async () => {
    const formData = new FormData();
    formData.append('audio', new File(['first'], 'a.m4a'));
    formData.append('audio', 'second');
    const res = await POST(new NextRequest('http://localhost/api/audio/concat', { method: 'POST', body: formData }));
    expect(res.status).toBe(400);
    expect(mockConcat).not.toHaveBeenCalled();
  });

  it('joins the files in form order and answers with the FLAC and each part\'s length', async () => {
    mockConcat.mockResolvedValueOnce({ flac: Buffer.from('fLaC-joined'), partSeconds: [1.5, 0.25, 62.0625] });

    const res = await POST(makeRequest(['first', 'second', 'third']));

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/flac');
    expect(res.headers.get('X-Audio-Part-Seconds')).toBe('1.5,0.25,62.0625');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('fLaC-joined');
    const [buffers] = mockConcat.mock.calls[0] as [Buffer[]];
    expect(buffers.map((b) => b.toString())).toEqual(['first', 'second', 'third']);
  });
});
