// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import type { SqlRunner } from './pg-runner';
import { addUser, hasPg, schemaRunner, withFreshSchema } from '@/test/pg';
import type { ClaimListSpec, RolesConfig } from '@/lib/auth/providers';

vi.mock('@/lib/db', () => ({ pool: {} }));

const state = {} as { roles: RolesConfig; specs: { claims: object; rolesClaim?: ClaimListSpec; groupsClaim?: ClaimListSpec } | null };
vi.mock('@/lib/auth/providers', () => ({
  authRolesConfig: () => state.roles,
  providerClaimSpecs: () => state.specs,
  authConfigCatalogue: () => [],
}));

import { applyClaimsLogin, clearClaimsRoles } from './claims-roles';
import { syncConfigCatalogue } from './external-roles';

const CHECK_VIOLATION = '23514';
const FK_VIOLATION = '23503';

const role = (m: Record<string, string>) => new Map(Object.entries(m).map(([k, r]) => [k, { role: r as never, global: true }]));

async function catalogue(c: Client, rows: Array<[kind: string, identifier: string, active?: boolean]>) {
  for (const [kind, identifier, active = true] of rows) {
    await c.query(`INSERT INTO external_roles (kind, identifier, name, source, active) VALUES ($1, $2, $2, 'config', $3)`, [kind, identifier, active]);
  }
}
const claimRoles = async (c: Client, userId: string) =>
  (await c.query(`SELECT ra.role_key FROM role_assignments ra JOIN directory_users du ON du.uuid = ra.directory_user_uuid
     WHERE du.app_user_id = $1 AND ra.source = 'claims' ORDER BY ra.role_key`, [userId])).rows.map((r) => r.role_key);
const external = async (c: Client, userId: string) =>
  (await c.query('SELECT kind, identifier FROM user_external_roles WHERE user_id = $1 ORDER BY kind, identifier', [userId])).rows.map((r) => `${r.kind}:${r.identifier}`);

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'claims');
  state.roles = { state: 'ok', appRoleMap: role({ admin: 'admin', su: 'bygger' }), groupRoleMap: role({ 'g-log': 'bruger' }), byProvider: new Map(), providerCount: 1 };
  state.specs = { claims: {}, rolesClaim: { name: 'roles', format: 'array', separator: ',' }, groupsClaim: { name: 'memberOf', format: 'delimited', separator: ';' } };
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const login = (userId: string, claims: Record<string, unknown> | null) => ({ userId, providerId: 'oidc', claims });

/** A fresh schema with user u1 and the given catalogue. */
const fresh = (cat: Parameters<typeof catalogue>[1], fn: (c: Client, runner: SqlRunner) => Promise<void>) => () =>
  withFreshSchema(async (c, schema) => {
    const { runner, close } = schemaRunner(c, schema);
    try {
      await addUser(c, 'u1');
      await catalogue(c, cat);
      await fn(c, runner);
    } finally {
      await close();
    }
  });
const count = async (c: Client, table: string) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

describe.skipIf(!hasPg)('claims roles (real Postgres)', () => {
  it('first login creates the directory row (source claims), global role rows and catalogue-filtered external roles',
    fresh([['role', 'admin'], ['group', 'g-log'], ['role', 'old', false], ['group', 'admin']], async (c, runner) => {
      const res = await applyClaimsLogin(login('u1', { roles: ['admin', 'unknown'], memberOf: 'g-log;old;g-none' }), runner);
      expect(res).toMatchObject({ outcome: 'applied', rolesWritten: 2, externalStored: 2 });
      expect((await c.query(`SELECT source, disabled FROM directory_users WHERE app_user_id = 'u1'`)).rows).toEqual([{ source: 'claims', disabled: false }]);
      expect(await claimRoles(c, 'u1')).toEqual(['admin', 'bruger']);
      const rows = (await c.query(`SELECT start_date, stop_date, synced_at FROM role_assignments`)).rows;
      expect(rows.every((r) => r.start_date === null && r.stop_date === null && r.synced_at instanceof Date)).toBe(true);
      // 'unknown', 'g-none' and the INACTIVE entry 'old' are not stored; 'admin' as a GROUP is a different key.
      expect(await external(c, 'u1')).toEqual(['group:g-log', 'role:admin']);
    }));

  it('the next login REPLACES: removed roles and groups drop, nothing accumulates, one directory row',
    fresh([['role', 'admin'], ['role', 'su'], ['group', 'g-log']], async (c, runner) => {
      await applyClaimsLogin(login('u1', { roles: ['admin', 'su'], memberOf: 'g-log' }), runner);
      expect(await claimRoles(c, 'u1')).toEqual(['admin', 'bruger', 'bygger']);
      await applyClaimsLogin(login('u1', { roles: ['su'] }), runner);
      expect(await claimRoles(c, 'u1')).toEqual(['bygger']);
      expect(await external(c, 'u1')).toEqual(['role:su']);
      expect(await count(c, 'directory_users')).toBe(1);
    }));

  it('a malformed claim, no claims, or an unusable roles section keep no roles (fail closed)',
    fresh([['role', 'admin']], async (c, runner) => {
      for (const claims of [{ roles: { not: 'a list' } }, null]) {
        await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
        expect(await claimRoles(c, 'u1')).toEqual(['admin']);
        await applyClaimsLogin(login('u1', claims), runner);
        expect(await claimRoles(c, 'u1')).toEqual([]);
        expect(await external(c, 'u1')).toEqual([]);
      }
      await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
      state.roles = { state: 'invalid' };
      await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
      expect(await claimRoles(c, 'u1')).toEqual([]);
      expect(await external(c, 'u1')).toEqual(['role:admin']); // the catalogue values are still recorded
    }));

  it('never touches rows of another source, and uses the person\'s existing directory row',
    fresh([['role', 'admin']], async (c, runner) => {
      const du = (await c.query(`INSERT INTO directory_users (name, source, app_user_id) VALUES ('U', 'local', 'u1') RETURNING uuid`)).rows[0].uuid;
      await c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source) VALUES ($1, 'bygger', 'local')`, [du]);
      await c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source, synced_at) VALUES ($1, 'admin', 'rollekatalog', now())`, [du]);
      await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
      await applyClaimsLogin(login('u1', { roles: [] }), runner);
      expect((await c.query(`SELECT role_key, source FROM role_assignments ORDER BY source`)).rows).toEqual([
        { role_key: 'bygger', source: 'local' },
        { role_key: 'admin', source: 'rollekatalog' },
      ]);
      // clearClaimsRoles removes only what claims gave.
      await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
      await clearClaimsRoles('u1', runner);
      expect(await claimRoles(c, 'u1')).toEqual([]);
      expect(await external(c, 'u1')).toEqual([]);
      expect(await count(c, 'role_assignments')).toBe(2);
      expect(await count(c, 'directory_users')).toBe(1);
    }));

  it('a disabled person gets nothing written, and loses what claims gave before',
    fresh([['role', 'admin']], async (c, runner) => {
      await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
      await c.query(`UPDATE directory_users SET disabled = true WHERE app_user_id = 'u1'`);
      expect((await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner)).outcome).toBe('skipped_disabled');
      expect(await claimRoles(c, 'u1')).toEqual([]);
      expect(await external(c, 'u1')).toEqual([]);
    }));

  it('concurrent logins of one person end in a consistent state with one directory row',
    fresh([['role', 'admin'], ['role', 'su']], async (c, runner) => {
      await Promise.all(Array.from({ length: 6 }, (_v, i) => applyClaimsLogin(login('u1', { roles: i % 2 ? ['admin'] : ['su'] }), runner)));
      const roles = await claimRoles(c, 'u1');
      expect(roles).toHaveLength(1);
      expect(['admin', 'bygger']).toContain(roles[0]);
      expect(await external(c, 'u1')).toHaveLength(1);
      expect(await count(c, 'directory_users')).toBe(1);
    }));

  it('a failure half way through rolls the whole replacement back (one transaction)',
    fresh([['role', 'admin'], ['role', 'su']], async (c, runner) => {
      await applyClaimsLogin(login('u1', { roles: ['admin'] }), runner);
      // Make the LAST step fail.
      await c.query(`ALTER TABLE user_external_roles ADD CONSTRAINT zz_fail CHECK (identifier <> 'su')`);
      await expect(applyClaimsLogin(login('u1', { roles: ['su'] }), runner)).rejects.toMatchObject({ code: CHECK_VIOLATION });
      expect(await claimRoles(c, 'u1')).toEqual(['admin']);
      expect(await external(c, 'u1')).toEqual(['role:admin']);
    }));
});

describe.skipIf(!hasPg)('external roles tables (real Postgres)', () => {
  it('the database refuses a stored value that is not in the catalogue, and cascades deletes',
    fresh([['role', 'a'], ['role', 'b']], async (c) => {
      const store = (u: string, kind: string, id: string) => c.query(`INSERT INTO user_external_roles (user_id, kind, identifier) VALUES ($1, $2, $3)`, [u, kind, id]);
      await expect(store('u1', 'role', 'nope')).rejects.toMatchObject({ code: FK_VIOLATION });
      await expect(store('u1', 'group', 'a')).rejects.toMatchObject({ code: FK_VIOLATION });
      await addUser(c, 'u2');
      for (const u of ['u1', 'u2']) for (const r of ['a', 'b']) await store(u, 'role', r);
      await c.query(`DELETE FROM external_roles WHERE identifier = 'a'`);
      await c.query(`DELETE FROM users WHERE id = 'u1'`);
      expect((await c.query(`SELECT user_id, identifier FROM user_external_roles`)).rows).toEqual([{ user_id: 'u2', identifier: 'b' }]);
    }));
});

describe.skipIf(!hasPg)('config catalogue sync (real Postgres)', () => {
  const entry = (kind: 'role' | 'group', identifier: string, name = identifier) => ({ kind, identifier, name });
  const rows = (c: Client) => c.query(`SELECT identifier, name, source, active FROM external_roles ORDER BY kind, identifier`).then((r) => r.rows);

  it('inserts, renames, takes over a Rollekatalog row, deactivates what left the file; leaves other sources alone',
    fresh([], async (c, runner) => {
      await c.query(`INSERT INTO external_roles (kind, identifier, name, source) VALUES ('role', 'rk', 'RK', 'rollekatalog'), ('role', 'both', 'RK', 'rollekatalog')`);
      expect(await syncConfigCatalogue([entry('role', 'a', 'A'), entry('group', 'g', 'G'), entry('role', 'both', 'Fil')], runner, 'ok')).toEqual({ upserted: 3, deactivated: 0 });
      expect(await syncConfigCatalogue([entry('role', 'a', 'A2'), entry('role', 'both', 'Fil')], runner, 'ok')).toEqual({ upserted: 2, deactivated: 1 });
      expect(await rows(c)).toEqual([
        { identifier: 'g', name: 'G', source: 'config', active: false },
        { identifier: 'a', name: 'A2', source: 'config', active: true },
        { identifier: 'both', name: 'Fil', source: 'config', active: true },
        { identifier: 'rk', name: 'RK', source: 'rollekatalog', active: true },
      ]);
      // Only a file with NO catalogue section ('absent') deactivates everything it used to list.
      await syncConfigCatalogue([], runner, 'absent');
      expect((await rows(c)).map((r) => r.active)).toEqual([false, false, false, true]);
    }));

  it('an invalid or explicitly empty catalogue deactivates nothing; a deactivated entry is no longer stored at login',
    fresh([], async (c, runner) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await syncConfigCatalogue([entry('role', 'a'), entry('role', 'admin')], runner, 'ok');
      expect(await syncConfigCatalogue([entry('role', 'x')], runner, 'invalid')).toMatchObject({ skipped: 'invalid' });
      expect(await syncConfigCatalogue([], runner, 'ok')).toMatchObject({ skipped: 'empty' });
      expect((await rows(c)).map((r) => [r.identifier, r.active])).toEqual([['a', true], ['admin', true]]);
      await applyClaimsLogin(login('u1', { roles: ['a', 'admin'] }), runner);
      expect(await external(c, 'u1')).toEqual(['role:a', 'role:admin']);
      await syncConfigCatalogue([entry('role', 'a')], runner, 'ok');
      await applyClaimsLogin(login('u1', { roles: ['a', 'admin'] }), runner);
      expect(await external(c, 'u1')).toEqual(['role:a']);
    }));
});
