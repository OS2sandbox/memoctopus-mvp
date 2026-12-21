// Branch-level rules of the local access service against a fake runner. What needs real SQL
// (last-administrator count, cycles, races, linking) is in access-admin.pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));
// Rights and organisation changes are NOT audited (only denials are): a tripwire for every test.
const recordEvent = vi.fn();
vi.mock('@/lib/audit/record', () => ({ recordEvent: (...a: unknown[]) => recordEvent(...a) }));

import { ConflictError, NotFoundError, ReadOnlyModeError, ValidationError } from './access-errors';
import {
  createOrgUnit,
  deleteOrgUnit,
  grantRole,
  listAppUsersWithRoles,
  listOrgUnits,
  revokeAssignment,
  setOrgUnitMembers,
  updateOrgUnit,
} from './access-admin';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const DIR = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ASG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
type Rows = Array<Record<string, unknown>>;

/** First rule whose needle occurs in the SQL answers; anything else returns no rows. */
const fake = (...rules: Array<[string, Rows]>) =>
  makeFakeRunner((sql) => rules.find(([needle]) => sql.includes(needle))?.[1] ?? []);
const wrote = (calls: Array<{ sql: string }>) => calls.some((c) => /^(INSERT|UPDATE|DELETE)/.test(c.sql));

beforeEach(() => {
  vi.stubEnv('ACCESS_SOURCE', 'local');
  recordEvent.mockClear();
});
afterEach(() => {
  expect(recordEvent).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

const WRITES: Array<[string, (r: never) => Promise<unknown>]> = [
  ['grantRole', (r) => grantRole({ appUserId: 'u', roleKey: 'bruger', actorUserId: 'a' }, r)],
  ['revokeAssignment', (r) => revokeAssignment(ASG, 'a', r)],
  ['createOrgUnit', (r) => createOrgUnit({ name: 'x', actorUserId: 'a' }, r)],
  ['updateOrgUnit', (r) => updateOrgUnit(U1, { name: 'x' }, 'a', r)],
  ['deleteOrgUnit', (r) => deleteOrgUnit(U1, 'a', r)],
  ['setOrgUnitMembers', (r) => setOrgUnitMembers(U1, [], 'a', r)],
];

describe.each([
  ['rollekatalog mode', { ACCESS_SOURCE: 'rollekatalog' }, /Rollekatalog/],
  ['claims mode', { ACCESS_SOURCE: 'claims' }, /identitetsudbyderen/],
  ['ACCESS_LOCAL_ADMIN=false', { ACCESS_SOURCE: 'local', ACCESS_LOCAL_ADMIN: 'false' }, /slået fra/],
])('read-only in %s', (_label, env, message) => {
  it.each(WRITES)('%s answers read_only (409) without touching the database', async (_n, call) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const { runner, calls } = makeFakeRunner();
    const err = await call(runner as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReadOnlyModeError);
    expect(err).toMatchObject({ code: 'read_only', message: expect.stringMatching(message) });
    expect(calls).toHaveLength(0);
  });
});

describe('grantRole', () => {
  const input = { appUserId: 'app-1', roleKey: 'admin', actorUserId: 'admin-1' };
  const user: [string, Rows] = ['FROM public.users WHERE id = $1', [{ x: 1 }]];
  const dir = (disabled = false): [string, Rows] => ['SELECT uuid, app_user_id, disabled', [{ uuid: DIR, app_user_id: 'app-1', disabled }]];

  it('inserts a local row in the transaction and returns its view', async () => {
    const view = { assignment_id: ASG, role_key: 'admin', start_date: null, stop_date: '2030-01-01', assignment_source: 'local', active: true };
    const { runner, calls } = fake(user, dir(), ['INSERT INTO public.role_assignments', [{ id: ASG }]], ['FROM public.role_assignments ra', [view]]);
    expect(await grantRole(input, runner)).toEqual({ id: ASG, roleKey: 'admin', startDate: null, stopDate: '2030-01-01', source: 'local', active: true });
    expect(calls.filter((c) => c.sql !== 'BEGIN' && c.sql !== 'COMMIT').every((c) => c.tx)).toBe(true);
  });

  it.each([
    ['an unknown role, before any query', { roleKey: 'tt-god' }, /Ukendt rolle/],
    ['an invalid date', { roleKey: 'bruger', startDate: new Date(NaN) }, /Ugyldig dato/],
    ['stop <= start', { roleKey: 'bruger', startDate: new Date(5), stopDate: new Date(5) }, /Slutdato/],
  ])('400 for %s', async (_l, over, message) => {
    const { runner, calls } = makeFakeRunner();
    await expect(grantRole({ ...input, ...over }, runner)).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['user_not_found', []],
    ['user_not_found', [user]],
    ['user_disabled', [user, dir(true)]],
    ['already_assigned', [user, dir()]],
  ] as Array<[string, Array<[string, Rows]>]>)('refuses with %s, writing no role', async (code, rules) => {
    const { runner, calls } = fake(...rules);
    await expect(grantRole(input, runner)).rejects.toMatchObject({ code });
    expect(calls.at(-1)!.sql).toBe('ROLLBACK');
  });

  it.each([
    ['23503', ConflictError],
    ['23001', ConflictError],
    ['23514', ValidationError],
  ])('maps a late constraint violation %s to a typed error', async (code, cls) => {
    const { runner } = makeFakeRunner(() => {
      throw Object.assign(new Error('boom'), { code });
    });
    await expect(grantRole(input, runner)).rejects.toBeInstanceOf(cls);
  });

  it('rethrows any other database error', async () => {
    const { runner } = makeFakeRunner(() => {
      throw new Error('down');
    });
    await expect(grantRole(input, runner)).rejects.toThrow('down');
  });
});

describe('revokeAssignment', () => {
  const run = (row: Record<string, unknown> | null, otherAdmins: number) =>
    fake(
      ['FOR UPDATE OF ra', row ? [{ role_key: 'admin', source: 'local', app_user_id: 'admin-1', active: true, ...row }] : []],
      ['count(*)::int AS n', [{ n: otherAdmins }]],
    );

  it.each([
    ['someone else', 'admin-2', /Den sidste administrator/],
    ['the actor themself', 'admin-1', /din egen administratorrolle/],
  ])('refuses the last administrator (%s) and deletes nothing', async (_l, actor, message) => {
    const { runner, calls } = run({}, 0);
    await expect(revokeAssignment(ASG, actor, runner)).rejects.toMatchObject({ code: 'last_administrator', message: expect.stringMatching(message) });
    expect(wrote(calls)).toBe(false);
  });

  it.each([
    ['another administrator remains', {}, 1],
    ['the admin grant is already expired', { active: false }, 0],
    ['the role is not admin', { role_key: 'bygger' }, 0],
  ])('deletes when %s', async (_l, row, others) => {
    const { runner, sqls } = run(row, others);
    await revokeAssignment(ASG, 'admin-1', runner);
    expect(sqls()).toContain('DELETE FROM public.role_assignments WHERE id = $1::uuid');
  });

  it('refuses a synced row (not_local) and 404s a missing or malformed id', async () => {
    await expect(revokeAssignment(ASG, 'a', run({ source: 'rollekatalog' }, 5).runner)).rejects.toMatchObject({ code: 'not_local' });
    await expect(revokeAssignment(ASG, 'a', run(null, 0).runner)).rejects.toBeInstanceOf(NotFoundError);
    await expect(revokeAssignment('not-a-uuid', 'a', makeFakeRunner().runner)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('org units', () => {
  const unit = (over: Record<string, unknown> = {}) => ({ uuid: U1, name: 'Enhed', parent_uuid: null, source: 'local', ...over });

  it('createOrgUnit trims the name, checks the parent and validates before any query', async () => {
    const ok = fake(['FOR SHARE', [{ x: 1 }]], ['INSERT INTO public.org_units', [unit({ uuid: U2, name: 'A', parent_uuid: U1 })]]);
    expect(await createOrgUnit({ name: '  A ', parentUuid: U1, actorUserId: 'a' }, ok.runner)).toEqual({
      uuid: U2, name: 'A', parentUuid: U1, source: 'local', memberCount: 0,
    });
    expect(ok.calls.find((c) => c.sql.startsWith('INSERT'))!.params).toEqual(['A', U1]);

    await expect(createOrgUnit({ name: 'A', parentUuid: U1, actorUserId: 'a' }, fake().runner)).rejects.toMatchObject({ code: 'parent_not_found' });
    const none = makeFakeRunner();
    await expect(createOrgUnit({ name: '   ', actorUserId: 'a' }, none.runner)).rejects.toMatchObject({ code: 'name_required' });
    await expect(createOrgUnit({ name: 'x'.repeat(201), actorUserId: 'a' }, none.runner)).rejects.toMatchObject({ code: 'name_too_long' });
    await expect(createOrgUnit({ name: 'A', parentUuid: 'nope', actorUserId: 'a' }, none.runner)).rejects.toMatchObject({ code: 'invalid_parent' });
    expect(none.calls).toHaveLength(0);
  });

  describe('updateOrgUnit', () => {
    const run = (patch: { name?: string; parentUuid?: string | null }, cur: Record<string, unknown>, cyclic = false) => {
      const f = fake(
        ['WITH RECURSIVE ancestors', cyclic ? [{ x: 1 }] : []],
        ['FOR SHARE', [{ x: 1 }]],
        ['FOR UPDATE', [cur]],
        ['UPDATE public.org_units', [{ ...cur, ...patch, parent_uuid: 'parentUuid' in patch ? patch.parentUuid : cur.parent_uuid }]],
      );
      return { ...f, result: updateOrgUnit(String(cur.uuid), patch, 'a', f.runner) };
    };

    it('refuses a move under its own descendant (cycle) and writes nothing', async () => {
      const { result, calls } = run({ parentUuid: U2 }, unit(), true);
      await expect(result).rejects.toMatchObject({ code: 'cycle' });
      expect(wrote(calls)).toBe(false);
    });

    it('moves under another unit, renames, makes a root, and skips a no-op', async () => {
      await expect(run({ parentUuid: U2, name: 'Ny' }, unit()).result).resolves.toMatchObject({ parentUuid: U2, name: 'Ny' });
      const root = run({ parentUuid: null }, unit({ parent_uuid: U2 }));
      await expect(root.result).resolves.toMatchObject({ parentUuid: null });
      expect(root.sqls().some((s) => s.includes('WITH RECURSIVE'))).toBe(false);
      const noop = run({ name: 'Enhed' }, unit());
      await noop.result;
      expect(wrote(noop.calls)).toBe(false);
    });

    it('refuses bad input before any query', async () => {
      const { runner, calls } = makeFakeRunner();
      await expect(updateOrgUnit(U1, { parentUuid: U1 }, 'a', runner)).rejects.toMatchObject({ code: 'self_parent' });
      await expect(updateOrgUnit(U1, {}, 'a', runner)).rejects.toMatchObject({ code: 'empty_patch' });
      await expect(updateOrgUnit(U1, { parentUuid: 'nope' }, 'a', runner)).rejects.toMatchObject({ code: 'invalid_parent' });
      await expect(updateOrgUnit('nope', { name: 'x' }, 'a', runner)).rejects.toBeInstanceOf(NotFoundError);
      expect(calls).toHaveLength(0);
    });

    it('404 for a missing unit or parent, 409 for a synced unit', async () => {
      await expect(updateOrgUnit(U1, { name: 'x' }, 'a', fake().runner)).rejects.toBeInstanceOf(NotFoundError);
      await expect(updateOrgUnit(U1, { name: 'x' }, 'a', fake(['FOR UPDATE', [unit({ source: 'rollekatalog' })]]).runner)).rejects.toMatchObject({ code: 'not_local' });
      await expect(updateOrgUnit(U1, { parentUuid: U2 }, 'a', fake(['FOR UPDATE', [unit()]]).runner)).rejects.toMatchObject({ code: 'parent_not_found' });
    });
  });

  it.each([
    ['not_local', { source: 'rollekatalog' }],
    ['has_children', { children: true }],
    ['has_template_targets', { targeted: true }],
  ])('deleteOrgUnit refuses with %s and deletes nothing', async (code, over: { source?: string; children?: boolean; targeted?: boolean }) => {
    const { runner, calls } = fake(
      ['SELECT source FROM public.org_units', [{ source: over.source ?? 'local' }]],
      ['WHERE parent_uuid', over.children ? [{ x: 1 }] : []],
      ['FROM public.central_template_targets', over.targeted ? [{ x: 1 }] : []],
    );
    await expect(deleteOrgUnit(U1, 'a', runner)).rejects.toMatchObject({ code });
    expect(wrote(calls)).toBe(false);
  });

  it('deleteOrgUnit deletes an untargeted leaf and 404s a missing or malformed one', async () => {
    const { runner, sqls } = fake(['SELECT source FROM public.org_units', [{ source: 'local' }]]);
    await deleteOrgUnit(U1, 'a', runner);
    expect(sqls()).toContain('DELETE FROM public.org_units WHERE uuid = $1::uuid');
    await expect(deleteOrgUnit(U1, 'a', fake().runner)).rejects.toBeInstanceOf(NotFoundError);
    await expect(deleteOrgUnit('nope', 'a', fake().runner)).rejects.toBeInstanceOf(NotFoundError);
  });

  describe('setOrgUnitMembers', () => {
    const D1 = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
    const D2 = 'd2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2';
    const run = (wanted: string[], existing: string[], known = wanted, linked = wanted) =>
      fake(
        ['SELECT source FROM public.org_units', [{ source: 'local' }]],
        ['SELECT id FROM public.users', known.map((id) => ({ id }))],
        ['SELECT uuid, app_user_id, disabled', linked.map((id, i) => ({ uuid: [D1, D2][i], app_user_id: id, disabled: false }))],
        ['SELECT directory_user_uuid FROM public.org_unit_members', existing.map((d) => ({ directory_user_uuid: d }))],
      );

    it('diffs the membership: removes the missing, adds the new (duplicates collapse)', async () => {
      const { runner, calls } = run(['a1'], [D2]);
      await setOrgUnitMembers(U1, ['a1', 'a1'], 'admin', runner);
      expect(calls.find((c) => c.sql.startsWith('DELETE FROM public.org_unit_members'))!.params).toEqual([U1, [D2]]);
      expect(calls.find((c) => c.sql.startsWith('INSERT INTO public.org_unit_members'))!.params).toEqual([U1, [D1]]);
    });

    it.each([
      ['unknown', ['a1', 'ghost'], ['a1'], ['a1', 'ghost']],
      ['not linked', ['a1'], ['a1'], []],
    ])('404 when an app user is %s, before writing members', async (_l, wanted, known, linked) => {
      const { runner, calls } = run(wanted, [], known, linked);
      await expect(setOrgUnitMembers(U1, wanted, 'x', runner)).rejects.toMatchObject({ code: 'user_not_found' });
      expect(calls.some((c) => /^(INSERT|DELETE)[^]*org_unit_members/.test(c.sql))).toBe(false);
    });

    it('409 for a synced unit, 404 for a missing one, 400 for too many members', async () => {
      await expect(setOrgUnitMembers(U1, [], 'a', fake(['SELECT source FROM public.org_units', [{ source: 'rollekatalog' }]]).runner)).rejects.toMatchObject({ code: 'not_local' });
      await expect(setOrgUnitMembers(U1, [], 'a', fake().runner)).rejects.toBeInstanceOf(NotFoundError);
      await expect(setOrgUnitMembers('nope', [], 'a', fake().runner)).rejects.toBeInstanceOf(NotFoundError);
      const many = Array.from({ length: 1001 }, (_, i) => `u${i}`);
      await expect(setOrgUnitMembers(U1, many, 'a', fake().runner)).rejects.toMatchObject({ code: 'too_many_members' });
    });
  });
});

describe('listing', () => {
  it('listAppUsersWithRoles groups role rows per user, escapes LIKE wildcards and caps the limit', async () => {
    const user = { id: 'u1', name: 'Anna', email: 'a@x.dk', directory_user_uuid: DIR, disabled: false };
    const role = { assignment_id: ASG, role_key: 'admin', start_date: null, stop_date: new Date('2030-01-01T00:00:00Z'), assignment_source: 'local', active: true };
    const { runner, calls } = makeFakeRunner(() => [
      { ...user, ...role },
      { ...user, ...role, assignment_id: U1, stop_date: null },
      { id: 'u2', name: 'Bo', email: 'b@x.dk', directory_user_uuid: null, disabled: false, assignment_id: null },
    ]);
    const { users, truncated } = await listAppUsersWithRoles({ q: '50%_x', limit: 99999 }, runner);
    expect(truncated).toBe(false);
    expect(users.map((u) => [u.id, u.roles.length])).toEqual([['u1', 2], ['u2', 0]]);
    expect(users[0].roles[0].stopDate).toBe('2030-01-01T00:00:00.000Z');
    expect(calls[0].params).toEqual(['%50\\%\\_x%', 501]);
  });

  it('listOrgUnits maps rows with their member counts', async () => {
    const { runner } = makeFakeRunner(() => [{ uuid: U2, name: 'B', parent_uuid: U1, source: 'local', member_count: 3 }]);
    expect(await listOrgUnits(runner)).toEqual([{ uuid: U2, name: 'B', parentUuid: U1, source: 'local', memberCount: 3 }]);
  });
});
