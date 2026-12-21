import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const TENANT = '11111111-2222-3333-4444-555555555555';
const SECRET = 'the-client-secret';
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`;

let fetchMock: ReturnType<typeof vi.fn>;
// The token cache is module state, so every test gets a fresh module.
let getAppAccessToken: typeof import('./app-token').getAppAccessToken;

function tokenResponse(token: string, expiresIn = 3600) {
  return new Response(JSON.stringify({ token_type: 'Bearer', access_token: token, expires_in: expiresIn }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  process.env.MICROSOFT_CLIENT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  process.env.MICROSOFT_CLIENT_SECRET = SECRET;
  process.env.MICROSOFT_TENANT_ID = TENANT;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.resetModules();
  ({ getAppAccessToken } = await import('./app-token'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.MICROSOFT_CLIENT_ID;
  delete process.env.MICROSOFT_CLIENT_SECRET;
  delete process.env.MICROSOFT_TENANT_ID;
});

describe('getAppAccessToken', () => {
  it('asks Entra for a client-credentials token for Graph', async () => {
    fetchMock.mockResolvedValue(tokenResponse('app-1'));

    await expect(getAppAccessToken()).resolves.toBe('app-1');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      client_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      client_secret: SECRET,
      grant_type: 'client_credentials',
      scope: 'https://graph.microsoft.com/.default',
    });
  });

  it('makes one token request for concurrent callers', async () => {
    const d = deferred<Response>();
    fetchMock.mockReturnValue(d.promise);

    const calls = [getAppAccessToken(), getAppAccessToken(), getAppAccessToken()];
    d.resolve(tokenResponse('app-1'));

    expect(await Promise.all(calls)).toEqual(['app-1', 'app-1', 'app-1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the token until five minutes before it expires, then fetches a new one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-27T10:00:00Z'));
    fetchMock.mockResolvedValueOnce(tokenResponse('app-1', 3600)).mockResolvedValueOnce(tokenResponse('app-2'));

    await getAppAccessToken();
    vi.setSystemTime(new Date('2026-11-27T10:54:59Z'));
    await expect(getAppAccessToken()).resolves.toBe('app-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-11-27T10:55:00Z'));
    await expect(getAppAccessToken()).resolves.toBe('app-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches anew on forceRefresh, even with a token still cached', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse('app-1')).mockResolvedValueOnce(tokenResponse('app-2'));

    await getAppAccessToken();
    await expect(getAppAccessToken({ forceRefresh: true })).resolves.toBe('app-2');
    await expect(getAppAccessToken()).resolves.toBe('app-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a 503', () => new Response('busy', { status: 503 })],
    ['a 429', () => new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } })],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
    ['a timeout', () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))],
  ])('reads %s as the transient GraphError', async (_name, reply) => {
    fetchMock.mockImplementation(reply);
    const err = await getAppAccessToken().catch((e) => e);
    expect(err).toMatchObject({ name: 'GraphError', code: 'unavailable', retryable: true });
  });

  it('carries Retry-After off a throttled token request', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 429, headers: { 'Retry-After': '7' } }));
    await expect(getAppAccessToken()).rejects.toMatchObject({ retryAfterMs: 7_000 });
  });

  it('names an invalid_client refusal (an expired secret) without the secret', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'invalid_client',
          error_description: `AADSTS7000222: The provided client secret keys are expired. ${SECRET}`,
          error_codes: [7000222],
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const err = await getAppAccessToken().catch((e) => e);

    expect(err).toMatchObject({ name: 'GraphError', code: 'http', status: 401, retryable: false });
    expect(err.message).toContain('invalid_client');
    expect(err.message).toContain('AADSTS7000222');
    expect(err.message).not.toContain(SECRET);
  });

  it('remembers no failure: the next call asks again', async () => {
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 })).mockResolvedValueOnce(tokenResponse('app-1'));

    await expect(getAppAccessToken()).rejects.toMatchObject({ code: 'unavailable' });
    await expect(getAppAccessToken()).resolves.toBe('app-1');
  });

  it('refuses, without asking Entra, while Microsoft sign-in is not configured', async () => {
    delete process.env.MICROSOFT_CLIENT_SECRET;
    await expect(getAppAccessToken()).rejects.toMatchObject({ code: 'disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
