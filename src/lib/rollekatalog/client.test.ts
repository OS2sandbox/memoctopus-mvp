import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRollekatalogClient, type ClientOptions } from './client';
import { RollekatalogError, errorCodeOf } from './errors';
import { startMockRollekatalog, type MockRollekatalog } from './mock-server';

let mock: MockRollekatalog;
beforeAll(async () => {
  mock = await startMockRollekatalog();
});
afterAll(() => mock.close());
beforeEach(() => {
  mock.resetData();
  mock.setFaults([]);
  mock.clearRequests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const client = (extra: ClientOptions = {}) =>
  createRollekatalogClient({ baseUrl: mock.url, readKey: mock.readKey, orgKey: mock.orgKey, sleep: async () => {}, ...extra });
const answer = (body: string | ReadableStream<Uint8Array>, status = 200) => vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(body, { status }));
const asFetch = (f: unknown) => f as typeof fetch;
async function failure(p: Promise<unknown>): Promise<RollekatalogError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(RollekatalogError);
  return e as RollekatalogError;
}
const assignmentsCode = async (extra: ClientOptions) => (await failure(client(extra).getRoleAssignments())).code;

describe('requests', () => {
  it('organisation with the ORG key, assignments with the READ key, the IT system and the optional domain: GET only', async () => {
    expect((await client().getOrganisation()).users).toHaveLength(9);
    expect((await client({ domain: 'Administrativt' }).getRoleAssignments()).rows).toHaveLength(10);
    await client().getRoleAssignments();
    expect(mock.requests).toEqual([
      { method: 'GET', path: '/api/organisation/v3', query: '', keyRole: 'org', status: 200 },
      { method: 'GET', path: '/api/read/itsystem/roleAssignmentsWithContraints/os2taletiltekst', query: 'domain=Administrativt', keyRole: 'read', status: 200 },
      { method: 'GET', path: '/api/read/itsystem/roleAssignmentsWithContraints/os2taletiltekst', query: '', keyRole: 'read', status: 200 },
    ]);
  });

  it('reads URL, keys and IT system from the environment at call time', async () => {
    vi.stubEnv('ROLLEKATALOG_URL', mock.url);
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', mock.readKey);
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', mock.orgKey);
    expect((await createRollekatalogClient().getOrganisation()).users).toHaveLength(9);
    expect((await createRollekatalogClient().getRoleAssignments()).rows.length).toBeGreaterThan(0);
  });

  it('sends the key in the ApiKey header only (never Authorization, never the URL), and follows no redirect', async () => {
    const f = answer('[]');
    await client({ fetch: asFetch(f), baseUrl: 'https://rk.example.dk/' }).getRoleAssignments();
    const [url, init] = f.mock.calls[0];
    expect(String(url)).toBe('https://rk.example.dk/api/read/itsystem/roleAssignmentsWithContraints/os2taletiltekst');
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { ApiKey: mock.readKey } });
    expect(Object.keys(init!.headers as object).map((k) => k.toLowerCase())).not.toContain('authorization');
  });

  it('the role catalogue: READ key, configured paths, none skips a list without a request, whitelisted output', async () => {
    const c = await client().getRoleCatalogue();
    expect([c.roles.entries.length, c.groups.entries.map((e) => e.identifier)]).toEqual([4, ['11', '12']]);
    expect(JSON.stringify(c)).not.toMatch(/Sagssystem|itSystemName|description/);
    mock.clearRequests();
    const plain = await client({ rolesPath: '/api/read/userroles', roleGroupsPath: null }).getRoleCatalogue();
    expect([plain.roles.entries.map((e) => e.identifier), plain.groups.entries, plain.read]).toEqual([['101', '102', '103', '104'], [], { roles: true, groups: false }]);
    expect(mock.requests.map((r) => `${r.path}:${r.keyRole}`)).toEqual(['/api/read/userroles:read']);
  });
});

describe('failures are short codes', () => {
  it.each([
    ['an unknown key (401)', { orgKey: 'wrong' }, 'getOrganisation', 'unauthorized'],
    ['the READ key on organisation (403)', { orgKey: 'READ' }, 'getOrganisation', 'forbidden'],
    ['the ORG key on the read API (403)', { readKey: 'ORG' }, 'getRoleAssignments', 'forbidden'],
    ['the ORG key on the catalogue (403)', { readKey: 'ORG' }, 'getRoleCatalogue', 'forbidden'],
    ['an unknown IT system (404, body [])', { itSystemId: 'other' }, 'getRoleAssignments', 'not_found'],
    ['an unknown domain (404)', { domain: 'Nope' }, 'getRoleAssignments', 'not_found'],
  ] as const)('%s, not retried', async (_l, over, call, code) => {
    const keys = { READ: mock.readKey, ORG: mock.orgKey } as Record<string, string>;
    const opts = Object.fromEntries(Object.entries(over).map(([k, v]) => [k, keys[v] ?? v]));
    expect((await failure(client(opts)[call]())).code).toBe(code);
    expect(mock.requests).toHaveLength(1);
  });

  it('not_configured without a key, insecure_url for remote http, both without a request', async () => {
    const f = vi.fn();
    expect((await failure(client({ orgKey: null, fetch: asFetch(f) }).getOrganisation())).code).toBe('not_configured');
    expect((await failure(client({ readKey: null, fetch: asFetch(f) }).getRoleCatalogue())).code).toBe('not_configured');
    expect(await assignmentsCode({ baseUrl: 'http://rk.example.dk', fetch: asFetch(f) })).toBe('insecure_url');
    expect(await assignmentsCode({ baseUrl: 'nope' })).toBe('not_configured');
    expect(f).not.toHaveBeenCalled();
  });

  it('other 4xx and a redirect are invalid_response, with one request', async () => {
    for (const status of [400, 302]) {
      const f = answer('', status);
      expect(await failure(client({ fetch: asFetch(f) }).getRoleAssignments())).toMatchObject({ code: 'invalid_response', httpStatus: status });
      expect(f).toHaveBeenCalledTimes(1);
    }
  });

  it('invalid JSON, an empty body, a wrong shape and too many bad rows are invalid_response; a few bad rows are dropped', async () => {
    expect(await assignmentsCode({ fetch: asFetch(answer('')) })).toBe('invalid_response');
    mock.setFaults([{ match: '/api/read/', invalidJson: true }]);
    expect(await assignmentsCode({})).toBe('invalid_response');
    expect(mock.requests).toHaveLength(1);
    mock.setFaults([]);
    mock.setData({ roleAssignments: { not: 'an array' } as unknown as unknown[] });
    expect(await assignmentsCode({})).toBe('invalid_response');
    mock.setData({ roleAssignments: [{ assignments: [{}] }] });
    expect(await client().getRoleAssignments()).toMatchObject({ rows: [{ assignments: [] }], skipped: 1 });
    mock.setData({ roleAssignments: ['a', 'b', 'c', 'd'] });
    expect(await assignmentsCode({})).toBe('invalid_response');
  });

  it('caps the body by Content-Length and while reading a chunked body (too_large)', async () => {
    mock.setFaults([{ match: '/api/read/', oversize: { bytes: 5000 } }]);
    expect(await assignmentsCode({ maxBytes: 4096 })).toBe('too_large');
    mock.setFaults([{ match: '/api/read/', oversize: { bytes: 100_000, chunked: true } }]);
    expect(await assignmentsCode({ maxBytes: 4096 })).toBe('too_large');
  });
});

describe('retries and timeouts', () => {
  it('retries 5xx and 429 with exponential backoff, at most twice whatever is asked', async () => {
    mock.setFaults([{ match: '/api/read/', status: 503, times: 1 }, { match: '/api/read/', status: 429, times: 1 }]);
    const sleeps: number[] = [];
    expect((await client({ sleep: async (ms) => void sleeps.push(ms), backoffMs: 10 }).getRoleAssignments()).rows).toHaveLength(10);
    expect([mock.requests.map((r) => r.status), sleeps]).toEqual([[503, 429, 200], [10, 20]]);
    mock.clearRequests();
    mock.setFaults([{ match: '/api/read/', status: 500 }]);
    expect(await failure(client({ retries: 10 }).getRoleAssignments())).toMatchObject({ code: 'server_error', httpStatus: 500 });
    expect(mock.requests).toHaveLength(3);
  });

  it('retries a network failure and then reports network without the cause', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('fetch failed: getaddrinfo ENOTFOUND secret-host.internal');
    });
    const err = await failure(client({ fetch: asFetch(f) }).getRoleAssignments());
    expect([err.code, f.mock.calls.length, err.cause]).toEqual(['network', 3, undefined]);
    expect(err.message).not.toContain('secret-host');
    const dead = await startMockRollekatalog();
    await dead.close();
    expect(await assignmentsCode({ baseUrl: dead.url, retries: 0 })).toBe('network');
  });

  it('a timeout, headers or a stalled body, is never retried', async () => {
    const hang = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))));
    expect((await failure(client({ fetch: asFetch(hang), timeoutMs: 50 }).getOrganisation())).code).toBe('timeout');
    expect(hang).toHaveBeenCalledTimes(1);
    const stall = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('[{"'));
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200 });
    });
    expect((await failure(client({ fetch: asFetch(stall), timeoutMs: 50 }).getRoleAssignments())).code).toBe('timeout');
    expect(stall).toHaveBeenCalledTimes(1);
    mock.setFaults([{ match: '/api/read/', delayMs: 300 }]);
    expect(await assignmentsCode({ timeoutMs: 50 })).toBe('timeout');
  });
});

describe('secrets hygiene', () => {
  const SECRET = 'SUPER-SECRET-KEY-9f8e7d';

  it('keeps keys and data out of error text, serialised errors and the console on every failure path', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const respond = (body: string, status = 200) => asFetch(async () => new Response(body, { status }));
    const fourBad = JSON.stringify({ users: Array(4).fill({ uuid: SECRET }), orgUnits: [] });
    const failing: Array<[string, ClientOptions]> = [
      ['401', { fetch: respond('', 401) }],
      ['5xx', { fetch: respond('', 502) }],
      ['network', { fetch: asFetch(async () => { throw new TypeError(`fetch failed with ApiKey ${SECRET}`); }) }],
      ['json', { fetch: respond(`not json ${SECRET}`) }],
      ['schema', { fetch: respond(fourBad) }],
      ['too_large', { maxBytes: 1024, fetch: respond('x'.repeat(2048)) }],
      ['catalogue 500', { retries: 0 }],
    ];
    mock.setFaults([{ match: '/api/read/userroles', status: 500 }]);
    for (const [label, extra] of failing) {
      const c = client({ orgKey: SECRET, readKey: label === 'catalogue 500' ? mock.readKey : SECRET, ...extra });
      const err = await failure(label === 'catalogue 500' ? c.getRoleCatalogue() : c.getOrganisation());
      const text = `${err.message} ${err.stack ?? ''} ${JSON.stringify(err)} ${String(err)} ${errorCodeOf(err)}`;
      for (const secret of [SECRET, mock.readKey, mock.url]) expect(text, label).not.toContain(secret);
    }
    await client().getOrganisation();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(errorCodeOf(new Error('x'))).toBe('unexpected');
  });
});
