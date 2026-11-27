import { describe, it, expect, vi, beforeEach } from 'vitest';

// The access gate (requireAppAccess) resolves the live principal; a plain
// bruger unless a test says otherwise.
vi.mock('@/lib/authz/principal', async () => ({
  resolvePrincipal: vi.fn(async () => (await import('@/test/helpers')).makePrincipal()),
}));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied: vi.fn() }));

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock('@/lib/auth', () => ({
  auth: { api: { getSession: vi.fn() } },
}));

const mockRecord = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audit/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit/record')>()),
  recordServerEvent: mockRecord,
}));
vi.mock('@/lib/db', () => ({ db: {}, pool: {} }));

const mockCentralDefaultId = vi.hoisted(() => vi.fn());
vi.mock('@/lib/skabeloner/server', () => ({
  getSkabelon: vi.fn(),
  updateSkabelonWithHistory: vi.fn(),
  deleteSkabelon: vi.fn(),
  getCentralDefaultId: mockCentralDefaultId,
}));
const mockListCentral = vi.hoisted(() => vi.fn());
vi.mock('@/lib/skabeloner/resolve', () => ({ listCentralForUser: mockListCentral }));

import { GET, PUT, DELETE } from './route';
import { auth } from '@/lib/auth';
import { getSkabelon, updateSkabelonWithHistory, deleteSkabelon } from '@/lib/skabeloner/server';
import { FAKE_SESSION, makeJsonReq } from '@/test/helpers';

const mockGetSession = vi.mocked(auth.api.getSession);
const mockGetSkabelon = vi.mocked(getSkabelon);
const mockUpdateRaw = vi.mocked(updateSkabelonWithHistory);
// What the service answers: the updated template and the names of the fields that differ from SAMPLE_SKABELON.
const FIELDS = ['name', 'description', 'prompt', 'includeDeltagere', 'includeBeslutningspunkter', 'includeDagsorden', 'includeDato'] as const;
const outcome = (next: Record<string, unknown>) => ({
  skabelon: next,
  changedFields: FIELDS.filter((f) => (SAMPLE_SKABELON as Record<string, unknown>)[f] !== next[f]),
  // The history version the edit wrote; the audit event carries it so the log can look the note up.
  version: 4,
});
const mockUpdateSkabelon = {
  mockReset: () => mockUpdateRaw.mockReset(),
  mockResolvedValueOnce: (v: unknown) => mockUpdateRaw.mockResolvedValueOnce(v === null ? null : (outcome(v as Record<string, unknown>) as never)),
  mockResolvedValue: (v: unknown) => mockUpdateRaw.mockResolvedValue(outcome(v as Record<string, unknown>) as never),
  mockRejectedValueOnce: (e: unknown) => mockUpdateRaw.mockRejectedValueOnce(e),
  mock: mockUpdateRaw.mock,
};
const mockDeleteSkabelon = vi.mocked(deleteSkabelon);

const SK_ID = '11111111-2222-4333-8444-555555555555';
const BASE_URL = `http://localhost/api/skabeloner/${SK_ID}`;
const CTX = { params: Promise.resolve({ id: SK_ID }) };

const SAMPLE_SKABELON = {
  id: SK_ID,
  name: 'Testskabelon',
  description: '',
  prompt: '',
  includeDeltagere: true,
  includeBeslutningspunkter: true,
  includeDagsorden: false,
  includeDato: true,
  isDefault: false,
};

describe('GET /api/skabeloner/[id]', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockGetSession.mockResolvedValue(FAKE_SESSION as never);
    mockGetSkabelon.mockReset();
  });

  it('returns 401 when not authenticated', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    const res = await GET(makeJsonReq(BASE_URL, 'GET'), CTX);
    expect(res.status).toBe(401);
  });

  it('returns 404 when skabelon does not exist', async () => {
    mockGetSkabelon.mockResolvedValueOnce(null as never);
    const res = await GET(makeJsonReq(BASE_URL, 'GET'), CTX);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('Ikke fundet');
  });

  it('returns the skabelon on success', async () => {
    mockGetSkabelon.mockResolvedValueOnce(SAMPLE_SKABELON as never);
    const res = await GET(makeJsonReq(BASE_URL, 'GET'), CTX);
    expect(res.status).toBe(200);
    expect((await res.json()).skabelon).toMatchObject({ id: SK_ID });
  });

  it('returns a parseable JSON 500 when getSkabelon throws', async () => {
    mockGetSkabelon.mockRejectedValueOnce(new Error('DB connection lost'));
    const res = await GET(makeJsonReq(BASE_URL, 'GET'), CTX);
    expect(res.status).toBe(500);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const json = await res.json();
    expect(json.error).toBeDefined();
  });
});

describe('PUT /api/skabeloner/[id]', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockGetSession.mockResolvedValue(FAKE_SESSION as never);
    mockUpdateSkabelon.mockReset();
    mockRecord.mockReset();
    mockRecord.mockResolvedValue({ status: 'stored' });
  });

  it('returns 401 when not authenticated', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny' }), CTX);
    expect(res.status).toBe(401);
  });

  it('returns 400 when name is missing', async () => {
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', {}), CTX);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Navn er påkrævet');
  });

  it('returns 400 when name is blank whitespace', async () => {
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: '   ' }), CTX);
    expect(res.status).toBe(400);
  });

  it('returns 404 when skabelon does not exist', async () => {
    mockUpdateSkabelon.mockResolvedValueOnce(null as never);
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny' }), CTX);
    expect(res.status).toBe(404);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('emits template.update once with the changed field NAMES and whether a note was written, never the note', async () => {
    mockUpdateSkabelon.mockResolvedValueOnce({ ...SAMPLE_SKABELON, name: 'Fortrolig titel', prompt: 'Fortrolig prompt', includeDato: false } as never);
    const NOTE = 'Gjorde tonen mere formel efter mødet med chefen';
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Fortrolig titel', changeNote: `  ${NOTE} ` }), CTX);
    expect(res.status).toBe(200);
    expect(mockUpdateRaw).toHaveBeenCalledWith('user-123', SK_ID, expect.not.objectContaining({ changeNote: expect.anything() }), NOTE);
    expect(mockRecord.mock.calls.map((c) => c[1])).toEqual([
      { type: 'template.update', actorUserId: 'user-123', entityId: SK_ID, details: { changedFields: ['name', 'prompt', 'includeDato'], hasChangeNote: true, version: 4 } },
    ]);
    expect(JSON.stringify(mockRecord.mock.calls)).not.toMatch(/Fortrolig|Testskabelon|formel/);
  });

  it('a blank or invisible-only note is no note; a note without a field change reaches the changelog but emits no event', async () => {
    mockUpdateSkabelon.mockResolvedValue({ ...SAMPLE_SKABELON } as never);
    for (const changeNote of ['', '   ', '\u200b\u200b', null, 'Ingen ændring alligevel']) {
      await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Testskabelon', changeNote }), CTX);
    }
    expect(mockUpdateRaw.mock.calls.map((c) => c[3])).toEqual([null, null, null, null, 'Ingen ændring alligevel']);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-string', 42],
    ['too long', 'x'.repeat(2001)],
    ['a NUL character', 'abc\u0000def'],
    ['a lone surrogate', 'abc\ud800def'],
  ])('answers 400 for a note that is %s, before anything is changed', async (_l, changeNote) => {
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny', changeNote }), CTX);
    expect((await res.json()).code).toBe('change_note_invalid');
    expect(mockUpdateRaw).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('records a failed update as outcome error without field values, and still answers a JSON 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockUpdateSkabelon.mockRejectedValueOnce(new Error('DB error for Fortrolig titel'));
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Fortrolig titel', prompt: 'Fortrolig prompt' }), CTX);
    expect(res.status).toBe(500);
    expect(mockRecord.mock.calls.map((c) => c[1])).toEqual([
      { type: 'template.update', outcome: 'error', actorUserId: 'user-123', entityId: SK_ID, details: { changedFields: [], hasChangeNote: false } },
    ]);
    expect(JSON.stringify(mockRecord.mock.calls)).not.toContain('Fortrolig');
  });

  it('returns the updated skabelon on success', async () => {
    const updated = { ...SAMPLE_SKABELON, name: 'Ny' };
    mockUpdateSkabelon.mockResolvedValueOnce(updated as never);
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny' }), CTX);
    expect(res.status).toBe(200);
    expect((await res.json()).skabelon.name).toBe('Ny');
  });

  it('returns a parseable JSON 500 when updateSkabelon throws', async () => {
    mockUpdateSkabelon.mockRejectedValueOnce(new Error('DB timeout'));
    const res = await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny' }), CTX);
    expect(res.status).toBe(500);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const json = await res.json();
    expect(json.error).toBeDefined();
  });
  it('answers with the effective default flag: false while an available central template is the default, else kept', async () => {
    const CENTRAL_ID = '99999999-2222-4333-8444-555555555555';
    mockCentralDefaultId.mockReset().mockResolvedValue(CENTRAL_ID);
    mockListCentral.mockReset().mockResolvedValueOnce([{ id: CENTRAL_ID, source: 'central', name: 'Dialogmøde', locked: true, version: 3 }]).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const isDefault = async () => {
      mockUpdateSkabelon.mockResolvedValueOnce({ ...SAMPLE_SKABELON, name: 'Ny', isDefault: true });
      return (await (await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny' }), CTX)).json()).skabelon.isDefault;
    };
    expect([await isDefault(), await isDefault(), await isDefault()]).toEqual([false, true, true]);
    // A template that is not the personal default needs no lookup.
    mockListCentral.mockClear();
    mockUpdateSkabelon.mockResolvedValueOnce({ ...SAMPLE_SKABELON, name: 'Ny' });
    await PUT(makeJsonReq(BASE_URL, 'PUT', { name: 'Ny' }), CTX);
    expect(mockListCentral).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/skabeloner/[id]', () => {
  beforeEach(() => {
    mockGetSession.mockReset();
    mockGetSession.mockResolvedValue(FAKE_SESSION as never);
    mockDeleteSkabelon.mockReset();
    mockRecord.mockReset();
    mockRecord.mockResolvedValue({ status: 'stored' });
  });

  it('returns 401 when not authenticated', async () => {
    mockGetSession.mockResolvedValueOnce(null as never);
    const res = await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX);
    expect(res.status).toBe(401);
  });

  it('returns 404 when skabelon does not exist', async () => {
    mockDeleteSkabelon.mockResolvedValueOnce(false as never);
    const res = await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX);
    expect(res.status).toBe(404);
  });

  it('returns ok on success', async () => {
    mockDeleteSkabelon.mockResolvedValueOnce(true as never);
    const res = await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it('emits template.delete once with the id only, and nothing when nothing was deleted', async () => {
    mockDeleteSkabelon.mockResolvedValueOnce(true as never).mockResolvedValueOnce(false as never);
    await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX);
    await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX);
    expect(mockRecord.mock.calls.map((c) => c[1])).toEqual([{ type: 'template.delete', actorUserId: 'user-123', entityId: SK_ID }]);
  });

  it('records a failed delete as outcome error (the id only when it is a uuid, never content) and still answers a JSON 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockDeleteSkabelon.mockRejectedValue(new Error('DB error for Hr. Jensen'));
    expect((await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX)).status).toBe(500);
    await DELETE(makeJsonReq(`${BASE_URL}x`, 'DELETE'), { params: Promise.resolve({ id: 'not-a-uuid' }) });
    expect(mockRecord.mock.calls.map((c) => c[1])).toEqual([
      { type: 'template.delete', outcome: 'error', actorUserId: 'user-123', entityId: SK_ID },
      { type: 'template.delete', outcome: 'error', actorUserId: 'user-123' },
    ]);
    expect(JSON.stringify(mockRecord.mock.calls)).not.toContain('Jensen');
  });

  it('returns a parseable JSON 500 when deleteSkabelon throws', async () => {
    mockDeleteSkabelon.mockRejectedValueOnce(new Error('DB error'));
    const res = await DELETE(makeJsonReq(BASE_URL, 'DELETE'), CTX);
    expect(res.status).toBe(500);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const json = await res.json();
    expect(json.error).toBeDefined();
  });
});
