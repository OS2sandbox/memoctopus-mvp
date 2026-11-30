import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ poolQuery: vi.fn() }));
vi.mock('@/lib/db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'leftJoin', 'where', 'limit']) chain[m] = () => chain;
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve);
  return { db: { select: () => chain }, pool: { query: h.poolQuery, connect: vi.fn() } };
});

import { __resetAuthzDeniedThrottle, DENIAL_LIMIT_PER_MINUTE, recordAuthzDenied } from './authz-denied';

const UNIT_ID = '33333333-3333-4333-8333-333333333333';
/** Insert parameters of the n-th write. */
const values = (n = 0) => h.poolQuery.mock.calls.at(n)![1] as unknown[];
const detailsOf = (n: number) => values(n).find((v) => typeof v === 'string' && v.startsWith('{'));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  __resetAuthzDeniedThrottle();
  h.poolQuery.mockReset().mockResolvedValue({ rows: [{ id: '1', occurred_at: new Date() }], rowCount: 1 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('recordAuthzDenied (best-effort)', () => {
  it('records a denial with outcome denied, the entity when it is a uuid, and the request ip and user agent', async () => {
    const req = { headers: new Headers({ 'x-forwarded-for': '203.0.113.9', 'user-agent': 'Probe/2' }) };
    await recordAuthzDenied({ actorUserId: 'u1', required: 'template.manage', reason: 'out_of_scope', entityType: 'org_unit', entityId: UNIT_ID, req });
    expect(String(h.poolQuery.mock.calls[0][0])).toContain('INSERT INTO public.audit_events');
    expect(values()).toEqual(expect.arrayContaining(['authz.denied', 'denied', 'u1', 'org_unit', UNIT_ID, '203.0.113.9', 'Probe/2']));
    expect(detailsOf(0)).toBe(JSON.stringify({ required: 'template.manage', reason: 'out_of_scope' }));
  });

  it('keeps the denial when the entity or the codes are unusable: drops the entity, replaces prose by a code', async () => {
    await recordAuthzDenied({ actorUserId: 'u1', required: 'Vi skal tale om sagen', reason: 'x', entityType: 'org_unit', entityId: 'x1' });
    expect(values()).not.toContain('x1');
    expect(values()).not.toContain('org_unit');
    expect(detailsOf(0)).toBe(JSON.stringify({ required: 'invalid', reason: 'x' }));
  });

  it('never throws or rejects, even when the database is down', async () => {
    h.poolQuery.mockRejectedValue(new Error('down'));
    await expect(recordAuthzDenied({ actorUserId: null, required: 'login', reason: 'disabled' })).resolves.toBeUndefined();
  });
});

describe('throttle (a probing script cannot fill the log)', () => {
  const deny = (over: Record<string, unknown> = {}) =>
    recordAuthzDenied({ actorUserId: 'u1', required: 'teams.meeting_owner', reason: 'not_owner', entityType: 'meeting', entityId: UNIT_ID, ...over });

  it('stores the first denials of a minute one by one, then counts the rest into ONE summary row', async () => {
    for (let i = 0; i < DENIAL_LIMIT_PER_MINUTE + 25; i++) await deny();
    expect(h.poolQuery).toHaveBeenCalledTimes(DENIAL_LIMIT_PER_MINUTE);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.poolQuery).toHaveBeenCalledTimes(DENIAL_LIMIT_PER_MINUTE + 1);
    expect(detailsOf(-1)).toBe(JSON.stringify({ required: 'teams.meeting_owner', reason: 'burst_summary', droppedCount: 25 }));
    expect(values(-1)).toContain('u1');
  });

  it('keeps people and guards apart, and a quiet person is never summarised', async () => {
    for (let i = 0; i < DENIAL_LIMIT_PER_MINUTE; i++) await deny();
    await deny({ actorUserId: 'u2' });
    await deny({ required: 'access.manage', reason: 'missing_capability' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.poolQuery).toHaveBeenCalledTimes(DENIAL_LIMIT_PER_MINUTE + 2);
  });
});
