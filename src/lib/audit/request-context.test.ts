import { afterEach, describe, expect, it, vi } from 'vitest';
import { asHeaderSource, clientIp, requestContext, requestIdOf, safeRequestContext, userAgentOf } from './request-context';

const req = (h: Record<string, string>) => ({ headers: new Headers(h) });
const UUID_SHAPE = /^[0-9a-f-]{36}$/;

afterEach(() => vi.unstubAllEnvs());

describe('clientIp', () => {
  it.each([
    ['203.0.113.5, 10.0.0.1', '203.0.113.5'],
    ['203.0.113.5:4433', '203.0.113.5'],
    ['[2001:db8::1]:443', '2001:db8::1'],
    ['2001:db8::1', '2001:db8::1'],
    ['unknown', null],
    ['Vi skal tale om sagen', null],
  ])('x-forwarded-for %j -> %j', (header, ip) => {
    expect(clientIp(req({ 'x-forwarded-for': header }))).toBe(ip);
  });

  it('trusts only the AUTH_IP_HEADERS list, in order', () => {
    expect(clientIp(req({}))).toBeNull();
    vi.stubEnv('AUTH_IP_HEADERS', 'x-real-ip, X-Forwarded-For');
    expect(clientIp(req({ 'x-real-ip': '198.51.100.2', 'x-forwarded-for': '203.0.113.5' }))).toBe('198.51.100.2');
    vi.stubEnv('AUTH_IP_HEADERS', 'x-real-ip');
    expect(clientIp(req({ 'x-forwarded-for': '203.0.113.5' }))).toBeNull();
  });
});

it('userAgentOf truncates to 255 characters', () => {
  expect(userAgentOf(req({ 'user-agent': 'x'.repeat(400) }))).toHaveLength(255);
  expect(userAgentOf(req({}))).toBeNull();
});

describe('requestIdOf', () => {
  it('honours only a UUID or a 32-digit hex id, so callers cannot plant text in audit rows', () => {
    const uuid = '3f2b8c1e-5a47-4d9b-9c3e-0a1b2c3d4e5f';
    expect(requestIdOf(req({ 'x-request-id': uuid }))).toBe(uuid);
    expect(requestIdOf(req({ 'x-request-id': 'a1b2c3d4e5f60718293a4b5c6d7e8f90' }))).toBe('a1b2c3d4e5f60718293a4b5c6d7e8f90');
    for (const planted of ['abc-123', 'Some_Name.Here-0123456789', 'two words', 'a'.repeat(65)]) {
      expect(requestIdOf(req({ 'x-request-id': planted }))).toMatch(UUID_SHAPE);
    }
  });

  it('generates one when absent, stable per request object', () => {
    const a = req({});
    const first = requestIdOf(a);
    expect(requestIdOf(a)).toBe(first);
    expect(requestIdOf(req({}))).not.toBe(first);
  });
});

it('requestContext bundles the three; safeRequestContext is undefined without a request or with unusable headers', () => {
  const full = req({ 'x-forwarded-for': '203.0.113.5', 'user-agent': 'UA', 'x-request-id': 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
  expect(requestContext(full)).toEqual({ ip: '203.0.113.5', userAgent: 'UA', requestId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90' });
  expect(safeRequestContext(full)).toMatchObject({ ip: '203.0.113.5' });
  expect(safeRequestContext(null)).toBeUndefined();
  expect(safeRequestContext({ headers: { get: () => { throw new Error('boom'); } } })).toBeUndefined();
});

it('asHeaderSource recognises request-like values only', () => {
  expect(asHeaderSource(new Request('http://x.test'))).not.toBeNull();
  for (const v of ['req', null, { headers: {} }]) expect(asHeaderSource(v)).toBeNull();
});
