import { describe, expect, it, vi } from 'vitest';
import { RollekatalogError } from './errors';
import { fixtureData } from './mock-server';
import { organisationSchema, parseOrThrow, roleAssignmentsSchema, roleGroupsCatalogueSchema, userRolesCatalogueSchema } from './schemas';

const FORBIDDEN_KEY = /cpr|nemlogin|phone|kle/i;
function forbiddenKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(forbiddenKeys);
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => [...(FORBIDDEN_KEY.test(k) ? [k] : []), ...forbiddenKeys(v)]);
  return [];
}
const code = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof RollekatalogError ? e.code : `other:${String(e)}`;
  }
};
const UUID_A = '5A1B0000-0000-4000-8000-000000000001';
const user = (n: number, extra: Record<string, unknown> = {}) => ({
  uuid: `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  extUuid: null,
  userId: `u${n}`,
  name: `User ${n}`,
  email: null,
  disabled: false,
  positions: [],
  ...extra,
});
const unit = (n: number, extra: Record<string, unknown> = {}) => ({ uuid: `6b2c0000-0000-4000-8000-${String(n).padStart(12, '0')}`, name: `Unit ${n}`, parentOrgUnitUuid: null, ...extra });
const mixed = <T>(make: (i: number, bad: boolean) => T, good: number, bad: number) => [
  ...Array.from({ length: good }, (_, i) => make(i + 1, false)),
  ...Array.from({ length: bad }, (_, i) => make(1000 + i, true)),
];
const users = (good: number, bad: number) => mixed((i, b) => user(i, b ? { uuid: `legacy-${i}` } : {}), good, bad);
const org = (data: unknown) => parseOrThrow(organisationSchema, data);
const ra = (data: unknown) => parseOrThrow(roleAssignmentsSchema, data);

describe('organisation v3: the privacy whitelist', () => {
  const d = fixtureData();
  const raw = { users: d.users, orgUnits: d.orgUnits };
  const parsed = org(raw);

  it('drops cpr, nemloginUuid, phone, KLE, titles and unit managers that the raw fixture carries', () => {
    expect(forbiddenKeys(raw).length).toBeGreaterThan(10); // positive control
    expect(raw.orgUnits.some((o) => (o as { manager?: unknown }).manager)).toBe(true);
    expect(forbiddenKeys(parsed)).toEqual([]);
    expect(JSON.stringify(parsed)).not.toMatch(/0000000000"|Kommunaldirektør|manager/);
    expect(Object.keys(parsed.users[0]).sort()).toEqual(['disabled', 'email', 'extUuid', 'name', 'positions', 'userId', 'uuid']);
    expect(Object.keys(parsed.users[0].positions[0]).sort()).toEqual(['doNotInherit', 'orgUnitUuid', 'titleUuid']);
    expect(Object.keys(parsed.orgUnits[0]).sort()).toEqual(['name', 'parentOrgUnitUuid', 'uuid']);
    expect([parsed.users.length, parsed.orgUnits.length]).toEqual([9, 5]);
    expect(parsed.users.find((u) => u.userId === 'sofie.s')?.disabled).toBe(true);
  });

  it('lower-cases uuids, tolerates null optional fields and a non-uuid extUuid, and never parses a manager', () => {
    const out = org({
      users: [
        { uuid: UUID_A, extUuid: UUID_A, userId: 'a', name: 'A', disabled: false, positions: [{ orgUnitUuid: UUID_A }, { orgUnitUuid: null }] },
        { uuid: UUID_A.replace('1', '2'), extUuid: 'S-1-5-21-123', userId: null, name: null, email: null, disabled: false, positions: null },
      ],
      orgUnits: [{ uuid: UUID_A, name: 'X', parentOrgUnitUuid: UUID_A, manager: { userId: 'no-uuid' } }],
    });
    const lc = UUID_A.toLowerCase();
    expect(out.users[0]).toMatchObject({ uuid: lc, extUuid: lc, positions: [{ orgUnitUuid: lc }] });
    expect(out.users[1]).toMatchObject({ extUuid: null, userId: null, name: out.users[1].uuid, email: null, positions: [] });
    expect(out.orgUnits).toEqual([{ uuid: lc, name: 'X', parentOrgUnitUuid: lc }]);
  });
});

describe('organisation v3: row-by-row tolerance', () => {
  it('drops and counts bad users (bad uuid, no disabled flag, positions not an array) and bad units', () => {
    const out = org({
      users: [user(1), user(2, { uuid: 'LEGACY-ID-1' }), user(3, { disabled: undefined }), user(4, { positions: 'x' }), user(5)],
      orgUnits: [unit(1), unit(2, { uuid: 'x' }), unit(3, { name: undefined }), null],
    });
    expect(out.users.map((u) => u.userId)).toEqual(['u1', 'u5']);
    expect(out.orgUnits).toHaveLength(1);
    expect(out.skipped).toEqual({ users: 3, orgUnits: 3, positions: 0 });
  });

  it('a malformed position costs the position only; a non-uuid orgUnitUuid is dropped quietly', () => {
    const positions = [{ orgUnitUuid: unit(1).uuid }, { orgUnitUuid: unit(2).uuid, doNotInherit: 'yes' }, 'not-an-object', { orgUnitUuid: 'legacy-unit' }];
    const out = org({ users: [user(1, { positions })], orgUnits: [] });
    expect(out.users[0].positions.map((p) => p.orgUnitUuid)).toEqual([unit(1).uuid]);
    expect(out.skipped).toEqual({ users: 0, orgUnits: 0, positions: 2 });
  });

  it('fails the whole payload on payload-level corruption', () => {
    for (const bad of [null, 'x', [], {}, { users: [] }, { orgUnits: [] }, { users: null, orgUnits: [] }, { users: [], orgUnits: {} }]) {
      expect(code(() => org(bad)), JSON.stringify(bad)).toBe('invalid_response');
    }
  });

  it.each([
    [10, 3, 'ok'],
    [10, 4, 'invalid_response'],
    [1000, 50, 'ok'],
    [1000, 51, 'invalid_response'],
    [4, 4, 'invalid_response'], // nothing but bad rows never becomes an empty mirror
  ])('of %i users, %i bad: %s (max(3, 5 %) per array)', (total, bad, expected) => {
    const result = code(() => org({ users: users(total - bad, bad), orgUnits: [] }));
    expect(result ?? 'ok').toBe(expected);
    const units = mixed((i, b) => unit(i, b ? { uuid: `legacy-${i}` } : {}), total - bad, bad);
    expect(code(() => org({ users: [user(1)], orgUnits: units })) ?? 'ok').toBe(expected);
  });

  it('the abort neither echoes the rows nor logs anything', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let caught: unknown;
    try {
      org({ users: users(0, 4).map((u) => ({ ...u, cpr: '0101010000' })), orgUnits: [] });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RollekatalogError);
    expect(JSON.stringify(caught) + String(caught)).not.toMatch(/legacy-|0101010000/);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('roleAssignmentsWithContraints', () => {
  const KLE = 'http://sts.kombit.dk/constraints/KLE/1';
  const row = (n: number, extra: Record<string, unknown> = {}) => ({ extUuid: null, userId: `u${n}`, assignments: [{ roleIdentifier: 'admin', roleConstraintValues: [] }], ...extra });

  it('parses the fixture, keeps only org-unit constraint types by entityId, and only a flag for KLE', () => {
    const parsed = ra(fixtureData().roleAssignments).rows;
    expect(parsed).toHaveLength(10);
    expect(parsed.find((u) => u.userId === 'anne.p')?.assignments[1].roleConstraintValues).toEqual([
      { constraintType: 'http://sts.kombit.dk/constraints/orgenhed/1', constraintValues: ['5a1b0000-0000-4000-8000-000000000003', '5a1b0000-0000-4000-8000-000000000004'] },
    ]);
    const jens = parsed.find((u) => u.userId === 'jens.t')?.assignments.find((a) => a.roleIdentifier === 'bygger');
    expect(jens?.roleConstraintValues.every((c) => /orgunit|orgenhed/.test(c.constraintType))).toBe(true);
    expect(jens?.hasUnrecognisedConstraints).toBe(true);
    expect(forbiddenKeys(parsed)).toEqual([]);
    expect(JSON.stringify(parsed)).not.toMatch(/constraints\/KLE|27\.\d\d/);
  });

  it('flags only a non-blank unknown-type constraint, and tolerates null lists and an empty answer', () => {
    const kle = (values: unknown) => ({ roleIdentifier: 'a', roleConstraintValues: [{ constraintType: KLE, constraintValues: values }] });
    const out = ra([row(1, { assignments: [kle(['27.45.00']), kle(['', ' ']), kle(null), { roleIdentifier: 'd', roleConstraintValues: null }] })]);
    expect(out.rows[0].assignments.map((a) => [a.roleConstraintValues, a.hasUnrecognisedConstraints])).toEqual([[[], true], [[], false], [[], false], [[], false]]);
    expect(ra([])).toEqual({ rows: [], skipped: 0 });
    for (const bad of [{ a: 1 }, null]) expect(code(() => ra(bad))).toBe('invalid_response');
  });

  it('drops bad rows and bad entries (counted) and records the readable role of a dropped entry for the mapper', () => {
    const out = ra([
      row(1, {
        assignments: [
          { roleIdentifier: 'admin', roleConstraintValues: [] },
          { roleIdentifier: ' bygger ', roleConstraintValues: 'broken' },
          { roleIdentifier: 'bygger', roleConstraintValues: [{ constraintType: 'x', constraintValues: [1] }] },
          { roleIdentifier: 5 }, // unreadable: nothing to record
        ],
      }),
      row(2, { assignments: 'x' }),
      row(3, { userId: 5 }),
      'junk',
    ]);
    expect(out.rows.map((r) => r.userId)).toEqual(['u1']);
    expect(out.rows[0]).toMatchObject({ invalidRoles: ['bygger'], assignments: [{ roleIdentifier: 'admin' }] });
    expect(out.skipped).toBe(6);
  });

  it('guards bad rows per array and bad entries against all entries: 3 of 10 pass, 4 abort', () => {
    const rows = (bad: number) => mixed((i, b) => row(i, b ? { assignments: 7 } : {}), 10 - bad, bad);
    expect(ra(rows(3)).skipped).toBe(3);
    expect(code(() => ra(rows(4)))).toBe('invalid_response');
    const entries = (bad: number) => mixed((_i, b) => (b ? { nope: true } : { roleIdentifier: 'admin' }), 10 - bad, bad);
    expect(ra([row(1, { assignments: entries(3) })]).skipped).toBe(3);
    expect(code(() => ra([row(1, { assignments: entries(4) })]))).toBe('invalid_response');
  });
});

describe('role catalogue (user roles and role groups)', () => {
  it('keeps ONLY kind, identifier and name; a role without identifier is keyed by its id, a group by its id', () => {
    const d = fixtureData();
    expect(d.userRoles[0]).toHaveProperty('itSystemName'); // positive control
    const roles = parseOrThrow(userRolesCatalogueSchema, d.userRoles);
    expect(roles.entries).toEqual([
      { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler' },
      { kind: 'role', identifier: 'bygger', name: 'Bygger' },
      { kind: 'role', identifier: 'leder', name: 'Leder' },
      { kind: 'role', identifier: '104', name: 'Rolle uden identifikator' },
    ]);
    expect(JSON.stringify(roles)).not.toMatch(/Sagssystem|Synthetic description|itSystem/);
    expect(parseOrThrow(roleGroupsCatalogueSchema, d.roleGroups).entries[0]).toEqual({ kind: 'group', identifier: '11', name: 'Rollebuket: Socialforvaltningen' });
  });

  it('trims, accepts a numeric string id, drops duplicates (first wins) and bad rows, counting both', () => {
    const p = parseOrThrow(userRolesCatalogueSchema, [
      { id: '7', name: '  Ni  ', identifier: '  ni ' },
      { id: 8, name: 'Dublet', identifier: 'ni' },
      { id: '9', name: 'Kun id' },
      { id: 1 },
      { name: 'Uden nøgle' },
      { id: 2, name: 'x'.repeat(201) },
    ]);
    expect(p.entries).toEqual([
      { kind: 'role', identifier: 'ni', name: 'Ni' },
      { kind: 'role', identifier: '9', name: 'Kun id' },
    ]);
    expect(p.skipped).toBe(4);
  });

  it('too many bad rows, or a non-array, fail the payload; an empty list parses', () => {
    expect(code(() => parseOrThrow(roleGroupsCatalogueSchema, [{ id: 'abc', name: 'x' }, { id: -1, name: 'y' }, { name: 'z' }, {}]))).toBe('invalid_response');
    expect(parseOrThrow(userRolesCatalogueSchema, [])).toEqual({ entries: [], skipped: 0 });
    for (const v of [{}, null, { roles: [] }]) expect(code(() => parseOrThrow(userRolesCatalogueSchema, v))).toBe('invalid_response');
  });
});
