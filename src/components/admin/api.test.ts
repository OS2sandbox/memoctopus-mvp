import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiRequest } from './api';

afterEach(() => vi.unstubAllGlobals());
const respond = (body: unknown, status: number) =>
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status }))));

describe('apiRequest', () => {
  it('keeps the Danish message, code and currentVersion of a typed error', async () => {
    respond({ error: 'x', code: 'version_conflict', currentVersion: 4 }, 409);
    expect(await apiRequest('/x')).toEqual({ ok: false, status: 409, message: 'x', code: 'version_conflict', currentVersion: 4 });
  });

  it('replaces untyped (English) server text with a Danish fallback', async () => {
    respond({ error: 'Forbidden' }, 403);
    expect(await apiRequest('/x')).toEqual({ ok: false, status: 403, message: 'Du har ikke adgang til denne handling.' });
  });

  it('turns a network failure into a Danish message', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('down'))));
    expect(await apiRequest('/x')).toMatchObject({ ok: false, status: 0, message: 'Netværksfejl. Prøv igen.' });
  });
});
