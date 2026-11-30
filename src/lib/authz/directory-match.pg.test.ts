// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// Proves the lookups and the relink against the real unique index and row locks. Linking is not audited.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import type { SqlRunner } from './pg-runner';
import { addUser, hasPg, schemaRunner, withFreshSchema } from '@/test/pg';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));

import { matchDirectoryUser } from './directory-match';

const identity = (userId: string, preferred_username = 'ABC123') => ({
  userId,
  providerId: 'oidc',
  subject: `s-${userId}`,
  claims: { sub: `s-${userId}`, preferred_username },
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
  vi.stubEnv('DIRECTORY_USERID_CLAIM', '');
  vi.stubEnv('DIRECTORY_USERID_TRANSFORM', '');
  vi.stubEnv('DIRECTORY_USERID_DOMAIN', '');
  vi.stubEnv('MICROSOFT_TENANT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const links = async (c: Client) =>
  (await c.query('SELECT name, app_user_id FROM directory_users ORDER BY name')).rows as Array<{ name: string; app_user_id: string | null }>;
const audited = async (c: Client) => (await c.query('SELECT 1 FROM audit_events')).rowCount;
const dir = (c: Client, values: string) => c.query(`INSERT INTO directory_users (name, ext_user_id, source, disabled, app_user_id) VALUES ${values}`);
const match = (runner: SqlRunner, userId = 'u1', claim = 'ABC123') => matchDirectoryUser(identity(userId, claim), 'userid-claim', runner).then((r) => r.status);

/** A fresh schema with users u1 and u2. */
const fresh = (fn: (c: Client, runner: SqlRunner) => Promise<void>) => () =>
  withFreshSchema(async (c, schema) => {
    const { runner, close } = schemaRunner(c, schema);
    try {
      await addUser(c, 'u1');
      await addUser(c, 'u2');
      await fn(c, runner);
    } finally {
      await close();
    }
  });

describe.skipIf(!hasPg)('directory link (real Postgres)', () => {
  it.each(['local', 'claims'])('moves a link from a source=%s row to the matching rollekatalog row, keeping its assignments', (source) =>
    fresh(async (c, runner) => {
      const old = (await c.query(`INSERT INTO directory_users (name, source, app_user_id) VALUES ('Old', $1, 'u1') RETURNING uuid`, [source])).rows[0].uuid;
      await c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source) VALUES ($1, 'admin', $2)`, [old, source]);
      await dir(c, "('Rk', 'abc123', 'rollekatalog', false, NULL)");
      expect(await match(runner)).toBe('linked');
      expect(await links(c)).toEqual([{ name: 'Old', app_user_id: null }, { name: 'Rk', app_user_id: 'u1' }]);
      expect((await c.query('SELECT 1 FROM role_assignments WHERE directory_user_uuid = $1', [old])).rowCount).toBe(1);
      expect(await audited(c)).toBe(0);
      expect(await match(runner)).toBe('already_linked');
      expect(await match(runner, 'u2')).toBe('conflict'); // never relinked to another app user
    })());

  it('person re-created in Rollekatalog: releases the disabled old row (which no longer makes the lookup ambiguous)',
    fresh(async (c, runner) => {
      await dir(c, "('Old', 'abc123', 'rollekatalog', true, 'u1'), ('New', 'abc123', 'rollekatalog', false, NULL)");
      expect(await match(runner)).toBe('linked');
      expect(await links(c)).toEqual([{ name: 'New', app_user_id: 'u1' }, { name: 'Old', app_user_id: null }]);
      expect(await audited(c)).toBe(0);
    }));

  it.each([
    ['the own link is an ENABLED rollekatalog row', "('Old', 'old.id', 'rollekatalog', false, 'u1'), ('New', 'abc123', 'rollekatalog', false, NULL)"],
    ['the target is linked to another user (own row local)', "('Local', NULL, 'local', false, 'u1'), ('New', 'abc123', 'rollekatalog', false, 'u2')"],
    ['the target is linked to another user (own row disabled)', "('Old', 'gone', 'rollekatalog', true, 'u1'), ('New', 'abc123', 'rollekatalog', false, 'u2')"],
  ])('is a conflict and changes nothing when %s', (_n, rows) =>
    fresh(async (c, runner) => {
      await dir(c, rows);
      const before = await links(c);
      expect(await match(runner)).toBe('conflict');
      expect(await links(c)).toEqual(before);
    })());

  it('matches case-insensitively, so two rows differing in case are ambiguous and nothing is linked',
    fresh(async (c, runner) => {
      await dir(c, "('X', 'abc123', 'rollekatalog', false, NULL), ('Y', 'ABC123', 'rollekatalog', false, NULL)");
      expect(await match(runner)).toBe('ambiguous');
      expect((await c.query('SELECT 1 FROM directory_users WHERE app_user_id IS NOT NULL')).rowCount).toBe(0);
    }));

  it('two concurrent logins of the same user link exactly once',
    fresh(async (c, runner) => {
      await c.query("INSERT INTO directory_users (name, source, app_user_id) VALUES ('Local', 'local', 'u1')");
      await dir(c, "('Rk', 'abc123', 'rollekatalog', false, NULL)");
      expect((await Promise.all([match(runner), match(runner)])).sort()).toEqual(['already_linked', 'linked']);
      expect(await links(c)).toEqual([{ name: 'Local', app_user_id: null }, { name: 'Rk', app_user_id: 'u1' }]);
    }));

  it('two different users racing for one row: one wins, the other gets a conflict and keeps its local link',
    fresh(async (c, runner) => {
      await c.query("INSERT INTO directory_users (name, source, app_user_id) VALUES ('L1', 'local', 'u1'), ('L2', 'local', 'u2')");
      await dir(c, "('Rk', 'abc123', 'rollekatalog', false, NULL)");
      expect((await Promise.all([match(runner, 'u1'), match(runner, 'u2')])).sort()).toEqual(['conflict', 'linked']);
      const rk = (await c.query("SELECT app_user_id FROM directory_users WHERE source = 'rollekatalog'")).rows[0].app_user_id;
      const loser = rk === 'u1' ? 'u2' : 'u1';
      expect((await c.query("SELECT 1 FROM directory_users WHERE source = 'local' AND app_user_id = $1", [loser])).rowCount).toBe(1);
    }));
});
