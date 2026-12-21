// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { addUser, hasPg, schemaRunner, withFreshSchema } from '@/test/pg';
import type { SqlRunner } from './pg-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));

import { scrubMicrosoftIdToken } from './account-tokens';
import { scrubAccountTokens } from './login-hook';

/** Accounts a1 (oidc), a2 (microsoft), a3 (credential) of u1 and a4 (microsoft) of u2, all holding tokens. */
const fresh = (fn: (c: Client, runner: SqlRunner) => Promise<void>) => () =>
  withFreshSchema(async (c, schema) => {
    const { runner, close } = schemaRunner(c, schema);
    await addUser(c, 'u1');
    await addUser(c, 'u2');
    for (const [id, user, provider] of [['a1', 'u1', 'oidc'], ['a2', 'u1', 'microsoft'], ['a3', 'u1', 'credential'], ['a4', 'u2', 'microsoft']]) {
      await c.query(
        `INSERT INTO accounts (id, account_id, provider_id, user_id, access_token, refresh_token, id_token,
           access_token_expires_at, refresh_token_expires_at, scope, password)
         VALUES ($1, $1, $3, $2, 'at', 'rt', 'idt', now(), now(), 'openid email', $4)`,
        [id, user, provider, provider === 'credential' ? 'hashed-password' : null],
      );
    }
    await fn(c, runner);
    await close();
  });
const tokens = async (c: Client) =>
  Object.fromEntries(
    (await c.query('SELECT id, access_token, refresh_token, id_token, refresh_token_expires_at IS NULL AS expiry_null FROM accounts')).rows.map(
      (r) => [r.id, [r.access_token, r.refresh_token, r.id_token, r.expiry_null]],
    ),
  );
const kept = ['at', 'rt', 'idt', false];
const scrubbed = [null, null, null, true];

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(!hasPg)('scrubAccountTokens (real Postgres)', () => {
  it('nulls the tokens and expiries of the user\'s SSO accounts only (not the password account, not another person)',
    fresh(async (c, runner) => {
      await scrubAccountTokens('u1', runner);
      expect(await tokens(c)).toEqual({ a1: scrubbed, a2: scrubbed, a3: kept, a4: kept });
    }));

  it('with TEAMS_GRAPH_ENABLED keeps only the Microsoft access/refresh token, never its id token',
    fresh(async (c, runner) => {
      vi.stubEnv('TEAMS_GRAPH_ENABLED', 'true');
      await scrubAccountTokens('u1', runner);
      expect(await tokens(c)).toEqual({ a1: scrubbed, a2: ['at', 'rt', null, false], a3: kept, a4: kept });
    }));

  it('scrubMicrosoftIdToken nulls only the person\'s Microsoft id token', fresh(async (c, runner) => {
    await scrubMicrosoftIdToken('u1', runner);
    expect(await tokens(c)).toEqual({ a1: kept, a2: ['at', 'rt', null, false], a3: kept, a4: kept });
  }));

  it('swallows a database error (never blocks a login)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { query: async () => { throw new Error('boom'); }, transaction: async () => { throw new Error('boom'); } };
    await expect(scrubAccountTokens('u1', broken as never)).resolves.toBeUndefined();
    await expect(scrubMicrosoftIdToken('u1', broken as never)).resolves.toBeUndefined();
  });
});
