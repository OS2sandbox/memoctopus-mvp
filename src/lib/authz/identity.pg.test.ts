// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { addUser, hasPg, schemaRunner, withFreshSchema } from '@/test/pg';
import type { SqlRunner } from './pg-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));

import { maybeBootstrapAdmin } from './bootstrap';
import { captureExternalIdentity } from './identity';

const jwt = (payload: unknown) => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(payload)}.sig`;
};
const addSsoAccount = (c: Client, userId: string, claims: { sub: string } & Record<string, unknown>) =>
  c.query('INSERT INTO accounts (id, account_id, provider_id, user_id, id_token) VALUES ($1, $2, $3, $4, $5)', [
    `acc-${userId}`, claims.sub, 'oidc', userId, jwt(claims),
  ]);
const count = async (c: Client, sql: string) => (await c.query(sql)).rowCount;

/** A fresh schema; with `sso`, u1 (a@) and u2 (b@) have a verified OIDC identity each. */
const fresh = (sso: boolean, fn: (c: Client, runner: SqlRunner) => Promise<void>) => () =>
  withFreshSchema(async (c, schema) => {
    const { runner, close } = schemaRunner(c, schema);
    try {
      for (const [id, email] of [['u1', 'a@example.dk'], ['u2', 'b@example.dk']]) {
        await addUser(c, id, email);
        if (!sso) continue;
        await addSsoAccount(c, id, { sub: `s-${id}`, email, email_verified: true });
        await captureExternalIdentity(id, runner);
      }
      await fn(c, runner);
    } finally {
      await close();
    }
  });

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('ACCESS_SOURCE', 'local');
  vi.stubEnv('BOOTSTRAP_ADMIN_EMAILS', 'a@example.dk,b@example.dk');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.skipIf(!hasPg)('identity snapshot and bootstrap (real Postgres)', () => {
  it('captures a whitelisted snapshot, updates it, and never lets a second user take over the subject',
    fresh(false, async (c, runner) => {
      await addSsoAccount(c, 'u1', { sub: 'same', email: 'a@example.dk', email_verified: true, groups: ['g'] });
      await addSsoAccount(c, 'u2', { sub: 'same' });
      await captureExternalIdentity('u1', runner);
      await captureExternalIdentity('u1', runner);
      expect(await captureExternalIdentity('u2', runner)).toEqual([]);
      expect((await c.query('SELECT user_id, claims FROM external_identities')).rows).toEqual([
        { user_id: 'u1', claims: { sub: 'same', email: 'a@example.dk', email_verified: true } },
      ]);
    }));

  it('two concurrent first logins by allow-listed users create exactly one administrator',
    fresh(true, async (c, runner) => {
      const results = await Promise.all([maybeBootstrapAdmin('u1', runner), maybeBootstrapAdmin('u2', runner)]);
      expect(results.filter((r) => r.granted)).toHaveLength(1);
      expect(await count(c, "SELECT 1 FROM role_assignments WHERE role_key = 'admin' AND source = 'local'")).toBe(1);
      expect((await c.query('SELECT key FROM system_flags')).rows).toEqual([{ key: 'bootstrap_admin_done' }]);
    }));

  it('is one-shot: after the admin is deleted nothing is granted; deleting the flag re-arms it',
    fresh(true, async (c, runner) => {
      expect(await maybeBootstrapAdmin('u1', runner)).toEqual({ granted: true, reason: 'granted' });
      await c.query('DELETE FROM role_assignments');
      expect(await maybeBootstrapAdmin('u2', runner)).toEqual({ granted: false, reason: 'already_bootstrapped' });
      expect(await count(c, 'SELECT 1 FROM role_assignments')).toBe(0);
      await c.query("DELETE FROM system_flags WHERE key = 'bootstrap_admin_done'");
      expect(await maybeBootstrapAdmin('u2', runner)).toEqual({ granted: true, reason: 'granted' });
      expect(await count(c, 'SELECT 1 FROM system_flags')).toBe(1);
    }));

  it('a disabled directory user does not consume the flag; a credential-only user gets nothing',
    fresh(true, async (c, runner) => {
      await c.query("INSERT INTO directory_users (name, source, app_user_id, disabled) VALUES ('X', 'local', 'u1', true)");
      expect((await maybeBootstrapAdmin('u1', runner)).reason).toBe('directory_user_disabled');
      expect(await count(c, 'SELECT 1 FROM system_flags')).toBe(0);
      await addUser(c, 'u3', 'c@example.dk');
      vi.stubEnv('BOOTSTRAP_ADMIN_EMAILS', 'c@example.dk');
      await c.query("INSERT INTO accounts (id, account_id, provider_id, user_id, password) VALUES ('c1','u3','credential','u3','hash')");
      await captureExternalIdentity('u3', runner);
      expect((await maybeBootstrapAdmin('u3', runner)).reason).toBe('no_qualifying_identity');
      expect(await count(c, 'SELECT 1 FROM role_assignments')).toBe(0);
    }));
});
