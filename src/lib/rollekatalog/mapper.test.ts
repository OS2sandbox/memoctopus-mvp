import { describe, expect, it } from 'vitest';
import { mapToMirror, type MapperConfig, type MapperInput, type MirrorSet } from './mapper';
import { fixtureData } from './mock-server';
import { organisationSchema, roleAssignmentsSchema } from './schemas';

const U = (n: number) => `7e5e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const O = (n: number) => `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E = (n: number) => `9d3c0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OU = 'http://digital-identity.dk/constraints/orgunit/1';
const KLE_C = [{ constraintType: 'http://sts.kombit.dk/constraints/KLE/1', constraintValues: ['27.45.00'] }];
const DEFAULTS: MapperConfig = { globalRoles: ['admin'] };

/** Builds a payload that goes through the real schemas. */
const input = (over: { users?: unknown[]; orgUnits?: unknown[]; assignments?: unknown[] }): MapperInput => ({
  organisation: organisationSchema.parse({ users: over.users ?? [], orgUnits: over.orgUnits ?? [] }),
  assignments: roleAssignmentsSchema.parse(over.assignments ?? []),
});
const fixtureInput = () => {
  const d = fixtureData();
  return input({ users: d.users, orgUnits: d.orgUnits, assignments: d.roleAssignments });
};
const user = (n: number, extra: Record<string, unknown> = {}) => ({
  uuid: U(n),
  extUuid: E(n),
  userId: `user${n}`,
  name: `User ${n}`,
  email: null,
  disabled: false,
  positions: [],
  ...extra,
});
const unit = (n: number, parent: number | string | null, extra: Record<string, unknown> = {}) => ({
  uuid: O(n),
  name: `Unit ${n}`,
  parentOrgUnitUuid: typeof parent === 'number' ? O(parent) : parent,
  ...extra,
});
const entry = (n: number | null, userId: string, ...assignments: Array<Record<string, unknown>>) => ({ extUuid: n === null ? null : E(n), userId, assignments });
const role = (roleIdentifier: string, roleConstraintValues: unknown = []) => ({ roleIdentifier, roleConstraintValues });
const scoped = (...units: number[]) => [{ constraintType: OU, constraintValues: units.map(O) }];
const rolesOf = (set: MirrorSet, userUuid: string) =>
  set.assignments
    .filter((a) => a.directoryUserUuid === userUuid)
    .map((a) => a.roleKey)
    .sort();
const parentOf = (set: MirrorSet, n: number) => set.orgUnits.find((u) => u.uuid === O(n))?.parentUuid;
const expectForestParentsFirst = (set: MirrorSet) => {
  const pos = new Map(set.orgUnits.map((u, i) => [u.uuid, i]));
  for (const u of set.orgUnits) if (u.parentUuid) expect(pos.get(u.parentUuid)!).toBeLessThan(pos.get(u.uuid)!);
};

describe('mapToMirror with the fixtures', () => {
  const set = mapToMirror(fixtureInput(), DEFAULTS);

  it('maps users, a parents-first 4-level tree and 12 distinct memberships', () => {
    expect(set.users).toHaveLength(9);
    expect(set.users.find((u) => u.extUserId === 'sofie.s')).toMatchObject({ uuid: U(5), extUuid: E(5), disabled: true, name: 'Sofie Syntetisk' });
    expect(set.orgUnits.map((u) => u.uuid)).toEqual([O(1), O(2), O(4), O(3), O(5)]);
    expect(parentOf(set, 5)).toBe(O(3));
    expect(set.members).toHaveLength(12);
    expect(new Set(set.members.map((m) => `${m.directoryUserUuid}|${m.orgUnitUuid}`)).size).toBe(12);
  });

  it('one unscoped row per (user, role), whatever the constraints; the counts of what it dropped; deterministic', () => {
    expect(rolesOf(set, U(3))).toEqual(['bruger', 'bygger']); // two KOMBIT units
    expect(rolesOf(set, U(2))).toEqual(['bygger']); // internal type plus KLE
    expect(rolesOf(set, U(6))).toEqual(['bygger']); // duplicate entries unioned
    expect(rolesOf(set, U(5))).toEqual(['bruger']); // disabled user keeps the row; the principal checks `disabled`
    expect(rolesOf(set, U(1))).toEqual(['admin']); // constraint on admin ignored
    expect(rolesOf(set, U(8))).toEqual(['bygger']); // only an unknown unit
    expect(set.assignments).toHaveLength(11);
    expect(set.stats).toMatchObject({ assignmentsIgnoredRole: 1, assignmentsSkippedUnknownUser: 1, assignmentsWithoutScope: 0, orgUnitsOrphaned: 0, orgUnitCyclesBroken: 0 });
    expect(mapToMirror(fixtureInput(), DEFAULTS)).toEqual(set);
  });

  it('GLOBAL_ROLES only decides the administrators', () => {
    const none = mapToMirror(fixtureInput(), { globalRoles: [] });
    expect([rolesOf(none, U(1)), rolesOf(none, U(9)), rolesOf(none, U(7))]).toEqual([[], [], ['bygger']]);
    expect(none.stats.assignmentsWithoutScope).toBe(2);
  });

  it('privacy: nothing beyond the whitelist survives (no cpr, nemlogin, phone, KLE, title or position data)', () => {
    expect(JSON.stringify(fixtureData().users)).toMatch(/cpr.*nemlogin/i); // positive control
    const keys: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) keys.push(k), walk(val);
    };
    walk(set);
    expect(keys.filter((k) => /cpr|nemlogin|phone|kle|title|position|manager/i.test(k))).toEqual([]);
    expect(JSON.stringify(set)).not.toMatch(/"0000000000"|27\.45\.00|Kommunaldirektør/);
  });
});

describe('mapToMirror: org tree edge cases', () => {
  const tree = (...orgUnits: unknown[]) => mapToMirror(input({ users: [user(1)], orgUnits }), DEFAULTS);

  it('a unit whose parent was not fetched gets a NULL parent and is counted', () => {
    const set = tree(unit(1, null), unit(2, 1), unit(3, 99));
    expect([parentOf(set, 3), parentOf(set, 2)]).toEqual([null, O(1)]);
    expect(set.stats).toMatchObject({ orgUnitsOrphaned: 1, orgUnitCyclesBroken: 0 });
  });

  it('breaks every cycle at its smallest uuid, deterministically, and counts each one', () => {
    const a = tree(unit(1, 2), unit(2, 1));
    expect(tree(unit(2, 1), unit(1, 2))).toEqual(a);
    expect(a.orgUnits).toEqual([expect.objectContaining({ uuid: O(1), parentUuid: null }), expect.objectContaining({ uuid: O(2), parentUuid: O(1) })]);
    expect(tree(unit(1, 1)).orgUnits).toEqual([expect.objectContaining({ uuid: O(1), parentUuid: null })]);
    const two = tree(unit(1, 2), unit(2, 1), unit(3, 4), unit(4, 3));
    expect(two.stats.orgUnitCyclesBroken).toBe(2);
    expect(two.orgUnits.filter((u) => u.parentUuid === null).map((u) => u.uuid)).toEqual([O(1), O(3)]);
  });

  it('a long cycle with a tail hanging off it becomes a forest, parents first', () => {
    const set = tree(unit(3, 2), unit(2, 4), unit(4, 3), unit(7, 4), unit(8, 7), unit(1, null));
    expect(set.stats.orgUnitCyclesBroken).toBe(1);
    expect(parentOf(set, 2)).toBeNull();
    expect(set.orgUnits).toHaveLength(6);
    expectForestParentsFirst(set);
  });

  it('keeps the first of two units with the same uuid', () => {
    expect(tree(unit(1, null, { name: 'First' }), unit(1, null, { name: 'Second' })).orgUnits).toEqual([expect.objectContaining({ name: 'First' })]);
  });
});

describe('mapToMirror: users, members and invalid rows', () => {
  const p = (n: number) => ({ orgUnitUuid: O(n) });

  it('only the first user with a given ext_uuid keeps it (UNIQUE), a duplicate uuid is dropped, members are de-duplicated', () => {
    const set = mapToMirror(
      input({ users: [user(1, { positions: [p(1), p(1), p(55)] }), user(2, { extUuid: E(1) }), user(1, { name: 'Dup' })], orgUnits: [unit(1, null)] }),
      DEFAULTS,
    );
    expect(set.users.map((u) => [u.uuid, u.extUuid, u.name])).toEqual([[U(1), E(1), 'User 1'], [U(2), null, 'User 2']]);
    expect(set.members).toEqual([{ directoryUserUuid: U(1), orgUnitUuid: O(1) }]);
  });

  it('reports the schema skip counts; a skipped unit turns its children into roots; a skipped user\'s roles count as unknown user', () => {
    const set = mapToMirror(
      input({
        users: [user(1, { positions: [p(1)] }), user(2, { uuid: 'legacy-user' })],
        orgUnits: [unit(1, null), unit(3, 'legacy-unit'), unit(4, 3), unit(5, null, { uuid: 'legacy-unit' })],
        assignments: [entry(1, 'user1', role('bygger')), entry(2, 'user2', role('bygger')), 'junk', { userId: 7 }],
      }),
      DEFAULTS,
    );
    expect(set.stats).toMatchObject({ usersSkippedInvalid: 1, orgUnitsSkippedInvalid: 1, assignmentRowsSkippedInvalid: 2, assignmentsSkippedUnknownUser: 1 });
    expect([parentOf(set, 3), parentOf(set, 4)]).toEqual([null, O(3)]);
    expect(set.assignments).toEqual([{ directoryUserUuid: U(1), roleKey: 'bygger' }]);
  });
});

describe('mapToMirror: assignments', () => {
  const base = { users: [user(1), user(2)], orgUnits: [unit(1, null), unit(2, 1)] };
  const map = (assignments: unknown[], config: MapperConfig = DEFAULTS, users = base.users) => mapToMirror(input({ ...base, users, assignments }), config);

  it('joins by extUuid, then by a unique userId (case-insensitive), never by an ambiguous userId or past an unknown extUuid', () => {
    const set = map(
      [entry(2, 'wrong', role('bruger')), entry(null, 'user2', role('admin')), entry(null, 'USER1', role('bruger')), entry(9, 'user2', role('bygger'))],
      DEFAULTS,
      [user(1), user(2), user(3, { userId: 'USER1' })],
    );
    expect([rolesOf(set, U(2)), rolesOf(set, U(1)), rolesOf(set, U(3))]).toEqual([['admin', 'bruger'], [], []]);
    expect(set.stats.assignmentsSkippedUnknownUser).toBe(2);
  });

  it('matches our three role identifiers exactly and unions duplicate (user, role) entries across rows into one row', () => {
    const set = map([entry(1, 'user1', role('bruger'), role('BRUGER'), role('referat_admin'), role('bygger-x'), role('bygger', scoped(1))), entry(1, 'user1', role('bygger', scoped(2)), role('bygger'))]);
    expect(rolesOf(set, U(1))).toEqual(['bruger', 'bygger']);
    expect(set.stats.assignmentsIgnoredRole).toBe(3);
  });

  it('an admin outside GLOBAL_ROLES, or restricted only by an unrecognised type (even next to an unconstrained sibling), gets no row', () => {
    const set = map([entry(1, 'user1', role('admin', KLE_C), role('admin')), entry(2, 'user2', role('bygger', KLE_C))], { globalRoles: ['admin', 'bygger'] });
    expect([rolesOf(set, U(1)), rolesOf(set, U(2))]).toEqual([[], ['bygger']]);
    expect(set.stats.assignmentsWithoutScope).toBe(1);
    expect(map([entry(1, 'user1', role('admin'))], { globalRoles: ['bygger'] }).stats.assignmentsWithoutScope).toBe(1);
  });

  describe('a dropped invalid entry drops the whole (user, role) group (fail closed)', () => {
    const broken = role('bygger', [{ constraintType: OU, constraintValues: [5] }]);

    it.each([
      ['next to an unconstrained sibling, even for a GLOBAL_ROLES role', [entry(1, 'user1', broken, role('bygger'))]],
      ['next to a valid scoped sibling', [entry(1, 'user1', role('bygger', scoped(1)), broken)]],
      ['across rows that resolve to the same user', [entry(1, 'user1', broken), entry(null, 'user1', role('bygger'))]],
    ])('%s', (_label, assignments) => {
      const set = map(assignments, { globalRoles: ['bygger'] });
      expect(rolesOf(set, U(1))).toEqual([]);
      expect(set.stats.assignmentRowsSkippedInvalid).toBe(1);
    });

    it('only for the affected role and user; an invalid entry for a role that is not ours poisons nothing', () => {
      const set = map([entry(1, 'user1', broken, role('bruger'), role('other-role', 'x')), entry(2, 'user2', role('bygger', scoped(1)))]);
      expect([rolesOf(set, U(1)), rolesOf(set, U(2))]).toEqual([['bruger'], ['bygger']]);
      expect(rolesOf(map([entry(1, 'user1', role('other-role', 'x'), role('bygger'))]), U(1))).toEqual(['bygger']);
    });
  });
});
