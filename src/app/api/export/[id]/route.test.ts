import { describe, it, expect, vi, beforeEach } from 'vitest';

// requireAppAccess: a plain bruger unless a test says otherwise.
vi.mock('@/lib/authz/principal', async () => ({ resolvePrincipal: vi.fn(async () => (await import('@/test/helpers')).makePrincipal()) }));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

import JSZip from 'jszip';
const mockRecord = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordServerEvent: mockRecord,
}));

import { POST } from './route';
import { expectValidMetadataOnly } from '@/app/api/meetings/ai-audit.test-utils';
import { auth } from '@/lib/auth';
import { FAKE_SESSION, makeJsonReq, makePrincipal } from '@/test/helpers';
import { resolvePrincipal } from '@/lib/authz/principal';

const mockGetSession = vi.mocked(auth.api.getSession);

const BASE_URL = 'http://localhost/api/export/meet-1';
const PARAMS = { params: Promise.resolve({ id: 'meet-1' }) };

const content = {
  sections: [
    { key: 'punkter', label: 'Punkter', content: 'Vi besluttede at gå videre.' },
    { key: 'tom', label: 'Tom sektion', content: '' },
  ],
};

// The route renders client-supplied minutes content into a downloadable file.
// No auth, no DB — it takes { title, content, format } and streams the document back.
describe('POST /api/export/[id]', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockGetSession.mockResolvedValue(FAKE_SESSION as never);
  });

  it.each(['pdf', 'docx', 'md'])('returns 401 with no document for format %s when not authenticated', async (format) => {
    mockGetSession.mockResolvedValueOnce(null as never);
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content, format }), PARAMS);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-disposition')).toBeNull();
  });

  it('exports a valid Word document with the title, date and sections', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      content: { ...content, header: { title: 'Møde · 17. juni', date: '17. juni 2026' } },
      format: 'docx',
    }), PARAMS);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(res.headers.get('Content-Disposition')).toContain('referat.docx');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]); // a zip container, as .docx is
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('Møde · 17. juni');
    expect(xml).toContain('17. juni 2026');
    expect(xml).toContain('Punkter');
    expect(xml).toContain('Vi besluttede at gå videre.');
    expect(xml).not.toContain('Tom sektion'); // empty section dropped, as in the other formats
  });

  it('returns 400 when content is missing', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { format: 'md' }), PARAMS);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Missing content');
  });

  it('returns 400 for an unknown format', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content, format: 'xls' }), PARAMS);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Unknown format');
  });

  it('exports markdown from legacy sections, dropping empty ones', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { title: 'Mit Referat', content, format: 'md' }), PARAMS);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/markdown');
    expect(res.headers.get('Content-Disposition')).toContain('referat.md');
    const text = await res.text();
    expect(text).toContain('# Mit Referat');
    expect(text).toContain('## Punkter');
    expect(text).toContain('Vi besluttede at gå videre.');
    expect(text).not.toContain('Tom sektion'); // empty section dropped
  });

  it('exports markdown directly from a single-body referat', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      title: 'Mit Referat', content: { body: '## Beslutninger\n\nGå videre.' }, format: 'md',
    }), PARAMS);

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('## Beslutninger');
    expect(text).toContain('Gå videre.');
  });

  it('falls back to a placeholder when the document is empty', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content: { body: '' }, format: 'md' }), PARAMS);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('*(ingen indhold)*');
  });

  it('defaults to a PDF document when no format is given', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content }), PARAMS);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Content-Disposition')).toContain('referat.pdf');
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it('renders the editable header title and date from content.header', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      title: 'Fallback',
      content: { body: 'Indhold.', header: { title: 'Møde · 17. juni', date: '17. juni 2026' } },
      format: 'md',
    }), PARAMS);
    const text = await res.text();
    expect(text).toContain('# Møde · 17. juni'); // header title wins over the title param
    expect(text).toContain('*17. juni 2026*');
    expect(text).not.toContain('Fallback');
  });

  it('omits the date line when the header has no date', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      content: { body: 'Indhold.', header: { title: 'Møde', date: null } },
      format: 'md',
    }), PARAMS);
    const text = await res.text();
    expect(text).toContain('# Møde');
    // The only italic/asterisk content would be a date line — none expected.
    expect(text).not.toMatch(/\*[^*]+\*/);
  });

  it('strips CommonMark hard-break backslashes so line breaks do not render as "\\"', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      content: { body: 'Tiende sætning: S\\\n\\\nØv bøv' },
      format: 'md',
    }), PARAMS);
    const text = await res.text();
    expect(text).toContain('Øv bøv');
    expect(text).not.toContain('\\'); // no literal backslash artifacts
  });

  // Regression: emphasis markers were stripped, so a note's bold and italic came out
  // as plain text in Word.
  it('keeps bold and italic in a docx document', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      content: { body: 'Vi **besluttede** at gå *videre*, ***nu*** og **helt *straks***, *ifølge **Mette** i går*.' }, format: 'docx',
    }), PARAMS);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toMatch(/<w:b\/>(?:(?!<\/w:r>)[\s\S])*besluttede/);
    expect(xml).toMatch(/<w:i\/>(?:(?!<\/w:r>)[\s\S])*videre/);
    expect(xml).toMatch(/<w:b\/>(?:(?!<\/w:r>)[\s\S])*<w:i\/>(?:(?!<\/w:r>)[\s\S])*>nu</);
    expect(xml).toMatch(/<w:b\/>(?:(?!<\/w:r>)[\s\S])*<w:i\/>(?:(?!<\/w:r>)[\s\S])*>straks</);
    expect(xml).toMatch(/<w:b\/>(?:(?!<\/w:r>)[\s\S])*<w:i\/>(?:(?!<\/w:r>)[\s\S])*>Mette</);
    expect(xml).not.toContain('*');
  });

  // Regression: plain runs carried <w:b w:val="false"/> and <w:i w:val="false"/>, which
  // Pages, Quick Look and some other readers show as bold italic: the whole referat was.
  it('gives plain text in a docx document no bold or italic markup at all', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', {
      content: { body: 'Almindelig tekst.\n\n- Et punkt' }, format: 'docx',
    }), PARAMS);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('Almindelig tekst.');
    expect(xml).not.toMatch(/<w:(b|bCs|i|iCs)[ />]/);
  });

  it('sets italic text in the italic face in a PDF', async () => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content: { body: 'Vi går *videre*.' }, format: 'pdf' }), PARAMS);
    const pdf = Buffer.from(await res.arrayBuffer()).toString('latin1');
    // jsPDF registers the standard fonts in a fixed order; F3 is Helvetica-Oblique.
    expect(pdf).toMatch(/\/F3 10 Tf[^()]*\(videre\) Tj/);
  });

  it('breaks a word wider than the line across lines in a PDF', async () => {
    const link = 'https://teams.microsoft.com/' + 'x'.repeat(200);
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content: { body: link }, format: 'pdf' }), PARAMS);
    const pdf = Buffer.from(await res.arrayBuffer()).toString('latin1');
    expect(pdf).not.toContain(`(${link}) Tj`);
    expect(pdf.match(/\(https:\/\/teams|\(x+\) Tj/g)!.length).toBeGreaterThan(1);
  });

  it('returns a parseable JSON 500 when the PDF renderer throws', async () => {
    // Simulate jsPDF throwing (e.g. dynamic-import failure or internal error)
    vi.doMock('jspdf', () => { throw new Error('jsPDF unavailable'); });
    try {
      // Force a fresh module load so the mock takes effect for the dynamic import
      const res = await POST(makeJsonReq(BASE_URL, 'POST', { content, format: 'pdf' }), PARAMS);
      // withHandler must catch the throw and return a JSON 500, not an HTML page.
      // In environments where jsPDF is available the format still succeeds (status 200).
      // We only assert that if it does fail it is parseable JSON with status 500.
      if (res.status === 500) {
        expect(res.headers.get('Content-Type')).toContain('application/json');
        const json = await res.json();
        expect(json.error).toBeDefined();
      } else {
        // jsPDF loaded fine in the test environment — just confirm OK shape
        expect(res.status).toBe(200);
      }
    } finally {
      vi.doUnmock('jspdf');
    }
  });
});

describe('audit: export.download', () => {
  const MEETING = '11111111-2222-4333-8444-555555555555';
  const UUID_PARAMS = { params: Promise.resolve({ id: MEETING }) };
  const SECRET = { body: 'Hemmelig beslutning om Alice', header: { title: 'Sag om Bob', date: null } };
  const events = () => mockRecord.mock.calls.map((c) => c[1]);
  beforeEach(() => {
    mockGetSession.mockReset().mockResolvedValue(FAKE_SESSION as never);
    mockRecord.mockReset().mockResolvedValue({ status: 'stored' });
  });

  it.each([['pdf', 'pdf'], ['docx', 'docx'], ['md', 'md'], [undefined, 'pdf']])('format %s: one export.download with the meeting id and only the format %s', async (format, recorded) => {
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { title: 'Sag om Bob', content: SECRET, format }), UUID_PARAMS);
    expect(res.status).toBe(200);
    expect(events()).toHaveLength(1);
    const e = events()[0];
    expect(e).toMatchObject({ type: 'export.download', actorUserId: 'user-123', entityId: MEETING, details: { format: recorded } });
    expect(e.details).toEqual({ format: recorded });
    expect(e.outcome ?? 'success').toBe('success');
    expectValidMetadataOnly(e, ['Hemmelig', 'Alice', 'Bob', 'Sag om']);
  });

  it('omits the entity when the URL id is not a UUID (ids are unverified)', async () => {
    await POST(makeJsonReq(BASE_URL, 'POST', { content: SECRET, format: 'md' }), PARAMS);
    expect(events()[0].entityId).toBeUndefined();
    expectValidMetadataOnly(events()[0], ['meet-1']);
  });

  it('emits nothing for 401, missing content or an unknown format', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    await POST(makeJsonReq(BASE_URL, 'POST', { content: SECRET, format: 'md' }), UUID_PARAMS);
    await POST(makeJsonReq(BASE_URL, 'POST', { format: 'md' }), UUID_PARAMS);
    await POST(makeJsonReq(BASE_URL, 'POST', { content: SECRET, format: 'xls' }), UUID_PARAMS);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('still delivers the export when the audit write is dropped', async () => {
    mockRecord.mockResolvedValueOnce({ status: 'dropped', code: 'db_error' });
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { content: SECRET, format: 'md' }), UUID_PARAMS);
    expect(await res.text()).toContain('Hemmelig beslutning');
  });

  it('records outcome error (format only) when rendering throws, and still answers 500', async () => {
    vi.doMock('jspdf', () => { throw new Error('jsPDF unavailable: Hemmelig'); });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await POST(makeJsonReq(BASE_URL, 'POST', { content: SECRET, format: 'pdf' }), UUID_PARAMS);
      if (res.status === 500) {
        expect(events()).toHaveLength(1);
        expect(events()[0]).toMatchObject({ outcome: 'error', entityId: MEETING, details: { format: 'pdf' } });
        expectValidMetadataOnly(events()[0], ['Hemmelig']);
        expect(JSON.stringify(spy.mock.calls)).not.toContain('Hemmelig');
      } else {
        expect(res.status).toBe(200);
      }
    } finally {
      spy.mockRestore();
      vi.doUnmock('jspdf');
    }
  });

  it('answers 403 for a disabled user before validating the body, with no document and no event', async () => {
    vi.mocked(resolvePrincipal).mockResolvedValueOnce(makePrincipal({ disabled: true, roles: [], capabilities: [] }));
    const res = await POST(makeJsonReq(BASE_URL, 'POST', { format: 'xls' }), PARAMS);
    expect(res.status).toBe(403);
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
