// Unit tests with a fake runner: what is written and how errors map. What only a database can prove
// (atomicity, the row lock, the trigger, the FKs, real ownership filters) is in central.pg.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { makeFakeRunner } from '@/test/fake-runner';
import { makePrincipal } from '@/test/helpers';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));
const recordEvent = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ status: 'stored' })));
vi.mock('@/lib/audit/record', () => ({ recordEvent }));
const recordAuthzDenied = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied }));
import { NotFoundError, VersionConflictError } from '@/lib/authz/access-errors';
import type { Principal } from '@/lib/authz/types';
import * as service from './central';
import { getManageableTemplate, listCatalogue, listAudienceOrgUnits, listManageableTemplates, listVersions, type CentralEnv } from './central';
import { centralStateChangeSchema, createCentralTemplateSchema, updateCentralTemplateSchema } from './central-schemas';

// The routes parse every body once (http.ts parseBody); the tests parse their raw objects the same way.
const create = (p: Principal, raw: z.input<typeof createCentralTemplateSchema>, env?: CentralEnv) =>
  service.createCentralTemplate(p, createCentralTemplateSchema.parse(raw), env);
const update = (p: Principal, id: string, raw: z.input<typeof updateCentralTemplateSchema>, env?: CentralEnv) =>
  service.updateCentralTemplate(p, id, updateCentralTemplateSchema.parse(raw), env);
const archive = (p: Principal, id: string, raw: z.input<typeof centralStateChangeSchema>, env?: CentralEnv) =>
  service.archiveCentralTemplate(p, id, centralStateChangeSchema.parse(raw), env);
const restore = (p: Principal, id: string, raw: z.input<typeof centralStateChangeSchema>, env?: CentralEnv) =>
  service.restoreCentralTemplate(p, id, centralStateChangeSchema.parse(raw), env);

const PARENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHILD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TPL = '11111111-2222-4333-8444-555555555555';
const NOTE = 'Præciseret formuleringen af prompten';
const ROLE = { kind: 'role' as const, identifier: 'sagsbehandler' };
const base = { baseVersion: 3, changeNote: NOTE };

const manager = makePrincipal({ userId: 'mgr-1', roles: ['bygger'], capabilities: ['template.use', 'template.manage'] });
const admin = makePrincipal({ userId: 'adm-1', roles: ['admin'], capabilities: ['template.use', 'template.manage', 'template.manage_all'] });
const OTHERS = { created_by_user_id: 'mgr-2' };

const row = (over: Record<string, unknown> = {}) => ({
  id: TPL,
  created_by_user_id: 'mgr-1',
  name: 'Dialogmøde',
  description: 'Til dialogmøder',
  prompt: 'Skriv et kort referat.',
  include_deltagere: false,
  include_beslutningspunkter: true,
  include_dagsorden: false,
  include_dato: false,
  allow_user_instruction: false,
  allow_toggle_overrides: false,
  status: 'active',
  current_version: 3,
  created_at: new Date('2026-01-01T10:00:00Z'),
  updated_at: new Date('2026-02-01T10:00:00Z'),
  created_by_name: 'Anne Ansvarlig',
  last_edited_by_name: 'Bo Beslutter',
  last_edited_at: new Date('2026-02-01T10:00:00Z'),
  ...over,
});

type Rows = Array<Record<string, unknown>>;
interface World {
  template?: Rows;
  targets?: Rows;
  /** The template's current role/group targets (joined with the catalogue). */
  principals?: Rows;
  /** How many of the role/group targets being added are active catalogue entries (default: all). */
  catalogueHits?: number;
  /** How many of the target units exist (default: all). */
  orgUnitsFound?: number;
  updated?: Rows;
  accessSource?: 'local' | 'rollekatalog' | 'claims';
  /** The bygger's own unit tree (their units and those below); default: every unit the tests use. */
  ownUnits?: string[];
  /** Does Rollekatalog supply the organisation (default: yes, the bygger is bound to their own units). */
  rollekatalogOrganisation?: boolean;
}

function setup(w: World = {}) {
  const fake = makeFakeRunner((sql, params) => {
    if (sql.includes('WITH RECURSIVE tree')) return (w.ownUnits ?? [PARENT, CHILD, OTHER]).map((uuid) => ({ uuid }));
    if (sql.includes('INSERT INTO "public".central_templates')) return [{ id: TPL }];
    if (sql.includes('UPDATE "public".central_templates')) return w.updated ?? [{ current_version: 4 }];
    if (sql.startsWith('SELECT tg.org_unit_uuid')) return w.targets ?? [];
    if (sql.includes('FROM "public".central_template_principal_targets pt')) return w.principals ?? [];
    if (sql.includes('FROM "public".external_roles e')) return Array.from({ length: w.catalogueHits ?? (params[0] as unknown[]).length }, () => ({}));
    if (sql.startsWith('SELECT uuid FROM "public".org_units')) return Array.from({ length: w.orgUnitsFound ?? (params[0] as unknown[]).length }, () => ({}));
    if (sql.includes('WHERE ct.id')) return w.template ?? [row()];
    if (sql.includes('FROM "public".users')) return [{ name: 'Mikkel Manager' }];
    return [];
  });
  const env: CentralEnv = { schema: 'public', runner: fake.runner, accessSource: w.accessSource ?? 'claims', claimsMaxSeconds: 28_800, rollekatalogOrganisation: w.rollekatalogOrganisation ?? true };
  const writes = () => fake.calls.filter((c) => /^(INSERT|UPDATE|DELETE)/.test(c.sql));
  const versionRow = () => fake.calls.find((c) => c.sql.includes('INSERT INTO "public".central_template_versions'))!.params;
  return { ...fake, env, writes, versionRow };
}

const event = (i = 0) => recordEvent.mock.calls[i][0] as Record<string, unknown>;
const denied = (reason: string, actorUserId = 'mgr-1') => ({ actorUserId, required: 'template.manage', reason, entityType: 'central_template', entityId: TPL });

beforeEach(() => {
  recordEvent.mockReset();
  recordEvent.mockResolvedValue({ status: 'stored' });
  recordAuthzDenied.mockReset();
});

describe('createCentralTemplate', () => {
  const input = {
    name: '  Dialogmøde ',
    description: 'Til dialogmøder',
    prompt: 'Skriv et kort referat.',
    includeBeslutningspunkter: true,
    targets: [{ orgUnitUuid: CHILD }],
    changeNote: '  Første version til dialogmøder  ',
  };

  it('writes the template, targets, version 1 and an id-and-count audit event on one transaction', async () => {
    const s = setup();
    const out = await create(manager, input, s.env);
    expect(s.sqls()[0]).toBe('BEGIN');
    expect(s.sqls().at(-1)).toBe('COMMIT');
    expect(s.calls.filter((c) => c.sql !== 'BEGIN' && c.sql !== 'COMMIT').every((c) => c.tx)).toBe(true);
    expect(s.writes()[0].params[0]).toBe('mgr-1'); // the creator owns the template
    const v = s.versionRow();
    expect(v.slice(0, 6)).toEqual([TPL, 1, 'create', 'Første version til dialogmøder', 'mgr-1', 'Mikkel Manager']);
    expect(JSON.parse(String(v[6]))).toMatchObject({ name: 'Dialogmøde', includeBeslutningspunkter: true, allowToggleOverrides: false });
    expect(JSON.parse(String(v[7]))).toEqual([{ orgUnitUuid: CHILD, includeDescendants: true }]);
    expect(recordEvent).toHaveBeenCalledTimes(1);
    const [ev, opts] = recordEvent.mock.calls[0] as [unknown, { tx: unknown; table: string }];
    expect(ev).toEqual({ type: 'central_template.create', actorUserId: 'mgr-1', entityId: TPL, details: { version: 1, targetCount: 1, principalTargetCount: 0 } });
    expect(opts).toMatchObject({ tx: expect.anything(), table: '"public".audit_events' });
    expect(out).toMatchObject({ id: TPL, createdByName: 'Anne Ansvarlig', lastEditedByName: 'Bo Beslutter', lastEditedAt: '2026-02-01T10:00:00.000Z' });
  });

  it('role/group targets: deduplicated, sorted, snapshotted with names; the event carries counts only', async () => {
    const s = setup({
      principals: [
        { kind: 'group', identifier: 'social', name: 'Socialforvaltningen', active: true },
        { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler', active: true },
      ],
    });
    await create(admin, { ...input, targets: [], principalTargets: [ROLE, { kind: 'group', identifier: 'social' }, ROLE] }, s.env);
    expect(s.calls.some((c) => c.sql.startsWith('SELECT uuid FROM "public".org_units'))).toBe(false);
    expect(s.calls.find((c) => c.sql.includes('INSERT INTO "public".central_template_principal_targets'))!.params).toEqual([TPL, ['group', 'role'], ['social', 'sagsbehandler']]);
    expect(JSON.parse(String(s.versionRow()[8]))).toEqual([
      { kind: 'group', identifier: 'social', name: 'Socialforvaltningen' },
      { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler' },
    ]);
    expect(event().details).toEqual({ version: 1, targetCount: 0, principalTargetCount: 2 });
    expect(JSON.stringify(event())).not.toMatch(/sagsbehandler|social/i);
  });

  it.each([
    ['an unknown or inactive role/group (400)', { catalogueHits: 1 }, admin, { principalTargets: [ROLE, { kind: 'group', identifier: 'g' }] }, { code: 'principal_target_unknown' }],
    ['an unknown unit (400)', { orgUnitsFound: 1 }, manager, { targets: [{ orgUnitUuid: PARENT }, { orgUnitUuid: OTHER }] }, { code: 'target_unknown' }],
    ['no template.manage (403; the route guard is not the only check)', {}, makePrincipal(), {}, { name: 'ForbiddenError' }],
  ] as const)('refuses %s and writes nothing', async (_l, w, who, extra, err) => {
    const s = setup(w);
    await expect(create(who, { ...input, ...extra } as never, s.env)).rejects.toMatchObject(err);
    expect(s.writes()).toEqual([]);
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it('rolls back when the audit write fails', async () => {
    recordEvent.mockRejectedValueOnce(new Error('audit down'));
    const s = setup();
    await expect(create(manager, input, s.env)).rejects.toThrow('audit down');
    expect(s.sqls().at(-1)).toBe('ROLLBACK');
  });

  it.each([
    ['23503', { code: 'concurrent_change' }],
    ['23505', { code: 'concurrent_change' }],
    ['23514', { name: 'ValidationError' }],
    ['22021', { name: 'ValidationError' }],
    ['22P05', { name: 'ValidationError' }],
    ['22P02', { name: 'ValidationError' }],
  ])('maps SQLSTATE %s raised inside the transaction to a typed error, not a 500', async (code, expected) => {
    recordEvent.mockRejectedValueOnce(Object.assign(new Error('db'), { code }));
    await expect(create(manager, input, setup().env)).rejects.toMatchObject(expected);
  });

  it('rejects an invalid schema name (the seam is a trusted constant)', async () => {
    await expect(create(manager, input, { schema: 'x"; drop', runner: makeFakeRunner().runner })).rejects.toThrow('invalid schema name');
  });
});

describe('updateCentralTemplate', () => {
  const kept = [{ kind: 'group', identifier: 'gammel', name: 'Gammel gruppe', active: false }];

  it('bumps the version, writes only the changed columns and a full snapshot, and audits field names only', async () => {
    const s = setup();
    await update(manager, TPL, { ...base, name: 'Dialogmøde', prompt: 'Skriv et langt referat.', includeDato: true }, s.env);
    const upd = s.calls.find((c) => c.sql.startsWith('UPDATE'))!;
    expect(upd.sql).not.toContain('name =');
    expect(upd.params).toEqual([TPL, 3, 'Skriv et langt referat.', true]);
    expect(s.versionRow().slice(0, 4)).toEqual([TPL, 4, 'update', NOTE]);
    expect(JSON.parse(String(s.versionRow()[6]))).toMatchObject({ prompt: 'Skriv et langt referat.', includeDato: true, name: 'Dialogmøde' });
    expect(event()).toEqual({ type: 'central_template.update', actorUserId: 'mgr-1', entityId: TPL, details: { version: 4, changedFields: ['prompt', 'includeDato'] } });
  });

  it.each([
    ['role/group only', {}, { principalTargets: [ROLE] }, 'retarget', { version: 4, targetCount: 0, principalTargetCount: 1 }, true],
    ['content plus roles', {}, { name: 'Nyt navn', principalTargets: [ROLE] }, 'update', { version: 4, changedFields: ['name', 'principalTargets'] }, true],
    ['units only', { targets: [{ org_unit_uuid: PARENT, include_descendants: true }] }, { targets: [{ orgUnitUuid: CHILD }] }, 'retarget', { version: 4, targetCount: 1, principalTargetCount: 0 }, false],
    ['content plus units', {}, { name: 'Nyt navn', targets: [{ orgUnitUuid: CHILD }] }, 'update', { version: 4, changedFields: ['name', 'targets'] }, false],
    ['clearing roles outside claims mode', { principals: kept, accessSource: 'local' }, { principalTargets: [] }, 'retarget', { version: 4, targetCount: 0, principalTargetCount: 0 }, false],
    ['keeping a withdrawn role while renaming', { principals: kept }, { name: 'Nyt navn', principalTargets: [{ kind: 'group', identifier: 'gammel' }] }, 'update', { version: 4, changedFields: ['name'] }, false],
  ] as const)('%s: the type, the audit details and the catalogue lookup', async (_l, w, input, type, details, lookup) => {
    const s = setup(w as World);
    // Adding a role or group (the catalogue lookup) is an administrator's; the rest a bygger may do.
    await update(lookup ? admin : manager, TPL, { ...base, ...input } as never, s.env);
    expect(s.versionRow()[2]).toBe(type);
    expect(event()).toMatchObject({ type: `central_template.${type}`, details });
    // Only NEWLY added roles are checked against the catalogue.
    expect(s.calls.some((c) => /external_roles e\s+JOIN unnest/.test(c.sql))).toBe(lookup);
    expect(JSON.stringify(event())).not.toMatch(/sagsbehandler|gammel/i);
  });

  it.each([
    ['nothing differs', {}, { name: 'Dialogmøde' }],
    ['the same units in another order', { targets: [{ org_unit_uuid: PARENT, include_descendants: true }, { org_unit_uuid: CHILD, include_descendants: true }] }, { targets: [{ orgUnitUuid: CHILD }, { orgUnitUuid: PARENT }] }],
    ['the same roles in another order', { principals: [{ kind: 'group', identifier: 'b', name: 'B', active: true }, { kind: 'role', identifier: 'a', name: 'A', active: true }] }, { principalTargets: [{ kind: 'role', identifier: 'a' }, { kind: 'group', identifier: 'b' }] }],
  ] as const)('400 no_changes when %s, nothing written', async (_l, w, input) => {
    const s = setup(w as World);
    await expect(update(manager, TPL, { ...base, ...input } as never, s.env)).rejects.toMatchObject({ name: 'ValidationError', code: 'no_changes' });
    expect(s.writes()).toEqual([]);
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['archived template', { template: [row({ status: 'archived' })] }, { name: 'Nyt' }, 'template_archived'],
    ['unknown new unit', { orgUnitsFound: 0 }, { targets: [{ orgUnitUuid: OTHER }] }, 'target_unknown'],
  ] as const)('refuses an %s without logging a denial (a state problem, not a refusal)', async (_l, w, input, code) => {
    const s = setup(w as World);
    await expect(update(manager, TPL, { ...base, ...input } as never, s.env)).rejects.toMatchObject({ code });
    expect(s.writes()).toEqual([]);
    expect(recordAuthzDenied).not.toHaveBeenCalled();
  });

  it('a stale baseVersion is a 409 carrying the current version and an authz.denied version_conflict row', async () => {
    const s = setup();
    const err = await update(manager, TPL, { ...base, baseVersion: 2, name: 'Nyt' }, s.env).catch((e) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect(err).toMatchObject({ code: 'version_conflict', currentVersion: 3 });
    expect(s.writes()).toEqual([]);
    expect(recordAuthzDenied.mock.calls.map((c) => c[0])).toEqual([denied('version_conflict')]);
  });

  it('a version-filtered UPDATE that hits no row under the lock fails loudly (bug, not a 409 or a refusal)', async () => {
    for (const run of [(env: CentralEnv) => update(manager, TPL, { ...base, name: 'Nyt' }, env), (env: CentralEnv) => archive(manager, TPL, base, env)]) {
      const s = setup({ updated: [] });
      const err = await run(s.env).catch((e) => e);
      expect(err).not.toBeInstanceOf(VersionConflictError);
      expect(err.message).toBe('central template row lock violated');
      expect(s.sqls().at(-1)).toBe('ROLLBACK');
    }
    expect(recordEvent).not.toHaveBeenCalled();
    expect(recordAuthzDenied).not.toHaveBeenCalled();
  });

  it.each(['local', 'rollekatalog'] as const)('adding roles in %s mode is 409 principal_targets_need_claims, audited as a refusal', async (accessSource) => {
    const s = setup({ accessSource });
    await expect(update(admin, TPL, { ...base, principalTargets: [ROLE] }, s.env)).rejects.toMatchObject({ name: 'ConflictError', code: 'principal_targets_need_claims' });
    expect(s.writes()).toEqual([]);
    expect(recordAuthzDenied.mock.calls.map((c) => c[0])).toEqual([denied('principal_targets_need_claims', 'adm-1')]);
  });
});

describe('a bygger shares within their own unit tree', () => {
  const input = { name: 'Dialogmøde', prompt: 'Skriv et kort referat.', changeNote: 'Første version til dialogmøder' };

  it('adding a role or group is 403 principal_targets_admin_only, audited, nothing written (before the claims-mode check)', async () => {
    const s = setup();
    await expect(update(manager, TPL, { ...base, principalTargets: [ROLE] }, s.env)).rejects.toMatchObject({ name: 'ForbiddenError', code: 'principal_targets_admin_only' });
    expect(s.writes()).toEqual([]);
    expect(recordAuthzDenied.mock.calls.map((c) => c[0])).toEqual([denied('principal_targets_admin_only')]);
    // Creating with a role is refused the same way (no template id yet, so no entity).
    const c = setup({ accessSource: 'local' });
    await expect(create(manager, { ...input, principalTargets: [ROLE] }, c.env)).rejects.toMatchObject({ code: 'principal_targets_admin_only' });
    expect(c.writes()).toEqual([]);
  });

  it('a unit outside the tree is 403 target_outside_own_units, audited; one inside it is written', async () => {
    const out = setup({ ownUnits: [PARENT, CHILD] });
    await expect(create(manager, { ...input, targets: [{ orgUnitUuid: CHILD }, { orgUnitUuid: OTHER }] }, out.env)).rejects.toMatchObject({
      name: 'ForbiddenError',
      code: 'target_outside_own_units',
    });
    expect(out.writes()).toEqual([]);
    expect(recordAuthzDenied.mock.calls.map((c) => (c[0] as { reason: string }).reason)).toEqual(['target_outside_own_units']);
    // The tree is the bygger's own: the query is keyed on their user id.
    expect(out.calls.find((c) => c.sql.includes('WITH RECURSIVE tree'))!.params[0]).toBe('mgr-1');

    const ok = setup({ ownUnits: [PARENT, CHILD] });
    await create(manager, { ...input, targets: [{ orgUnitUuid: PARENT }, { orgUnitUuid: CHILD }] }, ok.env);
    expect(event()).toMatchObject({ type: 'central_template.create', details: { targetCount: 2 } });
  });

  it('a bygger with no unit can add no unit at all', async () => {
    const s = setup({ ownUnits: [] });
    await expect(create(manager, { ...input, targets: [{ orgUnitUuid: CHILD }] }, s.env)).rejects.toMatchObject({ code: 'target_outside_own_units' });
  });

  it.each([
    ['keeps an outside unit while renaming', [{ org_unit_uuid: OTHER, include_descendants: true }], { name: 'Nyt navn', targets: [{ orgUnitUuid: OTHER }] }, null],
    ['narrows an outside unit to the unit itself', [{ org_unit_uuid: OTHER, include_descendants: true }], { targets: [{ orgUnitUuid: OTHER, includeDescendants: false }] }, null],
    ['removes an outside unit', [{ org_unit_uuid: OTHER, include_descendants: true }, { org_unit_uuid: CHILD, include_descendants: true }], { targets: [{ orgUnitUuid: CHILD }] }, null],
    ['widens an outside unit to its sub-units', [{ org_unit_uuid: OTHER, include_descendants: false }], { targets: [{ orgUnitUuid: OTHER, includeDescendants: true }] }, 'target_outside_own_units'],
  ] as const)('on update only what WIDENS the audience is checked: a bygger %s', async (_l, current, input, code) => {
    const s = setup({ targets: [...current], ownUnits: [CHILD] });
    const run = update(manager, TPL, { ...base, ...input } as never, s.env);
    if (code) await expect(run).rejects.toMatchObject({ code });
    else await expect(run).resolves.toMatchObject({ id: TPL });
  });

  // The settings themselves, not the seam: this is what an installation without the organisation runs.
  it.each([
    ['both blank', '', '', true],
    ['the URL alone (role catalogue only)', 'https://rk.example.dk', '', true],
    ['both set', 'https://rk.example.dk', 'org-key', false],
    ['both set, the URL with a typo (the restriction must not lift)', 'htps:/rk.example', 'org-key', false],
  ])('ROLLEKATALOG_URL and ORG key: %s', async (_l, url, key, free) => {
    vi.stubEnv('ROLLEKATALOG_URL', url);
    vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', key);
    try {
      const real = (w: World = {}) => {
        const s = setup({ ownUnits: [], ...w });
        return { ...s, env: { ...s.env, rollekatalogOrganisation: undefined } };
      };
      const unit = real();
      const byUnit = create(manager, { ...input, targets: [{ orgUnitUuid: OTHER }] }, unit.env);
      const byRole = create(manager, { ...input, principalTargets: [ROLE] }, real().env);
      if (free) {
        await expect(byUnit).resolves.toMatchObject({ id: TPL });
        await expect(byRole).resolves.toMatchObject({ id: TPL });
        expect(unit.calls.some((c) => c.sql.includes('WITH RECURSIVE tree'))).toBe(false);
      } else {
        await expect(byUnit).rejects.toMatchObject({ code: 'target_outside_own_units' });
        await expect(byRole).rejects.toMatchObject({ code: 'principal_targets_admin_only' });
      }
      // Local mode keeps its own organisation, whatever the Rollekatalog settings say.
      await expect(create(manager, { ...input, targets: [{ orgUnitUuid: OTHER }] }, real({ accessSource: 'local' }).env)).resolves.toMatchObject({ id: TPL });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an administrator may target any unit: the own-tree query is never run', async () => {
    const s = setup({ ownUnits: [] });
    await create(admin, { ...input, targets: [{ orgUnitUuid: OTHER }] }, s.env);
    expect(s.calls.some((c) => c.sql.includes('WITH RECURSIVE tree'))).toBe(false);
  });
});

describe('ownership', () => {
  it("another bygger's template is the plain 404 everywhere, nothing written, and each write leaves a not_owner denial after the rollback", async () => {
    const s = setup({ template: [row(OTHERS)] });
    recordAuthzDenied.mockImplementation(async () => void expect(s.sqls().at(-1)).toBe('ROLLBACK') as undefined);
    const err = await update(manager, TPL, { ...base, baseVersion: 99, name: 'Nyt navn' }, s.env).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ code: 'not_found', message: 'Skabelonen findes ikke' });
    await expect(archive(manager, TPL, base, s.env)).rejects.toBeInstanceOf(NotFoundError);
    await expect(restore(manager, TPL, base, setup({ template: [row({ ...OTHERS, status: 'archived' })] }).env)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getManageableTemplate(manager, TPL, s.env)).rejects.toBeInstanceOf(NotFoundError);
    await expect(listVersions(manager, TPL, s.env)).rejects.toBeInstanceOf(NotFoundError);
    expect(s.writes()).toEqual([]);
    expect(recordEvent).not.toHaveBeenCalled();
    expect(recordAuthzDenied.mock.calls.map((c) => c[0])).toEqual([denied('not_owner'), denied('not_owner'), denied('not_owner')]);
    expect(JSON.stringify(recordAuthzDenied.mock.calls)).not.toMatch(/Dialogmøde|Nyt navn|Præciseret/);
  });

  it('an unknown or ill-formed id is the identical 404 without a denial (ill-formed: no query at all)', async () => {
    await expect(update(manager, TPL, { ...base, name: 'Nyt' }, setup({ template: [] }).env)).rejects.toBeInstanceOf(NotFoundError);
    const s = setup();
    await expect(update(manager, 'nope', { ...base, name: 'Nyt' }, s.env)).rejects.toBeInstanceOf(NotFoundError);
    expect(s.calls.filter((c) => c.sql.startsWith('SELECT'))).toHaveLength(0);
    expect(recordAuthzDenied).not.toHaveBeenCalled();
  });

  it("an administrator manages anybody's template; one without a recorded creator is for administrators only", async () => {
    await update(admin, TPL, { ...base, name: 'Nyt' }, setup({ template: [row(OTHERS)] }).env);
    await archive(admin, TPL, base, setup({ template: [row(OTHERS)] }).env);
    await restore(admin, TPL, base, setup({ template: [row({ ...OTHERS, status: 'archived' })] }).env);
    expect(recordEvent.mock.calls.map((c) => (c[0] as { actorUserId: string }).actorUserId)).toEqual(['adm-1', 'adm-1', 'adm-1']);
    const orphan = setup({ template: [row({ created_by_user_id: null })] });
    await expect(getManageableTemplate(manager, TPL, orphan.env)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getManageableTemplate(admin, TPL, orphan.env)).resolves.toMatchObject({ id: TPL });
  });
});

describe('archive and restore', () => {
  it('archive flips the status, appends an archive version that keeps the whole audience, and audits', async () => {
    const s = setup({
      targets: [{ org_unit_uuid: CHILD, include_descendants: true }],
      principals: [{ kind: 'role', identifier: 'r', name: 'Rolle R', active: true }],
    });
    await archive(manager, TPL, base, s.env);
    expect(s.calls.find((c) => c.sql.startsWith('UPDATE'))!.params).toEqual([TPL, 3, 'archived']);
    expect(s.versionRow().slice(0, 4)).toEqual([TPL, 4, 'archive', NOTE]);
    expect(JSON.parse(String(s.versionRow()[7]))).toEqual([{ orgUnitUuid: CHILD, includeDescendants: true }]);
    expect(JSON.parse(String(s.versionRow()[8]))).toEqual([{ kind: 'role', identifier: 'r', name: 'Rolle R' }]);
    expect(event()).toMatchObject({ type: 'central_template.archive', details: { version: 4 } });
  });

  it('restore brings an archived template back; the wrong state is a 409; a stale version a version conflict', async () => {
    const ok = setup({ template: [row({ status: 'archived' })] });
    await restore(manager, TPL, base, ok.env);
    expect(ok.calls.find((c) => c.sql.startsWith('UPDATE'))!.params).toEqual([TPL, 3, 'active']);
    expect(event()).toMatchObject({ type: 'central_template.restore' });
    await expect(restore(manager, TPL, base, setup().env)).rejects.toMatchObject({ code: 'not_archived' });
    await expect(archive(manager, TPL, base, setup({ template: [row({ status: 'archived' })] }).env)).rejects.toMatchObject({ code: 'already_archived' });
    await expect(archive(manager, TPL, { ...base, baseVersion: 1 }, setup().env)).rejects.toMatchObject({ code: 'version_conflict', currentVersion: 3 });
  });
});

describe('reads', () => {
  it("list: a bygger's own templates, an administrator all; the audience named; null snapshots fall back; nothing without template.manage", async () => {
    const item = { id: TPL, name: 'A', description: '', status: 'active', current_version: 2, updated_at: new Date('2026-03-01T00:00:00Z'), created_by_name: 'Anne', last_edited_by_name: 'Bo', last_edited_at: '2026-03-02T00:00:00.000Z' };
    const bare = { ...item, id: OTHER, created_by_name: null, last_edited_by_name: null, last_edited_at: null };
    const fake = makeFakeRunner((sql) => {
      if (sql.startsWith('SELECT tg.template_id')) return [{ template_id: TPL, org_unit_uuid: CHILD, include_descendants: true, name: 'Børn' }];
      if (sql.startsWith('SELECT pt.template_id')) return [{ template_id: TPL, kind: 'role', identifier: 'r', name: 'Rolle R', active: false, holders: 0 }];
      return [item, bare];
    });
    const out = await listManageableTemplates(manager, {}, { schema: 'public', runner: fake.runner });
    expect(out[0]).toEqual({
      id: TPL, name: 'A', description: '', status: 'active', currentVersion: 2,
      targets: [{ orgUnitUuid: CHILD, includeDescendants: true, name: 'Børn' }],
      principalTargets: [{ kind: 'role', identifier: 'r', name: 'Rolle R', status: 'inactive', holders: 0 }],
      updatedAt: '2026-03-01T00:00:00.000Z', createdByName: 'Anne', lastEditedByName: 'Bo', lastEditedAt: '2026-03-02T00:00:00.000Z',
    });
    expect(out[1]).toMatchObject({ targets: [], principalTargets: [], createdByName: null, lastEditedByName: null, lastEditedAt: '2026-03-01T00:00:00.000Z' });
    expect(fake.calls).toHaveLength(3); // one page query plus one per audience kind: no N+1
    expect(fake.calls[0].params).toEqual(['active', 'mgr-1']);

    const all = makeFakeRunner(() => []);
    await listManageableTemplates(admin, { status: 'all' }, { schema: 'public', runner: all.runner });
    expect(all.calls[0].params).toEqual([null, null]);
    expect(await listManageableTemplates(makePrincipal(), {}, setup().env)).toEqual([]);
  });

  it('catalogue: every entry with a holders COUNT; "last refreshed" is the newest Rollekatalog row', async () => {
    const fake = makeFakeRunner(() => [
      { kind: 'role', identifier: 'a', name: 'A', source: 'rollekatalog', active: true, holders: 5, synced_at: new Date('2026-03-02T00:00:00Z') },
      { kind: 'group', identifier: 'b', name: 'B', source: 'config', active: true, holders: null, synced_at: new Date('2026-03-05T00:00:00Z') },
      { kind: 'role', identifier: 'c', name: 'C', source: 'rollekatalog', active: false, holders: 0, synced_at: new Date('2026-03-01T00:00:00Z') },
    ]);
    const out = await listCatalogue({ schema: 'public', runner: fake.runner, accessSource: 'claims', claimsMaxSeconds: 3600 });
    expect(out.entries.map((e) => [e.identifier, e.source, e.active, e.holders])).toEqual([['a', 'rollekatalog', true, 5], ['b', 'config', true, 0], ['c', 'rollekatalog', false, 0]]);
    expect(Object.keys(out.entries[0]).sort()).toEqual(['active', 'holders', 'identifier', 'kind', 'name', 'source']);
    expect(fake.calls[0].params).toEqual([3600]);
    expect(out.lastRefreshedAt).toBe('2026-03-02T00:00:00.000Z');
    expect((await listCatalogue({ schema: 'public', runner: makeFakeRunner().runner, accessSource: 'local' })).lastRefreshedAt).toBeNull();
  });

  it('get: the prompt and the audience (catalogue state included) to whoever manages it; 404 otherwise', async () => {
    const s = setup({
      targets: [{ org_unit_uuid: CHILD, include_descendants: false }],
      principals: [{ kind: 'role', identifier: 'x', name: null, active: null, holders: 2 }, { kind: 'role', identifier: 'y', name: 'Y', active: true }],
      template: [row({ created_at: '2026-01-01T10:00:00.000Z' })],
    });
    expect(await getManageableTemplate(manager, TPL, s.env)).toMatchObject({
      prompt: 'Skriv et kort referat.',
      targets: [{ orgUnitUuid: CHILD, includeDescendants: false }],
      principalTargets: [{ identifier: 'x', name: 'x', status: 'unknown', holders: 2 }, { identifier: 'y', status: 'active', holders: 0 }],
      createdAt: '2026-01-01T10:00:00.000Z',
    });
    await expect(getManageableTemplate(makePrincipal(), TPL, s.env)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('versions: newest first; a version written before role/group targets existed has none', async () => {
    const v = (version: number) => ({ version, change_type: 'update', change_note: NOTE, changed_by_name: null, changed_at: new Date('2026-03-01T00:00:00Z'), content: { name: 'x' }, targets: [], principal_targets: version === 3 ? [{ kind: 'role', identifier: 'r', name: 'R' }] : null });
    const fake = makeFakeRunner((sql) => (sql.startsWith('SELECT version') ? [v(3), v(2)] : [row()]));
    const out = await listVersions(manager, TPL, { schema: 'public', runner: fake.runner });
    expect(out.map((x) => [x.version, x.principalTargets.length, x.changedByName])).toEqual([[3, 1, null], [2, 0, null]]);
  });

  it('audience org units: an administrator the whole tree, a bygger their own subtree, dangling parents cut; nothing without template.manage', async () => {
    const units = [
      { uuid: OTHER, name: 'Forvaltning', parent_uuid: null },
      { uuid: PARENT, name: 'Afdeling', parent_uuid: OTHER },
      { uuid: CHILD, name: 'Team', parent_uuid: PARENT },
    ];
    const fake = makeFakeRunner((sql) => (sql.includes('WITH RECURSIVE tree') ? [{ uuid: PARENT }, { uuid: CHILD }] : units));
    expect(await listAudienceOrgUnits(admin, { schema: 'public', runner: fake.runner })).toEqual([
      { uuid: OTHER, name: 'Forvaltning', parentUuid: null },
      { uuid: PARENT, name: 'Afdeling', parentUuid: OTHER },
      { uuid: CHILD, name: 'Team', parentUuid: PARENT },
    ]);
    // The bygger's own unit is the root of what they see (its parent is outside their tree).
    expect(await listAudienceOrgUnits(manager, { schema: 'public', runner: fake.runner, rollekatalogOrganisation: true })).toEqual([
      { uuid: PARENT, name: 'Afdeling', parentUuid: null },
      { uuid: CHILD, name: 'Team', parentUuid: PARENT },
    ]);
    const none = makeFakeRunner();
    expect(await listAudienceOrgUnits(makePrincipal(), { schema: 'public', runner: none.runner })).toEqual([]);
    expect(none.calls).toHaveLength(0);
  });
});
