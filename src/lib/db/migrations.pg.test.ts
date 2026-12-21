// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
import { describe, expect, it } from 'vitest';
import type { Client } from 'pg';
import { hasPg, withFreshSchema } from '@/test/pg';

/** SQLSTATE of the error a statement raises, or undefined if it succeeds. */
const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(() => undefined, (e: { code?: string }) => e.code);

const UNIQUE_VIOLATION = '23505';
// PostgreSQL 16 raises foreign_key_violation (23503) for a RESTRICT FK; accept both.
const RESTRICT_VIOLATIONS = ['23001', '23503'];
const CHECK_VIOLATION = '23514';

async function insertUser(c: Client, name: string): Promise<string> {
  await c.query(`INSERT INTO users (id, name, email) VALUES ($1, $2, $3)`, [`user-${name}`, name, `${name}@example.dk`]);
  return `user-${name}`;
}
const insertDirectoryUser = async (c: Client, name: string, appUserId: string | null = null): Promise<string> =>
  (await c.query(`INSERT INTO directory_users (name, source, app_user_id) VALUES ($1, 'local', $2) RETURNING uuid`, [name, appUserId])).rows[0].uuid;
const insertOrgUnit = async (c: Client, name: string, parent: string | null = null): Promise<string> =>
  (await c.query(`INSERT INTO org_units (name, parent_uuid, source) VALUES ($1, $2, 'local') RETURNING uuid`, [name, parent])).rows[0].uuid;
const grant = (c: Client, user: string, role: string, source = 'local') =>
  c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source) VALUES ($1, $2, $3)`, [user, role, source]);

describe.skipIf(!hasPg)('central access migration (real Postgres)', () => {
  it('one grant per person, role and source; source and status vocabularies are checked', () =>
    withFreshSchema(async (c) => {
      const du = await insertDirectoryUser(c, 'a');
      await grant(c, du, 'admin');
      await grant(c, du, 'admin', 'rollekatalog');
      expect(await sqlState(grant(c, du, 'admin'))).toBe(UNIQUE_VIOLATION);
      expect(await sqlState(grant(c, du, 'bruger', 'ldap'))).toBe(CHECK_VIOLATION);
      expect(await sqlState(c.query(`INSERT INTO directory_users (name, source) VALUES ('x', 'ldap')`))).toBe(CHECK_VIOLATION);
      expect(await sqlState(c.query(`INSERT INTO org_units (name, source) VALUES ('x', 'ldap')`))).toBe(CHECK_VIOLATION);
      expect(await sqlState(c.query(`INSERT INTO sync_runs (status) VALUES ('weird')`))).toBe(CHECK_VIOLATION);
      expect(await sqlState(c.query(`INSERT INTO sync_runs (status) VALUES ('running')`))).toBeUndefined();
    }));

  it('rejects stop_date <= start_date but allows open-ended and ordered ranges', () =>
    withFreshSchema(async (c) => {
      const du = await insertDirectoryUser(c, 'a');
      const insert = (role: string, start: string | null, stop: string | null) =>
        c.query(
          `INSERT INTO role_assignments (directory_user_uuid, role_key, source, start_date, stop_date) VALUES ($1, $2, 'local', $3, $4)`,
          [du, role, start, stop],
        );
      expect(await sqlState(insert('bruger', '2026-02-01', '2026-01-01'))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert('bruger', '2026-01-01', '2026-01-01'))).toBe(CHECK_VIOLATION);
      expect(await sqlState(insert('admin', '2026-01-01', '2026-02-01'))).toBeUndefined();
      expect(await sqlState(insert('bygger', null, '2026-02-01'))).toBeUndefined();
      expect(await sqlState(insert('bruger', '2026-01-01', null))).toBeUndefined();
    }));

  it('org_units self-FK is RESTRICT; deleting a unit or directory user cascades to memberships and assignments', () =>
    withFreshSchema(async (c) => {
      const parent = await insertOrgUnit(c, 'Forælder');
      const child = await insertOrgUnit(c, 'Barn', parent);
      expect(RESTRICT_VIOLATIONS).toContain(await sqlState(c.query(`DELETE FROM org_units WHERE uuid = $1`, [parent])));

      const du = await insertDirectoryUser(c, 'a');
      await c.query(`INSERT INTO org_unit_members (directory_user_uuid, org_unit_uuid) VALUES ($1, $2)`, [du, child]);
      await grant(c, du, 'bygger');
      await c.query(`DELETE FROM org_units WHERE uuid = $1`, [child]);
      expect((await c.query(`SELECT 1 FROM org_unit_members`)).rowCount).toBe(0);
      expect(await sqlState(c.query(`DELETE FROM org_units WHERE uuid = $1`, [parent]))).toBeUndefined();
      await c.query(`DELETE FROM directory_users WHERE uuid = $1`, [du]);
      expect((await c.query(`SELECT 1 FROM role_assignments`)).rowCount).toBe(0);
    }));

  it('one app user maps to at most one directory user, and deleting the app user only unlinks it', () =>
    withFreshSchema(async (c) => {
      const u = await insertUser(c, 'a');
      const du = await insertDirectoryUser(c, 'first', u);
      expect(await sqlState(insertDirectoryUser(c, 'second', u))).toBe(UNIQUE_VIOLATION);
      await insertDirectoryUser(c, 'x'); // several unlinked ones are fine (NULLs are distinct)
      await insertDirectoryUser(c, 'y');
      await c.query(`DELETE FROM users WHERE id = $1`, [u]);
      expect((await c.query(`SELECT app_user_id FROM directory_users WHERE uuid = $1`, [du])).rows).toEqual([{ app_user_id: null }]);
    }));

  it('external_identities is unique per (provider_id, subject)', () =>
    withFreshSchema(async (c) => {
      const [u1, u2] = [await insertUser(c, 'a'), await insertUser(c, 'b')];
      const ins = (user: string, provider: string) =>
        c.query(`INSERT INTO external_identities (user_id, provider_id, subject) VALUES ($1, $2, 's1')`, [user, provider]);
      await ins(u1, 'oidc');
      expect(await sqlState(ins(u2, 'oidc'))).toBe(UNIQUE_VIOLATION);
      expect(await sqlState(ins(u2, 'microsoft'))).toBeUndefined();
    }));
});
