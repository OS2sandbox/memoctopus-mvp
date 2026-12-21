// The grant, the one-shot flag and concurrent first logins are proven against Postgres in identity.pg.test.ts;
// the last-administrator definition it shares with the revoke guard in access-admin.pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner, type Responder } from '@/test/fake-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));

import { identityQualifies, maybeBootstrapAdmin } from './bootstrap';
import { ConfigError } from './config';

const ALLOW = ['admin@example.dk'];
const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
const OIDC_CLAIMS = { sub: 's', email: 'admin@example.dk', email_verified: true };

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'local');
  vi.stubEnv('BOOTSTRAP_ADMIN_EMAILS', 'Admin@Example.dk');
  vi.stubEnv('MICROSOFT_TENANT_ID', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('identityQualifies', () => {
  it.each([
    ['a verified OIDC email on the allow-list', 'oidc', { email: 'ADMIN@example.dk', email_verified: true }, '', true],
    ['the credential provider', 'credential', { email: 'admin@example.dk', email_verified: true }, '', false],
    ['an unverified OIDC email', 'oidc', { email: 'admin@example.dk', email_verified: false }, '', false],
    ['an OIDC email without email_verified', 'oidc', { email: 'admin@example.dk' }, '', false],
    ['an email off the allow-list', 'oidc', { email: 'other@example.dk', email_verified: true }, '', false],
    ['no email', 'oidc', { email_verified: true }, '', false],
    ['Entra with the configured tenant (no email_verified needed)', 'microsoft', { email: 'admin@example.dk', tid: TENANT }, TENANT.toUpperCase(), true],
    ['Entra from another tenant', 'microsoft', { email: 'admin@example.dk', tid: 'bbbbbbbb-0000-4000-8000-000000000002' }, TENANT, false],
    ['Entra without tid', 'microsoft', { email: 'admin@example.dk' }, TENANT, false],
    ['Entra multi-tenant (email_verified does not substitute)', 'microsoft', { email: 'admin@example.dk', tid: TENANT, email_verified: true }, 'common', false],
    ['Entra without a tenant setting', 'microsoft', { email: 'admin@example.dk', tid: TENANT }, '', false],
  ])('%s => %s', (_n, provider, claims, tenant, expected) => {
    vi.stubEnv('MICROSOFT_TENANT_ID', tenant);
    expect(identityQualifies(provider, claims, ALLOW)).toBe(expected);
  });
});

/** A database with no administrator and no flag, where u1 holds `identity` and the steps answer as given. */
const grantDb = (over: Responder = () => undefined, identity: unknown = OIDC_CLAIMS) =>
  makeFakeRunner((sql, params, tx) => {
    const hit = over(sql, params, tx);
    if (hit) return hit;
    if (sql.includes('external_identities')) return [{ provider_id: 'oidc', claims: identity }];
    if (sql.includes('INSERT INTO public.directory_users')) return [{ uuid: 'd1' }];
    if (sql.includes('INSERT INTO public.system_flags')) return [{ key: 'bootstrap_admin_done' }];
    return [];
  });

describe('maybeBootstrapAdmin', () => {
  it.each([
    [{ ACCESS_SOURCE: 'rollekatalog' }, 'not_local_mode'],
    [{ ACCESS_SOURCE: 'claims' }, 'not_local_mode'],
    [{ ACCESS_LOCAL_ADMIN: 'false' }, 'local_admin_disabled'],
    [{ BOOTSTRAP_ADMIN_EMAILS: '' }, 'no_allowlist'],
  ])('%j: grants nothing and touches no SQL (%s)', async (env, reason) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const { runner, calls } = grantDb();
    expect(await maybeBootstrapAdmin('u1', runner)).toEqual({ granted: false, reason });
    expect(calls).toHaveLength(0);
  });

  it.each(['rolekatalog', 'local;', 'ldap'])('an invalid ACCESS_SOURCE "%s" throws ConfigError and touches nothing', async (v) => {
    vi.stubEnv('ACCESS_SOURCE', v);
    const { runner, calls } = grantDb();
    await expect(maybeBootstrapAdmin('u1', runner)).rejects.toBeInstanceOf(ConfigError);
    expect(calls).toHaveLength(0);
  });

  it('refuses while an administrator exists (without reading identities) or once the flag is set', async () => {
    const admin = grantDb((sql) => (sql.includes('LIMIT 1') ? [{ x: 1 }] : undefined));
    expect((await maybeBootstrapAdmin('u1', admin.runner)).reason).toBe('admin_exists');
    expect(admin.calls.some((c) => c.sql.includes('external_identities'))).toBe(false);
    const flagged = grantDb((sql) => (sql.startsWith('SELECT 1 FROM public.system_flags') ? [{ x: 1 }] : undefined));
    expect((await maybeBootstrapAdmin('u1', flagged.runner)).reason).toBe('already_bootstrapped');
  });

  it.each([
    ['an unverified email', { email: 'admin@example.dk', email_verified: false }],
    ['unparseable stored claims', '{not json'],
    ['stored claims as JSON text without verification', JSON.stringify({ email: 'admin@example.dk' })],
    ['no claims', null],
  ])('refuses %s', async (_n, claims) => {
    expect((await maybeBootstrapAdmin('u1', grantDb(undefined, claims).runner)).reason).toBe('no_qualifying_identity');
  });

  it('grants under the advisory lock and writes the one-shot flag in the same transaction, after the grant', async () => {
    const { runner, calls } = grantDb(undefined, JSON.stringify(OIDC_CLAIMS));
    expect(await maybeBootstrapAdmin('u1', runner)).toEqual({ granted: true, reason: 'granted' });
    const at = (s: string) => calls.findIndex((c) => c.sql.includes(s));
    expect(at('BEGIN')).toBeLessThan(at('pg_advisory_xact_lock'));
    expect(at('pg_advisory_xact_lock')).toBeLessThan(at('INSERT INTO public.role_assignments'));
    expect(at('INSERT INTO public.role_assignments')).toBeLessThan(at('INSERT INTO public.system_flags'));
    expect(at('INSERT INTO public.system_flags')).toBeLessThan(at('COMMIT'));
  });

  it('revives an expired leftover admin row instead of inserting a duplicate', async () => {
    const { runner, calls } = grantDb((sql) => (sql.includes('SELECT id FROM public.role_assignments') ? [{ id: 'ra-old' }] : undefined));
    expect((await maybeBootstrapAdmin('u1', runner)).granted).toBe(true);
    expect(calls.find((c) => c.sql.startsWith('UPDATE public.role_assignments'))?.params).toEqual(['ra-old']);
    expect(calls.some((c) => c.sql.includes('INSERT INTO public.role_assignments'))).toBe(false);
  });

  it('rolls the grant back: already_bootstrapped when the flag was taken meanwhile, the error when it fails', async () => {
    const taken = grantDb((sql) => (sql.includes('INSERT INTO public.system_flags') ? [] : undefined));
    expect(await maybeBootstrapAdmin('u1', taken.runner)).toEqual({ granted: false, reason: 'already_bootstrapped' });
    expect(taken.sqls()).toContain('ROLLBACK');
    const failing = grantDb((sql) => {
      if (sql.includes('INSERT INTO public.system_flags')) throw new Error('boom');
      return undefined;
    });
    await expect(maybeBootstrapAdmin('u1', failing.runner)).rejects.toThrow('boom');
    expect(failing.sqls()).not.toContain('COMMIT');
  });

  it('does not grant to a disabled directory user, and fails when the app user vanished', async () => {
    const disabled = grantDb((sql) => (sql.startsWith('SELECT uuid, disabled') ? [{ uuid: 'd1', disabled: true }] : undefined));
    expect((await maybeBootstrapAdmin('u1', disabled.runner)).reason).toBe('directory_user_disabled');
    expect(disabled.calls.some((c) => c.sql.includes('INSERT INTO public.system_flags'))).toBe(false);
    const vanished = grantDb((sql) => (sql.includes('INSERT INTO public.directory_users') ? [] : undefined));
    await expect(maybeBootstrapAdmin('u1', vanished.runner)).rejects.toThrow('vanished');
  });
});
