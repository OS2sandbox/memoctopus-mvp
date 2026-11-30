// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// What the mocked tests cannot prove: the last-administrator guard and cycle prevention
// against real SQL, including races between concurrent transactions.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { addUser, hasPg, schemaRunner, withFreshSchema } from '@/test/pg';
import type { SqlRunner } from './pg-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));

import { ConflictError } from './access-errors';
import { MAX_ORG_DEPTH } from './scope';
import {
  createOrgUnit,
  deleteOrgUnit,
  grantRole,
  listAppUsersWithRoles,
  revokeAssignment,
  setOrgUnitMembers,
  updateOrgUnit,
} from './access-admin';

const pg = (fn: (c: Client, runner: SqlRunner) => Promise<void>) => () =>
  withFreshSchema(async (c, schema) => {
    const { runner, close } = schemaRunner(c, schema);
    try {
      await fn(c, runner);
    } finally {
      await close();
    }
  });
const count = async (c: Client, sql: string) => (await c.query(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0].n;
const activeAdmins = (c: Client) => count(c, `role_assignments WHERE role_key = 'admin' AND (stop_date IS NULL OR stop_date > now())`);
const admin = async (runner: SqlRunner, appUserId: string, stopDate?: Date) =>
  (await grantRole({ appUserId, roleKey: 'admin', stopDate, actorUserId: 'x' }, runner)).id;
const unit = async (runner: SqlRunner, name: string, parentUuid: string | null = null) =>
  (await createOrgUnit({ name, parentUuid, actorUserId: 'x' }, runner)).uuid;
const rejectedWith = (r: PromiseSettledResult<unknown>, code: string) =>
  r.status === 'rejected' && r.reason instanceof ConflictError && r.reason.code === code;

beforeEach(() => vi.stubEnv('ACCESS_SOURCE', 'local'));
afterEach(() => vi.unstubAllEnvs());

describe.skipIf(!hasPg)('access-admin (real Postgres)', () => {
  it('links a role to the app user directly, never to a directory row that merely shares the email', pg(async (c, runner) => {
    await addUser(c, 'victim', 'boss@example.dk');
    const synced = await c.query(`INSERT INTO directory_users (name, email, source) VALUES ('Boss', 'boss@example.dk', 'rollekatalog') RETURNING uuid`);
    const id = await admin(runner, 'victim');
    const owner = await c.query('SELECT du.uuid, du.app_user_id, du.source FROM role_assignments ra JOIN directory_users du ON du.uuid = ra.directory_user_uuid WHERE ra.id = $1', [id]);
    expect(owner.rows[0]).toMatchObject({ app_user_id: 'victim', source: 'local' });
    expect(owner.rows[0].uuid).not.toBe(synced.rows[0].uuid);
  }));

  it('a repeated grant conflicts, and users are listed with their roles, searched and capped', pg(async (c, runner) => {
    await addUser(c, 'u1');
    await addUser(c, 'u2');
    await grantRole({ appUserId: 'u1', roleKey: 'bygger', actorUserId: 'x' }, runner);
    await expect(grantRole({ appUserId: 'u1', roleKey: 'bygger', actorUserId: 'x' }, runner)).rejects.toMatchObject({ code: 'already_assigned' });
    expect(await count(c, 'directory_users')).toBe(1);

    const { users } = await listAppUsersWithRoles({}, runner);
    expect(users.map((u) => [u.id, u.roles.length])).toEqual([['u1', 1], ['u2', 0]]);
    expect(users[0].roles[0]).toMatchObject({ roleKey: 'bygger', active: true, source: 'local' });
    expect((await listAppUsersWithRoles({ q: 'U2' }, runner)).users.map((u) => u.id)).toEqual(['u2']);
    expect(await listAppUsersWithRoles({ limit: 1 }, runner)).toMatchObject({ users: [{ id: 'u1' }], truncated: true });
  }));

  it('refuses to revoke the last administrator; allows it while another remains', pg(async (c, runner) => {
    await addUser(c, 'a1');
    await addUser(c, 'a2');
    const g1 = await admin(runner, 'a1');
    await expect(revokeAssignment(g1, 'a1', runner)).rejects.toMatchObject({ code: 'last_administrator' });
    const g2 = await admin(runner, 'a2');
    await revokeAssignment(g1, 'a1', runner);
    expect(await activeAdmins(c)).toBe(1);
    await expect(revokeAssignment(g2, 'a2', runner)).rejects.toMatchObject({ code: 'last_administrator' });
  }));

  it('does not count expired, expiring, disabled, unlinked or synced administrators as "another admin"', pg(async (c, runner) => {
    for (const u of ['a1', 'expired', 'expiring', 'disabled']) await addUser(c, u);
    const g1 = await admin(runner, 'a1');
    const exp = await admin(runner, 'expired');
    await c.query(`UPDATE role_assignments SET start_date = now() - interval '2 days', stop_date = now() - interval '1 day' WHERE id = $1`, [exp]);
    const expiring = await admin(runner, 'expiring', new Date(Date.now() + 86_400_000));
    await admin(runner, 'disabled');
    await c.query(`UPDATE directory_users SET disabled = true WHERE app_user_id = 'disabled'`);
    for (const [name, source] of [['Ingen konto', 'local'], ['Synk', 'rollekatalog']]) {
      const d = await c.query(`INSERT INTO directory_users (name, source) VALUES ($1, $2) RETURNING uuid`, [name, source]);
      await c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source) VALUES ($1, 'admin', $2)`, [d.rows[0].uuid, source]);
    }

    await expect(revokeAssignment(g1, 'a1', runner)).rejects.toMatchObject({ code: 'last_administrator' });
    await revokeAssignment(expiring, 'a1', runner); // never counted, so it can go
  }));

  it('CONCURRENCY: two admins revoking each other at once leave exactly one', pg(async (c, runner) => {
    await addUser(c, 'a1');
    await addUser(c, 'a2');
    const ids = [await admin(runner, 'a1'), await admin(runner, 'a2')];
    for (let round = 0; round < 8; round++) {
      const results = await Promise.allSettled(ids.map((id, i) => revokeAssignment(id, `a${i + 1}`, runner)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => rejectedWith(r, 'last_administrator'))).toHaveLength(1);
      expect(await activeAdmins(c)).toBe(1);
      const gone = results.findIndex((r) => r.status === 'fulfilled');
      ids[gone] = await admin(runner, `a${gone + 1}`);
    }
  }));

  it('refuses cycles (also deeper than MAX_ORG_DEPTH), allows legal moves, deletes leaves first', pg(async (c, runner) => {
    const a = await unit(runner, 'A');
    const b = await unit(runner, 'B', a);
    const leaf = await unit(runner, 'C', b);
    await expect(updateOrgUnit(a, { parentUuid: a }, 'x', runner)).rejects.toMatchObject({ code: 'self_parent' });
    for (const [id, parent] of [[a, leaf], [a, b], [b, leaf]]) {
      await expect(updateOrgUnit(id, { parentUuid: parent }, 'x', runner)).rejects.toMatchObject({ code: 'cycle' });
    }
    const chain = [leaf];
    for (let i = 0; i < MAX_ORG_DEPTH + 6; i++) chain.push(await unit(runner, `n${i}`, chain[i]));
    await expect(updateOrgUnit(a, { parentUuid: chain.at(-1)! }, 'x', runner)).rejects.toMatchObject({ code: 'cycle' });
    expect((await c.query('SELECT parent_uuid FROM org_units WHERE uuid = $1', [a])).rows[0].parent_uuid).toBeNull();

    const other = await unit(runner, 'D');
    await updateOrgUnit(b, { parentUuid: other }, 'x', runner);
    await updateOrgUnit(b, { parentUuid: null }, 'x', runner);
    expect((await c.query('SELECT parent_uuid FROM org_units WHERE uuid = $1', [b])).rows[0].parent_uuid).toBeNull();
    await expect(deleteOrgUnit(b, 'x', runner)).rejects.toMatchObject({ code: 'has_children' });
  }), 60_000);

  it('CONCURRENCY: A under B and B under A at once never produce a cycle', pg(async (c, runner) => {
    for (let round = 0; round < 8; round++) {
      const a = await unit(runner, `A${round}`);
      const b = await unit(runner, `B${round}`);
      const results = await Promise.allSettled([updateOrgUnit(a, { parentUuid: b }, 'x', runner), updateOrgUnit(b, { parentUuid: a }, 'x', runner)]);
      expect(results.filter((r) => rejectedWith(r, 'cycle'))).toHaveLength(1);
      expect(await count(c, `org_units WHERE uuid IN ('${a}', '${b}') AND parent_uuid IS NULL`)).toBe(1);
    }
  }));

  it('refuses to delete a unit that is a central template target (the FK would cascade silently)', pg(async (c, runner) => {
    const target = await unit(runner, 'Mål');
    const tpl = (await c.query(`INSERT INTO central_templates (created_by_user_id, name, prompt) VALUES ('x', 'x', 'p') RETURNING id`)).rows[0].id;
    await c.query('INSERT INTO central_template_targets (template_id, org_unit_uuid) VALUES ($1, $2)', [tpl, target]);
    await expect(deleteOrgUnit(target, 'x', runner)).rejects.toMatchObject({ code: 'has_template_targets' });
    expect(await count(c, 'central_template_targets')).toBe(1);
  }));

  it('replaces the membership, creating local directory rows, and is idempotent', pg(async (c, runner) => {
    for (const u of ['u1', 'u2', 'u3']) await addUser(c, u);
    const id = await unit(runner, 'Enhed');
    const ids = async (users: string[]) => (await setOrgUnitMembers(id, users, 'x', runner)).map((m) => m.appUserId).sort();
    expect(await ids(['u1', 'u2'])).toEqual(['u1', 'u2']);
    expect(await ids(['u2', 'u3', 'u2'])).toEqual(['u2', 'u3']);
    expect(await ids(['u2', 'u3'])).toEqual(['u2', 'u3']);
    expect(await ids([])).toEqual([]);
    await expect(setOrgUnitMembers(id, ['ghost'], 'x', runner)).rejects.toMatchObject({ code: 'user_not_found' });
    expect(await count(c, 'directory_users')).toBe(3);
  }));
});
