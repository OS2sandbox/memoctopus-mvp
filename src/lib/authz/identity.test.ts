// The upsert and its ownership rule are proven against Postgres in identity.pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));

import { CLAIM_WHITELIST, captureExternalIdentity, captureIdentityFromAttributes, decodeJwtPayload, pickClaims } from './identity';

const jwt = (payload: unknown) => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'RS256' })}.${enc(payload)}.signature`;
};
const inserted = (sql: string) => (sql.includes('INSERT INTO public.external_identities') ? [{ id: 'x' }] : []);

beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('decodeJwtPayload / pickClaims', () => {
  it('decodes base64url payloads including non-ASCII, null on anything malformed', () => {
    expect(decodeJwtPayload(jwt({ name: 'Søren Ærø' }))).toEqual({ name: 'Søren Ærø' });
    for (const token of ['', 'abc', 'a.b', 'a.!!!.c', `a.${Buffer.from('[1]').toString('base64url')}.c`, `a.${Buffer.from('"x"').toString('base64url')}.c`]) {
      expect(decodeJwtPayload(token)).toBeNull();
    }
  });

  it('keeps only whitelisted claims of the right type; email_verified only as a real boolean', () => {
    const all = Object.fromEntries(CLAIM_WHITELIST.map((k) => [k, k === 'email_verified' ? true : 'v']));
    expect(pickClaims({ ...all, groups: ['g1'], roles: ['admin'], wids: ['x'], cpr: '0000000000' })).toEqual(all);
    expect(pickClaims({ sub: 5, email: ['a'], email_verified: 'true', name: '' })).toEqual({});
    expect(pickClaims({ email_verified: false })).toEqual({ email_verified: false });
  });
});

describe('captureExternalIdentity', () => {
  it('snapshots every non-credential account by the whitelist, never the token; bad tokens are skipped quietly', async () => {
    const token = jwt({ sub: 'sub-1', email: 'a@example.dk', email_verified: true, groups: ['g'], secret: 'zzz' });
    const { runner, calls } = makeFakeRunner((sql) =>
      sql.includes('FROM public.accounts')
        ? [{ provider_id: 'oidc', id_token: 'not-a-jwt' }, { provider_id: 'microsoft', id_token: jwt({ email: 'no-sub' }) }, { provider_id: 'k', id_token: token }]
        : inserted(sql),
    );
    expect(await captureExternalIdentity('u1', runner)).toEqual([
      { userId: 'u1', providerId: 'k', subject: 'sub-1', claims: { sub: 'sub-1', email: 'a@example.dk', email_verified: true } },
    ]);
    expect(calls[0].sql).toContain("provider_id <> 'credential'");
    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params.slice(0, 3)).toEqual(['u1', 'k', 'sub-1']);
    expect(JSON.stringify(inserts[0].params)).not.toMatch(/zzz|"g"|signature/);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/not-a-jwt|no-sub/);
  });
});

describe('captureIdentityFromAttributes (SAML: no id_token)', () => {
  const attrs = { id: 'ola01', email: 'ola@k.dk', name: 'Ola Olsen', upn: 'ola01@k.dk', preferred_username: ['ola01'], emailVerified: false, roles: ['admin'], groups: 'g-1;g-2', cpr: '0101011234' };

  it('stores the whitelist only, from the mapped assertion attributes (never roles or groups)', async () => {
    const { runner, calls } = makeFakeRunner(inserted);
    expect(await captureIdentityFromAttributes('u1', 'kommune', attrs, runner)).toEqual({
      userId: 'u1',
      providerId: 'kommune',
      subject: 'ola01',
      claims: { sub: 'ola01', email: 'ola@k.dk', name: 'Ola Olsen', upn: 'ola01@k.dk', preferred_username: 'ola01', email_verified: false },
    });
    const stored = JSON.stringify(calls.find((c) => c.sql.includes('INSERT INTO'))!.params);
    for (const secret of ['admin', 'g-1', '0101011234', 'roles', 'groups']) expect(stored).not.toContain(secret);
    expect((await captureIdentityFromAttributes('u1', 'k', { ...attrs, emailVerified: 'true' }, runner))?.claims).not.toHaveProperty('email_verified');
    expect((await captureIdentityFromAttributes('u1', 'k', { ...attrs, id: 7, emailVerified: true }, runner))).toMatchObject({ subject: '7', claims: { email_verified: true } });
  });

  it('is null without a subject, for the credential provider, and when the subject belongs to another user', async () => {
    const { runner, calls } = makeFakeRunner();
    expect(await captureIdentityFromAttributes('u1', 'k', { email: 'a@b.dk' }, runner)).toBeNull();
    expect(await captureIdentityFromAttributes('u1', 'credential', attrs, runner)).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await captureIdentityFromAttributes('u1', 'k', attrs, runner)).toBeNull(); // the guarded upsert returned no row
  });
});
