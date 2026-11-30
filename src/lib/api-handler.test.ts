import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { withHandler } from './api-handler';
import { UserFacingError } from './user-facing-error';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('withHandler', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('passes through the handler response on success', async () => {
    const handler = withHandler('test', async () => NextResponse.json({ ok: true }));
    const res = await handler();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('x-request-id')).toBeNull();
  });

  it('forwards arguments to the wrapped handler', async () => {
    const inner = vi.fn(async (_req: string, n: number) => NextResponse.json({ n }));
    const handler = withHandler('test', inner);
    const res = await handler('req', 42);
    expect(inner).toHaveBeenCalledWith('req', 42);
    expect(await res.json()).toEqual({ n: 42 });
  });

  it('returns a JSON 500 and logs only name/status/code, never message, body or cause', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const leak = 'Vi skal tale om sagen om Jensens barn';
    const err = Object.assign(new Error(leak), { name: 'APIError', status: 429, code: 'rate_limit_exceeded', error: { message: leak }, cause: new Error(leak) });
    const res = await withHandler('minutes', async () => {
      throw err;
    })();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toMatch(/^\[minutes\] name=APIError status=429 code=rate_limit_exceeded requestId=[0-9a-f-]{36}$/);
    expect(JSON.stringify(spy.mock.calls)).not.toContain('Jensens');
  });

  it('returns a UserFacingError as its own status and message, and logs it', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new UserFacingError('internal detail', 422, 'Vis dette til brugeren');
    const handler = withHandler('minutes', async () => {
      throw err;
    });

    const res = await handler();

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'Vis dette til brugeren' });
    // Logged content-free like every other error: the internal message never reaches the log.
    expect(String(spy.mock.calls[0][0])).toContain('[minutes] name=UserFacingError');
    expect(JSON.stringify(spy.mock.calls)).not.toContain('internal detail');
    expect(res.headers.get('x-request-id')).toMatch(UUID_RE);
  });

  it('catches synchronous throws too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const handler = withHandler('sync', (() => {
      throw new Error('sync boom');
    }) as () => Response);
    const res = await handler();
    expect(res.status).toBe(500);
  });

  it('echoes a valid x-request-id from the request in the log and response header on errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = '3f2b8c1e-5a47-4d9b-9c3e-0a1b2c3d4e5f';
    const res = await withHandler('r', async (_req: NextRequest) => {
      throw new Error('x');
    })(new NextRequest('http://localhost/api/x', { headers: { 'x-request-id': id } }));
    expect(res.headers.get('x-request-id')).toBe(id);
    expect(String(spy.mock.calls[0][0])).toContain(`requestId=${id}`);
  });

  it.each([
    ['none', [new NextRequest('http://localhost/api/x')]],
    ['an unsafe one', [new NextRequest('http://localhost/api/x', { headers: { 'x-request-id': 'has spaces and prose' } })]],
    ['no request at all', []],
  ])('generates a request id when the request has %s', async (_n, args) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await withHandler('r', async (..._a: unknown[]) => {
      throw new Error('x');
    })(...args);
    expect(res.headers.get('x-request-id')).toMatch(UUID_RE);
  });

  it('answers a ConfigError (invalid security setting) with a Danish 503, never a plain 500, and logs only the class name', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = Object.assign(new Error('ACCESS_SOURCE must be "local" or "rollekatalog"'), { name: 'ConfigError' });
    const res = await withHandler('cfg', async () => {
      throw err;
    })();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Adgangskontrol er midlertidigt utilgængelig', code: 'config_invalid' });
    expect(res.headers.get('x-request-id')).toMatch(UUID_RE);
    expect(String(spy.mock.calls[0][0])).toMatch(/^\[cfg\] name=ConfigError requestId=/);
    expect(JSON.stringify(spy.mock.calls)).not.toContain('ACCESS_SOURCE');
  });
});
