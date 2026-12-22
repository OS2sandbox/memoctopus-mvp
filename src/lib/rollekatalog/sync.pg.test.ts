// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// The real sync (mock Rollekatalog over HTTP, real SQL, advisory lock and transaction) in a
// throwaway schema: constraints, rollback and lock contention, which mocks cannot prove.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { addUser, hasPg, withFreshSchema, pgSchemaEnv } from '@/test/pg';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));

import { createRollekatalogClient } from './client';
import { fixtureData, startMockRollekatalog, type MockFault, type MockRollekatalog } from './mock-server';
import { runSync } from './sync';
import { getLatestSyncRun, type SyncEnv } from './sync-run';
import { emptySyncCounts, type RunSyncOptions, type SyncResult } from './types';

const U = (n: number) => `7e5e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const O = (n: number) => `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E = (n: number) => `9d3c0000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let mock: MockRollekatalog;
const opened: Client[] = [];
beforeAll(async () => {
  if (hasPg) mock = await startMockRollekatalog();
});
afterAll(async () => {
  if (mock) await mock.close();
});
beforeEach(() => {
  if (!hasPg) return;
  mock.resetData();
  mock.setFaults([]);
  mock.clearRequests();
  vi.stubEnv('ROLLEKATALOG_URL', mock.url);
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', mock.readKey);
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', mock.orgKey);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.allSettled(opened.splice(0).map((c) => c.end()));
});
const schemaEnv = pgSchemaEnv(opened);

interface Harness {
  c: Client;
  schema: string;
  env: SyncEnv;
  clock: { t: number };
  run: (opts?: Partial<RunSyncOptions>) => Promise<SyncResult>;
}
const withHarness = (fn: (h: Harness) => Promise<void>) =>
  withFreshSchema(async (c, schema) => {
    const env = schemaEnv(schema);
    const clock = { t: Date.parse('2026-10-05T10:00:00Z') };
    // Each run starts a second later, so "latest run" is unambiguous.
    const run = (opts: Partial<RunSyncOptions> = {}) => {
      clock.t += 1000;
      const client = createRollekatalogClient({ backoffMs: 1, sleep: async () => {} });
      return runSync({ trigger: 'cron', kind: 'full', ...opts }, { env, now: () => new Date(clock.t), client });
    };
    await fn({ c, schema, env, clock, run });
  });

const rows = async (c: Client, sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows;
const count = async (c: Client, table: string, where = 'true') => Number((await c.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0].n);
const disabled = async (c: Client, n: number) => (await rows(c, 'SELECT disabled FROM directory_users WHERE uuid = $1', [U(n)]))[0].disabled;
const roleRows = async (c: Client, n: number) =>
  (await rows(c, 'SELECT role_key FROM role_assignments WHERE directory_user_uuid = $1 ORDER BY role_key', [U(n)])).map((r) => r.role_key);
/** Stable snapshot of everything the sync owns (no timestamps). */
const snapshot = async (c: Client) => ({
  users: await rows(c, 'SELECT uuid, ext_uuid, ext_user_id, name, email, disabled, app_user_id, source FROM directory_users ORDER BY uuid'),
  units: await rows(c, 'SELECT uuid, name, parent_uuid, source FROM org_units ORDER BY uuid'),
  members: await rows(c, 'SELECT * FROM org_unit_members ORDER BY 1, 2'),
  assignments: await rows(c, 'SELECT id, directory_user_uuid, role_key, source FROM role_assignments ORDER BY 2, 3, 4'),
});
async function addSessions(c: Client, userId: string, n = 2) {
  for (let i = 0; i < n; i++) {
    await c.query(`INSERT INTO sessions (id, expires_at, token, user_id) VALUES ($1, now() + interval '7 days', $2, $3)`, [`${userId}-s${i}`, `${userId}-t${i}`, userId]);
  }
}
const sessionCount = (c: Client, userId: string) => count(c, 'sessions', `user_id = '${userId}'`);
/** Links app users to directory rows (login matching's job) and gives each two sessions. */
async function linkWithSessions(c: Client, links: Array<[appUser: string, n: number]>) {
  for (const [appUser, n] of links) {
    await addUser(c, appUser);
    await c.query('UPDATE directory_users SET app_user_id = $1 WHERE uuid = $2', [appUser, U(n)]);
    await addSessions(c, appUser);
  }
}
type RA = { userId: string; assignments: Array<{ roleIdentifier: string; roleConstraintValues?: unknown }> };
/** Serve the fixtures without the given users (and their role assignments). */
const without = (...userIds: string[]) => {
  const d = fixtureData();
  mock.setData({
    users: d.users.filter((u) => !userIds.includes(u.userId)),
    roleAssignments: (d.roleAssignments as RA[]).filter((a) => !userIds.includes(a.userId)),
  });
};
const keepOnly = (...userIds: string[]) => without(...fixtureData().users.map((u) => u.userId).filter((id) => !userIds.includes(id)));
const withUser = (userId: string, change: Record<string, unknown>) =>
  mock.setData({ users: fixtureData().users.map((u) => (u.userId === userId ? { ...u, ...change } : u)) });
const mapAssignments = (fn: (a: RA) => RA) => mock.setData({ roleAssignments: (fixtureData().roleAssignments as RA[]).map(fn) });
const boom = async (h: Harness, trigger: string) => {
  await h.c.query(`CREATE FUNCTION "${h.schema}".boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
  await h.c.query(`CREATE ${trigger} EXECUTE FUNCTION "${h.schema}".boom()`);
};

describe.skipIf(!hasPg)('Rollekatalog sync (real Postgres)', () => {
  it('first sync populates the mirror and records the run (counts only); keys reach only their endpoints; no threshold applies', () =>
    withHarness(async (h) => {
      expect(await getLatestSyncRun(h.env)).toBeNull();
      vi.stubEnv('ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT', '0');
      const r = await h.run();
      expect(r).toMatchObject({ status: 'success', errorCode: null });
      expect(r.counts).toEqual({ ...emptySyncCounts(), usersUpserted: 9, orgUnitsUpserted: 5, assignmentsUpserted: 11, assignmentsIgnoredRole: 1, assignmentsSkippedUnknownUser: 1 });
      expect([await count(h.c, 'directory_users', "source = 'rollekatalog'"), await count(h.c, 'org_units'), await count(h.c, 'org_unit_members'), await count(h.c, 'role_assignments')]).toEqual([9, 5, 12, 11]);
      expect((await rows(h.c, 'SELECT * FROM directory_users WHERE uuid = $1', [U(5)]))[0]).toMatchObject({ ext_uuid: E(5), disabled: true, source: 'rollekatalog', app_user_id: null });
      expect((await rows(h.c, 'SELECT parent_uuid FROM org_units WHERE uuid = $1', [O(5)]))[0].parent_uuid).toBe(O(3));
      // No role is tied to org units: anne's two unit constraints become one unscoped row.
      expect([await roleRows(h.c, 3), await roleRows(h.c, 7), await roleRows(h.c, 9)]).toEqual([['bruger', 'bygger'], ['bygger'], ['admin']]);
      // is_primary stays false and title NULL: Rollekatalog has no primary flag and the title is not whitelisted.
      expect(await count(h.c, 'org_unit_members', 'is_primary = true OR title IS NOT NULL')).toBe(0);
      expect(await getLatestSyncRun(h.env)).toMatchObject({ id: r.runId, status: 'success', errorCode: null, counts: r.counts, finishedAt: expect.any(Date) });
      expect(mock.requests.map((q) => `${q.path}:${q.keyRole}:${q.status}`)).toEqual([
        '/api/organisation/v3:org:200',
        '/api/read/itsystem/roleAssignmentsWithContraints/os2taletiltekst:read:200',
      ]);
    }));

  it('a second identical sync changes nothing, but advances synced_at (the staleness rule reads it)', () =>
    withHarness(async (h) => {
      await h.run();
      const before = await snapshot(h.c);
      const t1 = (await rows(h.c, 'SELECT max(synced_at) AS t FROM role_assignments'))[0].t as Date;
      const again = await h.run();
      expect(again.counts).toEqual({ ...emptySyncCounts(), assignmentsIgnoredRole: 1, assignmentsSkippedUnknownUser: 1 });
      expect(await snapshot(h.c)).toEqual(before);
      const t2 = (await rows(h.c, 'SELECT min(synced_at) AS t FROM role_assignments'))[0].t as Date;
      expect(t2.getTime()).toBeGreaterThan(t1.getTime());
      expect(((await rows(h.c, 'SELECT min(synced_at) AS t FROM directory_users'))[0].t as Date).getTime()).toBe(t2.getTime());
    }));

  describe('invalid rows', () => {
    const legacy = (uuid: string) => ({ uuid, extUuid: null, userId: `legacy-${uuid}`, name: 'Legacy', email: null, disabled: false, positions: [{ orgUnitUuid: O(1) }] });

    it('one bad unit, user and assignment row: the rest is mirrored, children of the bad unit become roots, the run row holds counts only', () =>
      withHarness(async (h) => {
        const d = fixtureData();
        mock.setData({
          users: [...d.users, legacy('LEGACY-USER-1')],
          orgUnits: [...d.orgUnits, { uuid: 'LEGACY-UNIT-1', name: 'Gammel enhed', parentOrgUnitUuid: null }, { uuid: O(21), name: 'Barn', parentOrgUnitUuid: 'LEGACY-UNIT-1' }],
          roleAssignments: [...d.roleAssignments, 'not-a-row'],
        });
        const r = await h.run();
        expect(r.counts).toMatchObject({ usersUpserted: 9, orgUnitsUpserted: 6, usersSkippedInvalid: 1, orgUnitsSkippedInvalid: 1, assignmentRowsSkippedInvalid: 1, assignmentsUpserted: 11 });
        expect(await count(h.c, 'directory_users', "name = 'Legacy'") + (await count(h.c, 'org_units', "name = 'Gammel enhed'"))).toBe(0);
        expect((await rows(h.c, 'SELECT parent_uuid FROM org_units WHERE uuid = $1', [O(21)]))[0].parent_uuid).toBeNull();
        expect((await getLatestSyncRun(h.env))?.counts).toMatchObject({ usersSkippedInvalid: 1, orgUnitsSkippedInvalid: 1 });
        expect(JSON.stringify(await rows(h.c, 'SELECT counts FROM sync_runs'))).not.toMatch(/LEGACY|Gammel/i);
      }));

    it('a skipped user who was mirrored is disabled like any absent user, through the removal threshold', () =>
      withHarness(async (h) => {
        await h.run();
        withUser('rune.a', { uuid: 'LEGACY-RUNE' });
        vi.stubEnv('ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT', '5'); // 1 of 8 enabled users = 12.5 %
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
        expect(await disabled(h.c, 9)).toBe(false);
        expect((await h.run({ force: true })).counts).toMatchObject({ usersSkippedInvalid: 1, usersDisabled: 1 });
        expect(await disabled(h.c, 9)).toBe(true);
      }));

    it('more bad rows than the allowance fail the run as invalid_response and write nothing', () =>
      withHarness(async (h) => {
        await h.run();
        const before = await snapshot(h.c);
        mock.setData({ users: [...fixtureData().users, ...['A', 'B', 'C', 'D'].map((x) => legacy(`LEGACY-${x}`))] });
        expect(await h.run()).toMatchObject({ status: 'error', errorCode: 'invalid_response' });
        expect(await snapshot(h.c)).toEqual(before);
        expect(await getLatestSyncRun(h.env)).toMatchObject({ status: 'failed', errorCode: 'invalid_response' });
      }));
  });

  it('a user removed upstream is disabled (not deleted), keeps the link, loses memberships and roles, and comes back', () =>
    withHarness(async (h) => {
      await h.run();
      await addUser(h.c, 'app-rune');
      await h.c.query('UPDATE directory_users SET app_user_id = $1 WHERE uuid = $2', ['app-rune', U(9)]);
      without('rune.a');
      expect((await h.run()).counts).toMatchObject({ usersDisabled: 1, assignmentsRemoved: 1 }); // 1/9 and 1/11: under 30 %
      expect((await rows(h.c, 'SELECT disabled, app_user_id, source FROM directory_users WHERE uuid = $1', [U(9)]))[0]).toEqual({ disabled: true, app_user_id: 'app-rune', source: 'rollekatalog' });
      expect([await roleRows(h.c, 9), await count(h.c, 'org_unit_members', `directory_user_uuid = '${U(9)}'`), await count(h.c, 'directory_users')]).toEqual([[], 0, 9]);
      mock.resetData();
      await h.run();
      expect([await disabled(h.c, 9), await roleRows(h.c, 9)]).toEqual([false, ['admin']]);
    }));

  describe('organisation only (claims mode)', () => {
    it('writes units and memberships but no role rows, disables nobody and ends no session; claims roles stay', () =>
      withHarness(async (h) => {
        vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
        const r = await h.run({ kind: 'org_only' });
        expect(r).toMatchObject({ status: 'success', counts: { usersUpserted: 9, orgUnitsUpserted: 5, assignmentsUpserted: 0, usersDisabled: 0 } });
        expect(mock.requests.map((q) => q.path)).toEqual(['/api/organisation/v3']);
        expect(await count(h.c, 'role_assignments')).toBe(0);
        // sofie.s (U(5)) is disabled upstream: written enabled, in no unit.
        expect([await disabled(h.c, 5), await count(h.c, 'org_unit_members', `directory_user_uuid = '${U(5)}'`)]).toEqual([false, 0]);
        expect(await count(h.c, 'directory_users', 'disabled')).toBe(0);
        expect(await count(h.c, 'org_unit_members')).toBeGreaterThan(0);

        // A linked person holding claims roles is removed and another disabled upstream: both keep login, link, sessions and roles; only memberships go.
        await linkWithSessions(h.c, [['app-rune', 9], ['app-ida', 7]]);
        await h.c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source, synced_at) VALUES ($1, 'bygger', 'claims', now())`, [U(9)]);
        without('rune.a');
        mock.setData({ users: mock.getData().users.map((u) => (u.userId === 'ida.l' ? { ...u, disabled: true } : u)) });
        const second = await h.run({ kind: 'org_only' });
        expect(second.counts).toMatchObject({ usersDisabled: 0, sessionsRevoked: 0, assignmentsRemoved: 0 });
        expect([await disabled(h.c, 9), await disabled(h.c, 7)]).toEqual([false, false]);
        expect([await sessionCount(h.c, 'app-rune'), await sessionCount(h.c, 'app-ida')]).toEqual([2, 2]);
        expect(await roleRows(h.c, 9)).toEqual(['bygger']);
        expect(await count(h.c, 'org_unit_members', `directory_user_uuid IN ('${U(9)}', '${U(7)}')`)).toBe(0);
        expect((await rows(h.c, 'SELECT app_user_id FROM directory_users WHERE uuid = $1', [U(9)]))[0].app_user_id).toBe('app-rune');
      }));
  });

  describe('session revocation of disabled linked users', () => {
    it('removed or disabled upstream: the user loses their sessions in that sync, colleagues keep theirs, account and link stay', () =>
      withHarness(async (h) => {
        await h.run();
        await linkWithSessions(h.c, [['app-rune', 9], ['app-ida', 7], ['app-anne', 3]]);
        without('rune.a');
        mock.setData({ users: mock.getData().users.map((u) => (u.userId === 'ida.l' ? { ...u, disabled: true } : u)) });
        const r = await h.run();
        expect(r.counts).toMatchObject({ usersDisabled: 2, usersUpserted: 1, sessionsRevoked: 4 });
        expect([await sessionCount(h.c, 'app-rune'), await sessionCount(h.c, 'app-ida'), await sessionCount(h.c, 'app-anne')]).toEqual([0, 0, 2]);
        expect(await count(h.c, 'users', "id = 'app-rune'")).toBe(1);
        expect((await rows(h.c, 'SELECT app_user_id FROM directory_users WHERE uuid = $1', [U(9)]))[0].app_user_id).toBe('app-rune');
        expect((await getLatestSyncRun(h.env))?.counts?.sessionsRevoked).toBe(4);
        expect((await h.run()).counts.usersDisabled).toBe(0); // counted once
      }));

    it('re-applied every run for linked rollekatalog rows only: never an unlinked or a source=local row', () =>
      withHarness(async (h) => {
        await h.run();
        await linkWithSessions(h.c, [['app-sofie', 5]]); // sofie.s is disabled upstream from the start
        await addUser(h.c, 'app-local');
        await addSessions(h.c, 'app-local');
        await h.c.query(`INSERT INTO directory_users (name, source, disabled, app_user_id) VALUES ('Lokal', 'local', true, 'app-local')`);
        expect((await h.run()).counts).toMatchObject({ usersDisabled: 0, usersUpserted: 0, sessionsRevoked: 2 });
        await addSessions(h.c, 'app-sofie', 1); // somehow logged in again
        expect((await h.run()).counts.sessionsRevoked).toBe(1);
        expect((await h.run()).counts.sessionsRevoked).toBe(0);
        expect([await sessionCount(h.c, 'app-sofie'), await sessionCount(h.c, 'app-local')]).toEqual([0, 2]);
      }));

    it('an aborted run revokes nothing, even for an already disabled linked user; forced, it applies', () =>
      withHarness(async (h) => {
        await h.run();
        await linkWithSessions(h.c, [['app-sofie', 5], ['app-rune', 9]]);
        mock.setData({ users: [] });
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'empty_response' });
        keepOnly('mette.e', 'jens.t');
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold', counts: { sessionsRevoked: 0 } });
        expect(await count(h.c, 'sessions')).toBe(4);
        expect((await h.run({ force: true })).counts.sessionsRevoked).toBe(4);
      }));

    it('a failure later in the transaction rolls the session delete back with everything else', () =>
      withHarness(async (h) => {
        await h.run();
        await linkWithSessions(h.c, [['app-rune', 9]]);
        const before = await snapshot(h.c);
        // A deferred constraint trigger fires at COMMIT, after the session delete (the last statement).
        await boom(h, `CONSTRAINT TRIGGER boom AFTER DELETE ON "${h.schema}".sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW`);
        without('rune.a');
        expect(await h.run()).toMatchObject({ status: 'error', errorCode: 'db_error', counts: { sessionsRevoked: 0 } });
        expect([await sessionCount(h.c, 'app-rune'), await snapshot(h.c)]).toEqual([2, before]);
      }));
  });

  it('app_user_id survives a re-sync while name, email and ids are refreshed', () =>
    withHarness(async (h) => {
      await h.run();
      await addUser(h.c, 'app-anne');
      await h.c.query('UPDATE directory_users SET app_user_id = $1 WHERE uuid = $2', ['app-anne', U(3)]);
      withUser('anne.p', { name: 'Anne Omdøbt', email: 'anne.ny@example.dk', userId: 'anne.ny' });
      expect((await h.run()).counts.usersUpserted).toBe(1);
      expect((await rows(h.c, 'SELECT name, email, ext_user_id, app_user_id FROM directory_users WHERE uuid = $1', [U(3)]))[0]).toEqual({
        name: 'Anne Omdøbt',
        email: 'anne.ny@example.dk',
        ext_user_id: 'anne.ny',
        app_user_id: 'app-anne',
      });
      expect(await roleRows(h.c, 3)).toHaveLength(2); // still joined by extUuid
    }));

  it('never touches source=local rows, and a local ext_uuid does not break the sync', () =>
    withHarness(async (h) => {
      await addUser(h.c, 'app-local');
      const unit = (await rows(h.c, `INSERT INTO org_units (name, source) VALUES ('Lokal enhed', 'local') RETURNING uuid`))[0].uuid;
      // A local user that also claims the ext_uuid of Rollekatalog's mette.e.
      const user = (await rows(h.c, `INSERT INTO directory_users (name, source, app_user_id, ext_uuid, ext_user_id) VALUES ('Lokal', 'local', 'app-local', $1, 'lokal') RETURNING uuid`, [E(1)]))[0].uuid;
      await h.c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source) VALUES ($1, 'bygger', 'local')`, [user]);
      await h.c.query(`INSERT INTO org_unit_members (directory_user_uuid, org_unit_uuid) VALUES ($1, $2)`, [user, unit]);
      const local = async () => ({
        user: await rows(h.c, 'SELECT * FROM directory_users WHERE uuid = $1', [user]),
        unit: await rows(h.c, 'SELECT * FROM org_units WHERE uuid = $1', [unit]),
        ra: await rows(h.c, `SELECT * FROM role_assignments WHERE source = 'local'`),
        members: await rows(h.c, 'SELECT * FROM org_unit_members WHERE directory_user_uuid = $1', [user]),
      });
      const before = await local();
      expect((await h.run()).status).toBe('success');
      without('ida.l'); // so the disable and delete paths run too
      await h.run();
      expect(await local()).toEqual(before);
      expect((await rows(h.c, 'SELECT ext_uuid, ext_user_id FROM directory_users WHERE uuid = $1', [U(1)]))[0]).toEqual({ ext_uuid: null, ext_user_id: 'mette.e' });
    }));

  it('a rollekatalog row that held an ext_uuid someone else now owns lets go of it', () =>
    withHarness(async (h) => {
      await h.run();
      withUser('rune.a', { uuid: U(90) }); // re-created upstream under a new uuid, same ext_uuid
      expect((await h.run({ force: true })).status).toBe('success');
      expect(await rows(h.c, 'SELECT uuid, ext_uuid, disabled FROM directory_users WHERE uuid IN ($1, $2) ORDER BY uuid', [U(9), U(90)])).toEqual([
        { uuid: U(9), ext_uuid: null, disabled: true },
        { uuid: U(90), ext_uuid: E(9), disabled: false },
      ]);
    }));

  it('a failure in the middle of the transaction leaves the mirror exactly as it was, records db_error without the message, and frees the lock', () =>
    withHarness(async (h) => {
      await h.run();
      const before = await snapshot(h.c);
      // Fires on the assignment DELETE, after users and units were already written.
      await boom(h, `TRIGGER boom BEFORE DELETE ON "${h.schema}".role_assignments FOR EACH ROW`);
      withUser('jens.t', { name: 'Skal ikke gemmes' });
      mapAssignments((a) => (a.userId === 'sofie.s' ? { ...a, assignments: [] } : a));
      expect(await h.run()).toMatchObject({ status: 'error', errorCode: 'db_error', counts: { usersUpserted: 0 } });
      expect(await snapshot(h.c)).toEqual(before);
      const latest = await getLatestSyncRun(h.env);
      expect(latest).toMatchObject({ status: 'failed', errorCode: 'db_error' });
      expect(JSON.stringify(latest)).not.toContain('boom');
      await h.c.query(`DROP TRIGGER boom ON "${h.schema}".role_assignments`);
      expect((await h.run()).status).toBe('success');
    }));

  describe('advisory lock', () => {
    it('another session holding this schema\'s lock gives already_running without a run row, fetch or change; other schemas\' locks do not block', () =>
      withHarness(async (h) => {
        const holder = new Client({ connectionString: process.env.TEST_DATABASE_URL });
        await holder.connect();
        opened.push(holder);
        const lock = (schema: string) => holder.query('SELECT pg_advisory_lock(hashtext($1)::bigint)', [`os2taletiltekst.rollekatalog.sync:${schema}`]);
        await lock('some_other_schema');
        await lock(h.schema);
        expect(await h.run()).toMatchObject({ status: 'already_running', runId: null, errorCode: 'already_running' });
        expect([await count(h.c, 'sync_runs'), await count(h.c, 'directory_users'), mock.requests.length]).toEqual([0, 0, 0]);
        await holder.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [`os2taletiltekst.rollekatalog.sync:${h.schema}`]);
        expect((await h.run()).status).toBe('success');
      }));

    it('two overlapping runs: one syncs, the other is already_running', () =>
      withHarness(async (h) => {
        mock.setFaults([{ match: '/api/organisation/v3', delayMs: 400, times: 1 }]);
        const first = h.run();
        await new Promise((r) => setTimeout(r, 150));
        expect((await h.run()).status).toBe('already_running');
        expect((await first).status).toBe('success');
        expect(await count(h.c, 'sync_runs')).toBe(1);
      }));
  });

  describe('guards', () => {
    it('an empty response (no users, or no org units even when forced) aborts after organisation v3 and changes nothing', () =>
      withHarness(async (h) => {
        await h.run();
        const before = await snapshot(h.c);
        mock.setData({ users: [] });
        mock.clearRequests();
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'empty_response' });
        expect(mock.requests.map((q) => q.path)).toEqual(['/api/organisation/v3']);
        mock.resetData();
        mock.setData({ orgUnits: [] });
        expect(await h.run({ force: true })).toMatchObject({ status: 'aborted', errorCode: 'empty_response' });
        expect(await snapshot(h.c)).toEqual(before);
        expect(await getLatestSyncRun(h.env)).toMatchObject({ status: 'failed', errorCode: 'empty_response' });
      }));

    it('disabling too many users aborts with nothing changed; force applies it', () =>
      withHarness(async (h) => {
        await h.run();
        const before = await snapshot(h.c);
        keepOnly('mette.e', 'jens.t'); // 6 of 8 enabled users
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold', counts: { usersDisabled: 0 } });
        expect(await snapshot(h.c)).toEqual(before);
        expect((await h.run({ trigger: 'manual', force: true })).counts.usersDisabled).toBe(6); // sofie.s was already disabled
        expect(await count(h.c, 'directory_users', 'disabled = false')).toBe(2);
      }));

    it('removing too many ELEVATED roles aborts although the total ratio is within the limit; so does removing all; force applies', () =>
      withHarness(async (h) => {
        await h.run();
        // Three users lose every elevated role but keep bruger: 3/11 of all rows, 3/8 of the elevated ones.
        const stripped = ['mette.e', 'rune.a', 'jens.t'];
        mapAssignments((a) => (stripped.includes(a.userId) ? { ...a, assignments: a.assignments.filter((x) => x.roleIdentifier === 'bruger') } : a));
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
        expect(await count(h.c, 'role_assignments')).toBe(11);
        expect((await h.run({ force: true })).counts.assignmentsRemoved).toBe(3);
        expect(await count(h.c, 'role_assignments', `role_key <> 'bruger'`)).toBe(5);
        mock.setData({ roleAssignments: [] });
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
        expect((await h.run({ force: true })).counts.assignmentsRemoved).toBe(8);
      }));

    it('an assignment entry that turns invalid drops its whole role group, which counts as an elevated removal', () =>
      withHarness(async (h) => {
        await h.run();
        // anne.p's broken bygger entry plus mette.e and rune.a gone: 3 of 8 elevated rows.
        mapAssignments((a) => {
          if (a.userId === 'anne.p') return { ...a, assignments: [...a.assignments, { roleIdentifier: 'bygger', roleConstraintValues: 'broken' }] };
          return a.userId === 'mette.e' || a.userId === 'rune.a' ? { ...a, assignments: [] } : a;
        });
        expect(await h.run()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
        expect(await count(h.c, 'role_assignments')).toBe(11);
      }));
  });

  it('org tree: an orphan gets a NULL parent, cycles are never stored, a moved unit is updated and a vanished one stays (stale)', () =>
    withHarness(async (h) => {
      const d = fixtureData();
      const extra = (n: number, parent: string | null) => ({ uuid: O(n), name: `Ekstra ${n}`, parentOrgUnitUuid: parent });
      mock.setData({ orgUnits: [...d.orgUnits, extra(20, O(99)), extra(21, O(22)), extra(22, O(21)), extra(23, O(23)), extra(24, O(22))] });
      expect((await h.run()).counts).toMatchObject({ orgUnitsOrphaned: 1, orgUnitCyclesBroken: 2 });
      const parent = Object.fromEntries((await rows(h.c, 'SELECT uuid, parent_uuid FROM org_units')).map((u) => [u.uuid, u.parent_uuid]));
      expect([parent[O(20)], parent[O(21)], parent[O(22)], parent[O(23)], parent[O(24)]]).toEqual([null, null, O(21), null, O(22)]);

      h.clock.t += 60_000;
      mock.setData({
        orgUnits: (d.orgUnits as Array<{ uuid: string }>).filter((u) => u.uuid !== O(4)).map((u) => (u.uuid === O(5) ? { ...u, parentOrgUnitUuid: O(2) } : u)),
      });
      expect((await h.run({ force: true })).counts.orgUnitsUpserted).toBe(1);
      const t = Object.fromEntries((await rows(h.c, 'SELECT uuid, parent_uuid, synced_at FROM org_units')).map((u) => [u.uuid, u]));
      expect(t[O(5)].parent_uuid).toBe(O(2));
      expect(t[O(4)].synced_at.getTime()).toBeLessThan(t[O(1)].synced_at.getTime());
    }));

  it('memberships follow changes in both directions', () =>
    withHarness(async (h) => {
      await h.run();
      mock.setData({ users: fixtureData().users.map((u) => (u.userId === 'jens.t' ? { ...u, positions: [u.positions[0]] } : u)) });
      await h.run();
      expect([await count(h.c, 'org_unit_members', `directory_user_uuid = '${U(2)}'`), await count(h.c, 'org_unit_members')]).toEqual([1, 11]);
    }));

  it('configuration and Rollekatalog failures leave the mirror alone and close the run as failed with the short code', () =>
    withHarness(async (h) => {
      await h.c.query(`INSERT INTO sync_runs (started_at, status) VALUES ('2026-10-05T09:00:00Z', 'running')`);
      const first = await h.run();
      // A run left 'running' by a crash is closed when the next run holds the lock.
      expect(await rows(h.c, 'SELECT status, error_code FROM sync_runs WHERE id <> $1', [first.runId])).toEqual([{ status: 'failed', error_code: 'abandoned' }]);
      const before = await snapshot(h.c);
      vi.stubEnv('ROLLEKATALOG_MAX_RESPONSE_BYTES', '1048576');
      const cases: Array<[MockFault | Record<string, string>, string]> = [
        [{ match: '/api/organisation/v3', status: 503 }, 'server_error'],
        [{ match: '/api/read/', status: 403 }, 'forbidden'],
        [{ match: '/api/organisation/v3', invalidJson: true }, 'invalid_response'],
        [{ match: '/api/organisation/v3', oversize: { bytes: 2 * 1024 * 1024 } }, 'too_large'],
        [{ ROLLEKATALOG_URL: 'http://rollekatalog.example.dk' }, 'insecure_url'],
        [{ ROLLEKATALOG_URL: '' }, 'not_configured'],
      ];
      for (const [setup, code] of cases) {
        if ('match' in setup) mock.setFaults([setup as MockFault]);
        else for (const [k, v] of Object.entries(setup)) vi.stubEnv(k, v);
        expect(await h.run(), code).toMatchObject({ status: 'error', errorCode: code, counts: { usersUpserted: 0 } });
        expect(await getLatestSyncRun(h.env)).toMatchObject({ status: 'failed', errorCode: code });
      }
      expect(await snapshot(h.c)).toEqual(before);
    }));
});
