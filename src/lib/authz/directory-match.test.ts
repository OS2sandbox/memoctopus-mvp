// The SQL against real rows, locks and the unique index is proven in directory-match.pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));

import { matchDirectoryUser } from './directory-match';
import type { ExternalIdentity } from './identity';

const EXT_UUID = '11111111-2222-4333-8444-555555555555';
const TID = '99999999-8888-4777-8666-555555555555';
const D1 = { uuid: 'd1', app_user_id: null };

const identity = (over: Partial<ExternalIdentity> = {}): ExternalIdentity => ({
  userId: 'u1',
  providerId: 'oidc',
  subject: 's',
  claims: { sub: 's', preferred_username: 'ABC123', email: 'a@example.dk', email_verified: true },
  ...over,
});
const claim = (preferred_username: string, extra: object = {}) => identity({ claims: { sub: 's', preferred_username, ...extra } });

/** Responder: candidates for the SELECT ... FOR UPDATE, `own` for "is this user linked already", `released` for the release. */
function db(candidates: Array<Record<string, unknown>>, own: Array<Record<string, unknown>> = [], linked = [{ uuid: 'd1' }], released = [{ uuid: 'x' }]) {
  return makeFakeRunner((sql) => {
    if (sql.includes('FOR UPDATE')) return candidates;
    if (sql.includes('WHERE app_user_id = $1')) return own;
    if (sql.includes('SET app_user_id = NULL')) return released;
    if (sql.startsWith('UPDATE')) return linked;
  });
}
const lookupParam = (calls: ReturnType<typeof db>['calls']) => calls.find((c) => c.sql.includes('FOR UPDATE'))?.params;
const updates = (calls: ReturnType<typeof db>['calls']) => calls.filter((c) => c.sql.startsWith('UPDATE'));

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
  vi.stubEnv('DIRECTORY_USERID_CLAIM', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('mode', () => {
  it('is a no-op outside rollekatalog mode (local: links are never inferred from claims)', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'local');
    const { runner, calls } = db([D1]);
    expect(await matchDirectoryUser(identity(), 'email', runner)).toEqual({ status: 'skipped' });
    vi.stubEnv('ACCESS_SOURCE', 'rolekatalog');
    await expect(matchDirectoryUser(identity(), 'userid-claim', runner)).rejects.toMatchObject({ name: 'ConfigError' });
    expect(calls).toHaveLength(0);
  });

  it('claims mode links only once the organisation-only sync is configured (URL and ORG key; the READ key is not needed)', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('ROLLEKATALOG_URL', '');
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    const off = db([D1]);
    expect(await matchDirectoryUser(identity(), 'email', off.runner)).toEqual({ status: 'skipped' });
    expect(off.calls).toHaveLength(0);
    vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
    const on = db([D1]);
    expect(await matchDirectoryUser(identity(), 'email', on.runner)).toEqual({ status: 'linked', directoryUserUuid: 'd1' });
    // An unusable URL stops the sync, not the linking to what is already synced (the own-unit rule applies too).
    vi.stubEnv('ROLLEKATALOG_URL', 'http://rk.example.dk');
    expect(await matchDirectoryUser(identity(), 'email', db([D1]).runner)).toEqual({ status: 'linked', directoryUserUuid: 'd1' });
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', '');
    expect(await matchDirectoryUser(identity(), 'email', off.runner)).toEqual({ status: 'skipped' });
  });

  it('claims mode moves a stale claims row (from logins before the first sync) to the Rollekatalog entry', async () => {
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    vi.stubEnv('ROLLEKATALOG_URL', 'https://rk.example.dk');
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', 'org-key');
    const { runner, calls } = db([D1], [{ uuid: 'c1', source: 'claims', disabled: false }]);
    expect(await matchDirectoryUser(identity(), 'email', runner)).toEqual({ status: 'linked', directoryUserUuid: 'd1' });
    expect(updates(calls).map((c) => c.params[0])).toEqual(['c1', 'u1']);
  });

  it.each(['userid-claim', 'extuuid-claim', 'email'] as const)('refuses the self-asserted credential provider in %s mode', async (mode) => {
    const { runner, calls } = db([D1]);
    expect((await matchDirectoryUser(identity({ providerId: 'credential' }), mode, runner)).status).toBe('refused');
    expect(calls).toHaveLength(0);
  });
});

describe('lookups', () => {
  it('userid-claim matches the configured claim against enabled rollekatalog rows, in a transaction', async () => {
    const { runner, calls } = db([D1]);
    expect(await matchDirectoryUser(identity(), 'userid-claim', runner)).toEqual({ status: 'linked', directoryUserUuid: 'd1' });
    expect(lookupParam(calls)).toEqual(['ABC123']);
    expect(calls[0].sql).toBe('BEGIN');
    expect(calls.at(-1)!.sql).toBe('COMMIT');
    vi.stubEnv('DIRECTORY_USERID_CLAIM', 'upn');
    const upn = db([]);
    await matchDirectoryUser(identity({ claims: { sub: 's', upn: 'ABC123@kommune.dk' } }), 'userid-claim', upn.runner);
    expect(lookupParam(upn.calls)).toEqual(['ABC123@kommune.dk']); // no transform: untouched
  });

  it('strip-upn-domain keeps the name of a UPN at the configured domain (any case)', async () => {
    vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'strip-upn-domain');
    vi.stubEnv('DIRECTORY_USERID_DOMAIN', 'Kommune.DK');
    const { runner, calls } = db([D1]);
    expect((await matchDirectoryUser(claim('Abc123@KOMMUNE.DK'), 'userid-claim', runner)).status).toBe('linked');
    expect(lookupParam(calls)).toEqual(['Abc123']);
    const email = db([D1]); // the transform never applies to email matching
    await matchDirectoryUser(identity(), 'email', email.runner);
    expect(lookupParam(email.calls)).toEqual(['a@example.dk']);
  });

  it.each([
    ['another domain', 'abc123@evil.com'],
    ['a lookalike suffix', 'abc123@evilkommune.dk'],
    ['a lookalike host', 'abc123@kommune.dk.evil.com'],
    ['a subdomain', 'abc123@sub.kommune.dk'],
    ['a guest #EXT# UPN', 'abc123_kommune.dk#EXT#@kommune.dk'],
    ['two @', 'abc123@evil.com@kommune.dk'],
    ['a leading @', '@kommune.dk'],
    ['no domain', 'abc123'],
  ])('strip-upn-domain does not match %s (no query at all)', async (_n, value) => {
    vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'strip-upn-domain');
    vi.stubEnv('DIRECTORY_USERID_DOMAIN', 'kommune.dk');
    const { runner, calls } = db([D1]);
    expect((await matchDirectoryUser(claim(value), 'userid-claim', runner)).status).toBe('no_match');
    expect(calls).toHaveLength(0);
  });

  it('a blank DIRECTORY_USERID_DOMAIN matches nothing and warns at most once, with a code only', async () => {
    vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'strip-upn-domain');
    vi.stubEnv('DIRECTORY_USERID_DOMAIN', '  ');
    for (let i = 0; i < 2; i++) expect((await matchDirectoryUser(claim('abc123@kommune.dk'), 'userid-claim', db([D1]).runner)).status).toBe('no_match');
    const lines = vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('userid_domain_missing'));
    expect(lines.length).toBeLessThanOrEqual(1);
    expect(lines.join('')).not.toContain('abc123');
  });

  it('extuuid-claim needs a uuid-shaped claim; email needs email_verified === true', async () => {
    const ok = db([D1]);
    expect((await matchDirectoryUser(claim(EXT_UUID), 'extuuid-claim', ok.runner)).status).toBe('linked');
    expect(lookupParam(ok.calls)).toEqual([EXT_UUID]);
    for (const [id, mode, status] of [
      [identity(), 'extuuid-claim', 'no_match'],
      [identity({ claims: { sub: 's' } }), 'userid-claim', 'no_match'],
      [identity({ claims: { sub: 's', email: 'a@example.dk', email_verified: false } }), 'email', 'refused'],
      [identity({ claims: { sub: 's', email: 'a@example.dk' } }), 'email', 'refused'],
    ] as const) {
      const { runner, calls } = db([D1]);
      expect((await matchDirectoryUser(id, mode, runner)).status).toBe(status);
      expect(calls).toHaveLength(0);
    }
    expect((await matchDirectoryUser(identity(), 'email', db([D1]).runner)).status).toBe('linked');
  });
});

describe('Microsoft logins need a pinned single tenant and a matching tid', () => {
  const tenants: Array<[string, boolean]> = [['', false], ['common', false], ['ORGANIZATIONS', false], ['consumers', false], [TID, true], [TID.toUpperCase(), true]];
  const tids: Array<[string | undefined, boolean]> = [[undefined, false], ['00000000-0000-4000-8000-000000000000', false], [TID, true], [TID.toUpperCase(), true]];
  const cases = tenants.flatMap(([tenant, a]) => tids.map(([tid, b]) => [tenant, tid, a && b] as const));
  const ms = (tid?: string, preferred_username = 'ABC123') =>
    identity({ providerId: 'microsoft', claims: { sub: 's', preferred_username, email: 'a@example.dk', email_verified: true, ...(tid ? { tid } : {}) } });

  it.each(cases)('tenant "%s" x tid %s => links: %s', async (tenant, tid, links) => {
    vi.stubEnv('MICROSOFT_TENANT_ID', tenant);
    for (const mode of ['userid-claim', 'email'] as const) {
      const { runner, calls } = db([D1]);
      const res = await matchDirectoryUser(ms(tid), mode, runner);
      expect(res.status).toBe(links ? 'linked' : 'refused');
      if (!links) expect(calls).toHaveLength(0);
    }
  });

  it('a proven tenant still gets the transform, and ambiguity stays ambiguous; generic OIDC is not restricted', async () => {
    vi.stubEnv('MICROSOFT_TENANT_ID', TID);
    vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'strip-upn-domain');
    vi.stubEnv('DIRECTORY_USERID_DOMAIN', 'kommune.dk');
    const { runner, calls } = db([D1]);
    expect((await matchDirectoryUser(ms(TID, 'alice@kommune.dk'), 'userid-claim', runner)).status).toBe('linked');
    expect(lookupParam(calls)).toEqual(['alice']);
    expect((await matchDirectoryUser(ms(TID, 'alice@kommune.dk'), 'userid-claim', db([D1, { uuid: 'd2', app_user_id: null }]).runner)).status).toBe('ambiguous');
    vi.stubEnv('MICROSOFT_TENANT_ID', '');
    expect((await matchDirectoryUser(identity({ claims: { sub: 's', email: 'a@example.dk', email_verified: true, tid: TID } }), 'email', db([D1]).runner)).status).toBe('linked');
  });

  it('warns ONCE per process when the tenant is not pinned (a domain name included), with a code and no values', async () => {
    vi.resetModules();
    vi.doMock('@/lib/db', () => ({ pool: {} }));
    const fresh = await import('./directory-match');
    const warn = vi.mocked(console.warn);
    warn.mockClear();
    vi.stubEnv('MICROSOFT_TENANT_ID', TID); // a pinned-tenant mismatch is quiet
    await fresh.matchDirectoryUser(ms('00000000-0000-4000-8000-000000000000'), 'userid-claim', db([D1]).runner);
    expect(warn).not.toHaveBeenCalled();
    const id = identity({ providerId: 'microsoft', userId: 'user-secret-id', claims: { sub: 'sub-secret', preferred_username: 'ABC123@secret.example', tid: TID } });
    for (const tenant of ['common', 'kommune.onmicrosoft.com', 'common']) {
      vi.stubEnv('MICROSOFT_TENANT_ID', tenant);
      const { runner, calls } = db([D1]);
      expect((await fresh.matchDirectoryUser(id, 'userid-claim', runner)).status).toBe('refused');
      expect(calls).toHaveLength(0);
    }
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged.split('microsoft_tenant_not_pinned')).toHaveLength(2);
    for (const secret of ['user-secret-id', 'sub-secret', 'ABC123', 'secret.example', TID, 'onmicrosoft']) expect(logged).not.toContain(secret);
    vi.doUnmock('@/lib/db');
  });
});

describe('links', () => {
  it('is idempotent for this user and never ambiguous-picks', async () => {
    const same = db([{ uuid: 'd1', app_user_id: 'u1' }]);
    expect((await matchDirectoryUser(identity(), 'userid-claim', same.runner)).status).toBe('already_linked');
    const two = db([D1, { uuid: 'd2', app_user_id: null }], [{ uuid: 'old-local', source: 'local' }]);
    expect((await matchDirectoryUser(identity(), 'userid-claim', two.runner)).status).toBe('ambiguous');
    expect(await matchDirectoryUser(identity(), 'userid-claim', db([]).runner)).toEqual({ status: 'no_match' });
    expect(updates(same.calls).concat(updates(two.calls))).toHaveLength(0);
  });

  it.each([
    ['the target belongs to another app user', [{ uuid: 'd1', app_user_id: 'someone-else' }], []],
    ['the own row may not be released (the guarded update finds nothing)', [D1], [{ uuid: 'other-rk' }]],
  ])('is a conflict and links nothing when %s', async (_n, candidates, own) => {
    const { runner, calls } = db(candidates, own, undefined, []);
    expect((await matchDirectoryUser(identity(), 'userid-claim', runner)).status).toBe('conflict');
    expect(updates(calls).some((c) => c.sql.includes('SET app_user_id = $1'))).toBe(false);
  });

  it.each([
    ['a local row', { uuid: 'old', source: 'local', disabled: false }],
    ['a leftover claims row', { uuid: 'old', source: 'claims', disabled: false }],
    ['a DISABLED rollekatalog row (person re-created)', { uuid: 'old', source: 'rollekatalog', disabled: true }],
  ])('moves a stale link from %s: release first, then link, in ONE transaction', async (_n, own) => {
    const { runner, calls } = db([D1], [own]);
    expect(await matchDirectoryUser(identity(), 'userid-claim', runner)).toEqual({ status: 'linked', directoryUserUuid: 'd1' });
    expect(calls.every((c) => c.tx)).toBe(true);
    expect(updates(calls).map((c) => c.params)).toEqual([['old', 'u1'], ['u1', 'd1']]);
    // A concurrent login that moved or re-enabled the row makes the guarded release a no-op => conflict.
    const raced = db([D1], [own], [{ uuid: 'd1' }], []);
    expect((await matchDirectoryUser(identity(), 'userid-claim', raced.runner)).status).toBe('conflict');
    expect(raced.calls.some((c) => c.sql.includes('SET app_user_id = $1'))).toBe(false);
  });

  it('a link the guarded update cannot make, or a unique violation, is a conflict logged by code only', async () => {
    expect((await matchDirectoryUser(identity(), 'userid-claim', db([D1], [], []).runner)).status).toBe('conflict');
    const { runner, calls } = makeFakeRunner((sql) => {
      if (sql.includes('FOR UPDATE')) return [D1];
      if (sql.includes('WHERE app_user_id = $1')) return [{ uuid: 'old', source: 'local' }];
      if (sql.includes('SET app_user_id = NULL')) return [{ uuid: 'old' }];
      if (sql.includes('SET app_user_id = $1')) throw Object.assign(new Error('dup key ABC123'), { code: '23505' });
    });
    expect((await matchDirectoryUser(identity(), 'userid-claim', runner)).status).toBe('conflict');
    expect(calls.at(-1)!.sql).toBe('ROLLBACK'); // the release is rolled back too
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
    expect(logged).not.toContain('ABC123');
    expect(logged).not.toContain('u1');
  });

  it('propagates other database errors to the caller', async () => {
    const { runner } = makeFakeRunner(() => {
      throw new Error('boom');
    });
    await expect(matchDirectoryUser(identity(), 'userid-claim', runner)).rejects.toThrow('boom');
  });
});
