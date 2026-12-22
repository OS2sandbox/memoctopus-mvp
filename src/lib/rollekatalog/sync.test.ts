// planMirror (pure) and runSync against a scripted connection: the run's control flow and what it
// reports. Real SQL, rollback, the lock and session deletion are proven in sync.pg.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));
vi.mock('@/lib/audit/record', () => ({ recordEvent: vi.fn(), recordServerEvent: vi.fn() }));

import { makeFakeSyncEnv, type FakeReply } from '@/test/fake-sync-env';
import { recordEvent } from '@/lib/audit/record';
import { createRollekatalogClient } from './client';
import { mapToMirror, type MirrorSet } from './mapper';
import { fixtureData, startMockRollekatalog, type MockRollekatalog } from './mock-server';
import { organisationSchema, roleAssignmentsSchema } from './schemas';
import { exceedsRemovalThreshold, orgOnlyMirror, planMirror, runSync, type ExistingMirror } from './sync';
import type { SyncEnv } from './sync-run';

const U = (n: number) => `7e5e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const O = (n: number) => `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E = (n: number) => `9d3c0000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fixtureMirror(): MirrorSet {
  const d = fixtureData();
  const organisation = organisationSchema.parse({ users: d.users, orgUnits: d.orgUnits });
  return mapToMirror({ organisation, assignments: roleAssignmentsSchema.parse(d.roleAssignments) }, { globalRoles: ['admin'] });
}
const EMPTY: ExistingMirror = { users: [], orgUnits: [], assignments: [], members: [], extHolders: [] };
/** What the mirror holds after applying `mirror`: lets a test change one thing and re-plan. */
const existingFrom = (m: MirrorSet): ExistingMirror => ({
  users: m.users.map((u) => ({ ...u })),
  orgUnits: m.orgUnits.map((u) => ({ ...u })),
  assignments: m.assignments.map((a, i) => ({ id: `a${i}`, ...a })),
  members: m.members.map((x) => ({ ...x })),
  extHolders: [],
});
const withUser = (m: MirrorSet, n: number, change: object): MirrorSet => ({ ...m, users: m.users.map((u) => (u.uuid === U(n) ? { ...u, ...change } : u)) });

describe('exceedsRemovalThreshold', () => {
  it.each([
    [5, 0, 30, false], // nothing there to lose
    [0, 10, 0, false],
    [1, 10, 0, true],
    [3, 10, 30, false], // exactly the limit is allowed
    [4, 10, 30, true],
    [1, 2, 30, true], // a small elevated base trips on one removal
    [10, 10, 100, false],
  ])('removed=%i base=%i percent=%i -> %s', (removed, base, percent, expected) => {
    expect(exceedsRemovalThreshold(removed, base, percent)).toBe(expected);
  });
});

describe('planMirror', () => {
  it('a first sync inserts everything, parents first, carries the mapper counts and removes nothing', () => {
    const mirror = fixtureMirror();
    mirror.stats = { ...mirror.stats, usersSkippedInvalid: 2, membershipsSkippedInvalid: 4 };
    const plan = planMirror(EMPTY, mirror, 'full');
    expect(plan.orgUnits.insert.map((u) => u.uuid)).toEqual([O(1), O(2), O(4), O(3), O(5)]);
    expect(plan.counts).toMatchObject({ usersUpserted: 9, orgUnitsUpserted: 5, assignmentsUpserted: 11, assignmentsRemoved: 0, usersSkippedInvalid: 2, membershipsSkippedInvalid: 4 });
    expect(Object.values(plan.removal).every((r) => r.removed === 0 && r.base === 0)).toBe(true);
  });

  it('an unchanged mirror plans no writes, and planning never mutates its inputs', () => {
    const mirror = fixtureMirror();
    const existing = existingFrom(mirror);
    const snapshot = JSON.stringify({ mirror, existing });
    const plan = planMirror(existing, mirror, 'full');
    expect([plan.users, plan.orgUnits, plan.members, plan.assignments]).toEqual([
      { insert: [], update: [], disable: [], releaseExt: [] },
      { insert: [], update: [] },
      { insert: [], remove: [] },
      { insert: [], remove: [] },
    ]);
    planMirror(existing, { ...mirror, users: mirror.users.slice(2) }, 'full');
    expect(JSON.stringify({ mirror, existing })).toBe(snapshot);
  });

  it.each([[{ name: 'Nyt' }], [{ email: null }], [{ extUserId: 'ny' }], [{ extUuid: E(77) }]])('a changed user field %j is an update', (change) => {
    const mirror = fixtureMirror();
    expect(planMirror(existingFrom(mirror), withUser(mirror, 1, change), 'full').users.update.map((u) => u.uuid)).toEqual([U(1)]);
  });

  it('a user missing upstream is disabled once (one already disabled is not counted); turning disabled counts, re-enabling does not', () => {
    const mirror = fixtureMirror();
    const gone = planMirror(existingFrom(mirror), { ...mirror, users: mirror.users.filter((u) => u.uuid !== U(9) && u.uuid !== U(5)) }, 'full');
    expect([gone.users.disable, gone.counts.usersDisabled, gone.removal.users]).toEqual([[U(9)], 1, { removed: 1, base: 8 }]);
    const off = withUser(mirror, 7, { disabled: true });
    const plan = planMirror(existingFrom(mirror), off, 'full');
    expect([plan.counts.usersUpserted, plan.counts.usersDisabled, plan.removal.users.removed]).toEqual([1, 1, 1]);
    const back = planMirror(existingFrom(off), mirror, 'full');
    expect([back.counts.usersUpserted, back.counts.usersDisabled, back.removal.users.removed]).toEqual([1, 0, 0]);
  });

  it('org units: a changed name or parent is an update; a unit missing upstream is never deleted', () => {
    const mirror = fixtureMirror();
    for (const change of [{ name: 'Nyt' }, { parentUuid: O(4) }]) {
      const fetched = { ...mirror, orgUnits: mirror.orgUnits.map((u) => (u.uuid === O(1) ? { ...u, ...change } : u)) };
      expect(planMirror(existingFrom(mirror), fetched, 'full').orgUnits.update.map((u) => u.uuid)).toEqual([O(1)]);
    }
    expect(planMirror(existingFrom(mirror), { ...mirror, orgUnits: mirror.orgUnits.slice(1) }, 'full').orgUnits).toEqual({ insert: [], update: [] });
  });

  it('assignments and members are diffed both ways; elevated removals are judged apart from the bruger rows', () => {
    const mirror = fixtureMirror();
    const existing = existingFrom(mirror);
    existing.members.push({ directoryUserUuid: U(1), orgUnitUuid: O(5) });
    const elevated = mirror.assignments.filter((a) => a.roleKey !== 'bruger');
    const bruger = mirror.assignments.filter((a) => a.roleKey === 'bruger');
    const fetched = { ...mirror, members: mirror.members.slice(1), assignments: [...bruger, ...elevated.slice(3), { directoryUserUuid: U(7), roleKey: 'bruger' as const }] };
    const plan = planMirror(existing, fetched, 'full');
    expect([plan.members.remove.length, plan.members.insert.length]).toEqual([2, 0]);
    expect([plan.assignments.insert.length, plan.assignments.remove.length]).toEqual([1, 3]);
    // 3 of 11 is within 30 %, 3 of 8 elevated rows is not.
    expect(plan.removal.assignments).toEqual({ removed: 3, base: 11 });
    expect(plan.removal.elevatedAssignments).toEqual({ removed: 3, base: 8 });
    expect(planMirror(existing, { ...mirror, assignments: elevated }, 'full').removal.elevatedAssignments).toEqual({ removed: 0, base: 8 });
  });

  it('ext_uuid (UNIQUE): a local holder keeps it, a rollekatalog holder under another uuid releases it, the owner is left alone', () => {
    const mirror = fixtureMirror();
    const holder = (uuid: string, source: string) => ({ ...EMPTY, extHolders: [{ uuid, extUuid: E(1), source }] });
    const local = planMirror(holder('local-1', 'local'), mirror, 'full');
    expect([local.users.insert.find((u) => u.uuid === U(1))?.extUuid, local.users.releaseExt]).toEqual([null, []]);
    const moved = planMirror(holder('old-uuid', 'rollekatalog'), mirror, 'full');
    expect([moved.users.insert.find((u) => u.uuid === U(1))?.extUuid, moved.users.releaseExt]).toEqual([E(1), ['old-uuid']]);
    const own = planMirror({ ...existingFrom(mirror), extHolders: holder(U(1), 'rollekatalog').extHolders }, mirror, 'full');
    expect([own.users.releaseExt, own.users.update]).toEqual([[], []]);
  });
});

// ─── runSync against a scripted connection ─────────────────────────────────

const RUN_ID = '3f9a8c1e-0000-4000-8000-000000000001';
const ok = (row: Record<string, unknown>): FakeReply => ({ rows: [row], rowCount: 1 });
const FINISH = 'SET status = $2';
function fake(over: (sql: string) => FakeReply = () => undefined) {
  return makeFakeSyncEnv((sql) => {
    const o = over(sql);
    if (o !== undefined) return o;
    if (sql.includes('advisory')) return ok({ ok: true });
    if (sql.includes('INSERT INTO "public".sync_runs')) return ok({ id: RUN_ID });
    return undefined;
  });
}
const lockHeld = (s: string) => (s.includes('pg_try_advisory_lock') ? ok({ ok: false }) : undefined);

let mock: MockRollekatalog;
beforeAll(async () => {
  mock = await startMockRollekatalog();
});
afterAll(() => mock.close());
beforeEach(() => {
  mock.resetData();
  mock.setFaults([]);
  mock.clearRequests();
  vi.stubEnv('ROLLEKATALOG_URL', mock.url);
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', mock.readKey);
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', mock.orgKey);
  vi.mocked(recordEvent).mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
const run = (env: SyncEnv, force = false) =>
  runSync({ trigger: 'cron', kind: 'full', force }, { env, now: () => new Date('2026-10-05T10:00:00Z'), client: createRollekatalogClient({ backoffMs: 1, sleep: async () => {} }) });
const finished = (f: ReturnType<typeof fake>) => f.log.find((l) => l.sql.includes(FINISH));

describe('organisation only (claims mode: roles come from the login)', () => {
  it('orgOnlyMirror keeps a user disabled upstream enabled, drops their memberships and every assignment', () => {
    const mirror = withUser(fixtureMirror(), 7, { disabled: true });
    expect(mirror.members.some((m) => m.directoryUserUuid === U(7))).toBe(true);
    const org = orgOnlyMirror(mirror);
    expect(org.users.find((u) => u.uuid === U(7))?.disabled).toBe(false);
    expect(org.users.every((u) => !u.disabled)).toBe(true);
    expect(org.members.some((m) => m.directoryUserUuid === U(7))).toBe(false);
    expect(org.members.length).toBeGreaterThan(0);
    expect(org.assignments).toEqual([]);
    expect(mirror.assignments.length).toBeGreaterThan(0);
  });

  it('planMirror never disables a user missing upstream (only their memberships go) and never touches assignments', () => {
    const full = fixtureMirror();
    const existing = existingFrom(full);
    const org = orgOnlyMirror({ ...full, users: full.users.filter((u) => u.uuid !== U(9)) });
    const plan = planMirror(existing, { ...org, members: org.members.filter((m) => m.directoryUserUuid !== U(9)) }, 'org_only');
    expect(plan.users.disable).toEqual([]);
    expect(plan.counts.usersDisabled).toBe(0);
    expect(plan.assignments).toEqual({ insert: [], remove: [] });
    expect(plan.counts).toMatchObject({ assignmentsUpserted: 0, assignmentsRemoved: 0 });
    // Two of everybody who sat in a unit now sit in none: U(9), and U(5), disabled upstream.
    expect(plan.removal.users).toEqual({ removed: 2, base: new Set(existing.members.map((m) => m.directoryUserUuid)).size });
    expect(plan.removal.assignments.removed).toBe(0);
    const removed = plan.members.remove.map((m) => m.directoryUserUuid);
    // U(9) is gone upstream; any other removal belongs to a user Rollekatalog marks disabled.
    const disabledUpstream = new Set(full.users.filter((u) => u.disabled).map((u) => u.uuid));
    expect(removed).toContain(U(9));
    expect(removed.every((u) => u === U(9) || disabledUpstream.has(u))).toBe(true);
    // The same input in a full sync disables the user and removes every assignment.
    const fullPlan = planMirror(existing, { ...org, members: org.members.filter((m) => m.directoryUserUuid !== U(9)) }, 'full');
    expect(fullPlan.users.disable).toEqual([U(9)]);
    expect(fullPlan.assignments.remove.length).toBe(existing.assignments.length);
  });

  it('runSync org_only needs only the URL and the ORG key, fetches the organisation only, and writes no role or session', async () => {
    vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
    const f = fake((s) => (s.startsWith('DELETE FROM "public".sessions') ? { rows: [], rowCount: 3 } : undefined));
    const r = await runSync(
      { trigger: 'cron', kind: 'org_only' },
      { env: f.env, now: () => new Date('2026-10-05T10:00:00Z'), client: createRollekatalogClient({ backoffMs: 1, sleep: async () => {} }) },
    );
    expect(r).toMatchObject({ status: 'success', errorCode: null });
    expect(r.counts).toMatchObject({ usersUpserted: 9, orgUnitsUpserted: 5, assignmentsUpserted: 0, sessionsRevoked: 0, usersDisabled: 0 });
    expect(mock.requests.map((q) => q.path)).toEqual(['/api/organisation/v3']);
    const sqls = f.sqls();
    expect(sqls.some((s) => s.includes('"public".sessions'))).toBe(false);
    expect(sqls.some((s) => /^(INSERT INTO|UPDATE|DELETE FROM) "public"\.role_assignments/.test(s))).toBe(false);
    // The fixture's Sofie (U(5)) is disabled in Rollekatalog: she is written enabled (Entra decides access)
    // and gets no membership, so no unit template reaches her.
    const usersInsert = f.log.find((l) => l.sql.startsWith('INSERT INTO "public".directory_users'))!;
    const [uuids, , , , , disabled] = usersInsert.params as [string[], unknown, unknown, unknown, unknown, boolean[]];
    expect(uuids).toContain(U(5));
    expect(disabled.every((d) => d === false)).toBe(true);
    const membersInsert = f.log.find((l) => l.sql.startsWith('INSERT INTO "public".org_unit_members'))!;
    expect(JSON.stringify(membersInsert.params)).not.toContain(U(5));
  });
});

describe('runSync', () => {
  it('not configured (no URL, or one key missing): a failed run row with the code and nothing else', async () => {
    for (const name of ['ROLLEKATALOG_URL', 'ROLLEKATALOG_ORG_API_KEY']) {
      vi.stubEnv(name, '');
      const f = fake();
      expect(await run(f.env)).toMatchObject({ status: 'error', runId: RUN_ID, errorCode: 'not_configured' });
      expect(f.sqls()).toHaveLength(1);
      expect(f.sqls()[0]).toContain("'failed'");
      vi.unstubAllEnvs();
      vi.stubEnv('ROLLEKATALOG_URL', mock.url);
      vi.stubEnv('ROLLEKATALOG_READ_API_KEY', mock.readKey);
      vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', mock.orgKey);
    }
    expect(mock.requests).toHaveLength(0);
  });

  it('never throws, even when the database is down, and leaks no message', async () => {
    const r = await run({ schema: 'public', connect: async () => Promise.reject(new Error('connect ECONNREFUSED secret-host')) });
    expect(r).toMatchObject({ status: 'error', errorCode: 'unexpected', runId: null });
    expect(JSON.stringify(r)).not.toContain('secret-host');
  });

  it('a held lock answers already_running before any run row, fetch or write', async () => {
    const f = fake(lockHeld);
    expect(await run(f.env)).toMatchObject({ status: 'already_running', runId: null, errorCode: 'already_running' });
    expect([f.sqls().length, mock.requests.length]).toEqual([1, 0]);
    expect(f.released).toEqual([{ conn: 1, destroy: false }]);
  });

  it.each([
    ['a failed fetch', () => mock.setFaults([{ match: '/api/organisation/v3', status: 503 }]), 'error', 'server_error'],
    ['an empty response', () => mock.setData({ orgUnits: [] }), 'aborted', 'empty_response'],
    ['too many bad users', () => mock.setData({ users: [...fixtureData().users, ...[1, 2, 3, 4].map((n) => ({ ...fixtureData().users[0], uuid: `legacy-${n}` }))] }), 'error', 'invalid_response'],
    ['too many bad assignment rows', () => mock.setData({ roleAssignments: [...fixtureData().roleAssignments, 'a', 'b', 'c', 'd'] }), 'error', 'invalid_response'],
  ] as const)('%s: closes the run row with the code, never opens a transaction, still unlocks', async (_l, arrange, status, code) => {
    arrange();
    const f = fake();
    const r = await run(f.env);
    expect(r).toMatchObject({ status, runId: RUN_ID, errorCode: code, counts: expect.objectContaining({ usersSkippedInvalid: 0 }) });
    expect(f.sqls()).not.toContain('BEGIN');
    expect(finished(f)?.params?.[4]).toBe(code);
    expect(f.sqls().at(-1)).toContain('pg_advisory_unlock');
    if (code !== 'server_error' && code !== 'invalid_response') expect(mock.requests.map((q) => q.path)).toEqual(['/api/organisation/v3']);
  });

  it('applies in ONE transaction on its own connection while the lock connection is held, writes no app_user_id, audits nothing itself', async () => {
    const f = fake((s) => (s.startsWith('DELETE FROM "public".sessions') ? { rows: [], rowCount: 3 } : undefined));
    const r = await run(f.env);
    expect(r).toMatchObject({ status: 'success', runId: RUN_ID, errorCode: null });
    expect(r.counts).toMatchObject({ usersUpserted: 9, orgUnitsUpserted: 5, assignmentsUpserted: 11, sessionsRevoked: 3 });
    const sqls = f.sqls();
    const [begin, commit] = [sqls.indexOf('BEGIN'), sqls.indexOf('COMMIT')];
    const txConn = f.log[begin].conn;
    expect(new Set(f.log.slice(begin, commit + 1).map((l) => l.conn))).toEqual(new Set([txConn]));
    const lockConn = f.log.find((l) => l.sql.includes('pg_try_advisory_lock'))!.conn;
    expect(lockConn).not.toBe(txConn);
    expect(f.log.at(-1)).toMatchObject({ conn: lockConn, sql: expect.stringContaining('pg_advisory_unlock') });
    const writes = f.log.slice(begin, commit).filter((l) => /^(INSERT|UPDATE|DELETE)/.test(l.sql));
    expect(writes.some((l) => /app_user_id\s*=/.test(l.sql))).toBe(false);
    expect(JSON.parse(String(finished(f)?.params?.[3]))).toMatchObject({ sessionsRevoked: 3 });
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it('a few bad rows are dropped and counted, the run succeeds and the run row holds counts only', async () => {
    const d = fixtureData();
    mock.setData({
      users: [...d.users, { ...d.users[0], uuid: 'LEGACY-USER', name: 'Gammel' }],
      roleAssignments: [...d.roleAssignments, 'junk', { userId: 5 }],
    });
    const f = fake();
    const r = await run(f.env);
    expect(r.counts).toMatchObject({ usersUpserted: 9, usersSkippedInvalid: 1, assignmentRowsSkippedInvalid: 2, assignmentsUpserted: 11 });
    expect(JSON.stringify(finished(f)?.params)).not.toMatch(/LEGACY|Gammel/);
  });

  it('a failing statement rolls back as db_error, logs the SQLSTATE but never the message, and closes the run', async () => {
    const f = fake((s) => (s.startsWith('INSERT INTO "public".org_units') ? Object.assign(new Error('violates "secret-detail"'), { code: '23505' }) : undefined));
    const r = await run(f.env);
    expect(r).toMatchObject({ status: 'error', errorCode: 'db_error' });
    expect(f.sqls()).toContain('ROLLBACK');
    expect(f.sqls()).not.toContain('COMMIT');
    const logged = vi.mocked(console.warn).mock.calls.flat().join(' ');
    expect(JSON.stringify(r) + logged).not.toContain('secret-detail');
    expect(logged).toContain('23505');
    expect(finished(f)?.params?.[4]).toBe('db_error');
  });

  it('the removal threshold aborts inside the transaction before any write; force applies', async () => {
    const twenty = (s: string) =>
      s.includes('FROM "public".directory_users WHERE source = \'rollekatalog\'') && s.includes('"extUserId"')
        ? { rows: Array.from({ length: 20 }, (_, i) => ({ uuid: U(1000 + i), extUuid: null, extUserId: null, name: `x${i}`, email: null, disabled: false })), rowCount: 20 }
        : undefined;
    const f = fake(twenty);
    expect(await run(f.env)).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
    expect(f.sqls().some((s) => /^(INSERT INTO "public"\.directory_users|DELETE)/.test(s))).toBe(false);
    expect(f.sqls()).toContain('ROLLBACK');
    expect((await run(fake(twenty).env, true)).status).toBe('success');
  });

  it('a lock that cannot be released destroys its connection (ending the session drops the lock)', async () => {
    const f = fake((s) => (s.includes('pg_advisory_unlock') ? ok({ ok: false }) : undefined));
    await run(f.env);
    const lockConn = f.log.find((l) => l.sql.includes('pg_try_advisory_lock'))!.conn;
    expect(f.released.find((r) => r.conn === lockConn)).toEqual({ conn: lockConn, destroy: true });
  });
});
