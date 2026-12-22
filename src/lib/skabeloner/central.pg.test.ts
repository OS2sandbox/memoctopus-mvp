// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// Proves what the mocked tests cannot: atomicity, the row lock under concurrent writers, the creator
// rule over real rows, the table CHECKs, the append-only trigger and the RESTRICT FKs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import type { z } from 'zod';
import { hasPg, schemaRunner, withFreshSchema } from '@/test/pg';
import { makePrincipal } from '@/test/helpers';
import type { SqlRunner } from '@/lib/authz/pg-runner';

// The audit actor snapshot reads through the app's Drizzle `db`; here it is absent, which record.ts tolerates (null name).
vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));
const recordAuthzDenied = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock('@/lib/audit/authz-denied', () => ({ recordAuthzDenied }));

import { NotFoundError, VersionConflictError } from '@/lib/authz/access-errors';
import type { Principal } from '@/lib/authz/types';
import * as service from './central';
import { getManageableTemplate, listCatalogue, listManageableTemplates, listVersions, type CentralEnv } from './central';
import { centralStateChangeSchema, createCentralTemplateSchema, updateCentralTemplateSchema } from './central-schemas';

const create = (p: Principal, raw: z.input<typeof createCentralTemplateSchema>, env: CentralEnv) =>
  service.createCentralTemplate(p, createCentralTemplateSchema.parse(raw), env);
const update = (p: Principal, id: string, raw: z.input<typeof updateCentralTemplateSchema>, env: CentralEnv) =>
  service.updateCentralTemplate(p, id, updateCentralTemplateSchema.parse(raw), env);
const archive = (p: Principal, id: string, raw: z.input<typeof centralStateChangeSchema>, env: CentralEnv) =>
  service.archiveCentralTemplate(p, id, centralStateChangeSchema.parse(raw), env);
const restore = (p: Principal, id: string, raw: z.input<typeof centralStateChangeSchema>, env: CentralEnv) =>
  service.restoreCentralTemplate(p, id, centralStateChangeSchema.parse(raw), env);

const NOTE = 'Opdateret efter dialog med afdelingen';
const MISSING = '99999999-9999-4999-8999-999999999999';
const BASE = { name: 'Dialogmøde', description: 'Til dialogmøder', prompt: 'Skriv et kort referat af mødet.', includeBeslutningspunkter: true, changeNote: NOTE };

const bygger = (userId: string): Principal => makePrincipal({ userId, roles: ['bygger'], capabilities: ['template.use', 'template.manage'] });
const admin = (userId: string): Principal =>
  makePrincipal({ userId, roles: ['admin'], capabilities: ['template.use', 'template.manage', 'template.manage_all'] });

const unit = async (c: Client, name: string, parent: string | null = null): Promise<string> =>
  (await c.query(`INSERT INTO org_units (name, parent_uuid, source) VALUES ($1, $2, 'local') RETURNING uuid`, [name, parent])).rows[0].uuid;
const user = (c: Client, id: string, name = id) => c.query('INSERT INTO users (id, name, email) VALUES ($1, $2, $3)', [id, name, `${id}@example.dk`]);
/** A linked directory user for `id` who sits in `units` (a bygger may publish to those units and the units below). */
const placeIn = async (c: Client, id: string, units: string[], disabled = false) => {
  const d = await c.query(`INSERT INTO directory_users (name, source, disabled, app_user_id) VALUES ($1, 'rollekatalog', $2, $1) RETURNING uuid`, [id, disabled]);
  for (const u of units) await c.query('INSERT INTO org_unit_members (directory_user_uuid, org_unit_uuid) VALUES ($1, $2)', [d.rows[0].uuid, u]);
};
const role = (c: Client, kind: 'role' | 'group', identifier: string, name = identifier, active = true) =>
  c.query(`INSERT INTO external_roles (kind, identifier, name, source, active) VALUES ($1, $2, $3, 'rollekatalog', $4)`, [kind, identifier, name, active]);
const count = async (c: Client, table: string, where = 'true') => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n as number;

// Statements expected to fail are sent without bind parameters: the simple protocol keeps the connection usable.
async function expectSqlState(p: Promise<unknown>, state: string | string[]) {
  const err = await p.then(() => undefined, (e: unknown) => e as { code?: string });
  expect(err, 'statement should have failed').toBeDefined();
  expect([state].flat()).toContain(err!.code);
}

/** Runs `fn` against a fresh schema with a real runner (claims mode unless overridden). */
const withEnv = (fn: (c: Client, env: CentralEnv) => Promise<void>) =>
  withFreshSchema(async (c, schema) => {
    const { runner, close } = schemaRunner(c, schema);
    try {
      await fn(c, { schema, runner, accessSource: 'claims', claimsMaxSeconds: 3600 });
    } finally {
      await close();
    }
  });

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe.skipIf(!hasPg)('central templates (real Postgres)', () => {
  it('create writes template, targets, version 1 and a content-free audit row; an unknown unit writes nothing', () =>
    withEnv(async (c, env) => {
      const a = await unit(c, 'A');
      const a1 = await unit(c, 'A1', a);
      await user(c, 'mgr', 'Mikkel Manager');
      await placeIn(c, 'mgr', [a]);
      await expect(create(admin('mgr'), { ...BASE, targets: [{ orgUnitUuid: MISSING }] }, env)).rejects.toMatchObject({ code: 'target_unknown' });
      expect(await count(c, 'central_templates')).toBe(0);

      const out = await create(bygger('mgr'), { ...BASE, targets: [{ orgUnitUuid: a1 }, { orgUnitUuid: a, includeDescendants: false }], changeNote: `  ${NOTE}  ` }, env);
      expect(out).toMatchObject({ prompt: BASE.prompt, status: 'active', currentVersion: 1, createdByName: 'Mikkel Manager', lastEditedByName: 'Mikkel Manager' });
      expect(out.targets).toHaveLength(2);
      expect((await c.query('SELECT created_by_user_id FROM central_templates')).rows[0].created_by_user_id).toBe('mgr');
      const v = (await c.query('SELECT * FROM central_template_versions')).rows;
      expect(v).toEqual([expect.objectContaining({ version: 1, change_type: 'create', change_note: NOTE, changed_by_user_id: 'mgr', changed_by_name: 'Mikkel Manager', principal_targets: [] })]);
      expect(v[0].content).toMatchObject({ name: 'Dialogmøde', prompt: BASE.prompt });
      const ev = (await c.query(`SELECT * FROM audit_events WHERE event_type = 'central_template.create'`)).rows;
      expect(ev).toEqual([expect.objectContaining({ actor_user_id: 'mgr', entity_type: 'central_template', entity_id: out.id, secondary_entity_id: null, outcome: 'success' })]);
      expect(ev[0].details).toEqual({ version: 1, targetCount: 2, principalTargetCount: 0 });
    }));

  it('is atomic: when the audit write fails nothing of the template, targets or version stays', () =>
    withEnv(async (c, env) => {
      const failing: SqlRunner = {
        query: (s, p) => env.runner.query(s, p),
        transaction: (fn) =>
          env.runner.transaction((tx) => fn({ query: (sql, params) => (sql.includes('audit_events') ? Promise.reject(new Error('audit down')) : tx.query(sql, params)) })),
      };
      const a = await unit(c, 'A');
      await user(c, 'mgr');
      await placeIn(c, 'mgr', [a]);
      await expect(create(bygger('mgr'), { ...BASE, targets: [{ orgUnitUuid: a }] }, { ...env, runner: failing })).rejects.toThrow('audit down');
      for (const t of ['central_templates', 'central_template_targets', 'central_template_versions']) expect(await count(c, t)).toBe(0);
    }));

  it('the tables enforce plain length bounds, closed values and a JSON-array snapshot (defence in depth)', () =>
    withFreshSchema(async (c) => {
      const tpl = (await c.query(`INSERT INTO central_templates (created_by_user_id, name, prompt) VALUES ('mgr', 'x', 'p') RETURNING id`)).rows[0].id;
      let n = 0;
      const ins = (note: string, changeType = 'create', principal = '[]') =>
        c.query(`INSERT INTO central_template_versions (template_id, version, change_type, change_note, content, targets, principal_targets) VALUES ('${tpl}', ${++n}, '${changeType}', '${note}', '{}', '[]', '${principal}')`);
      for (const ok of ['Rettet tone i afsnit 2', '😀'.repeat(10), 'y'.repeat(2000)]) await ins(ok);
      for (const bad of [() => ins('kort'), () => ins(' '.repeat(9)), () => ins('y'.repeat(2001)), () => ins('en lang nok note', 'delete'), () => ins('en lang nok note', 'create', '{"a":1}')]) {
        await expectSqlState(bad(), '23514');
      }
      const tplIns = (name: string, prompt = 'p', status = 'active') =>
        c.query(`INSERT INTO central_templates (created_by_user_id, name, prompt, status) VALUES ('mgr', '${name}', '${prompt}', '${status}')`);
      await tplIns('n'.repeat(120));
      for (const bad of [() => tplIns(''), () => tplIns('n'.repeat(121)), () => tplIns('x', '   '), () => tplIns('x', 'p', 'deleted')]) await expectSqlState(bad(), '23514');
    }));

  it('the changelog is append-only: UPDATE, DELETE, TRUNCATE and a cascading template delete are refused, without a prune bypass', () =>
    withFreshSchema(async (c) => {
      const id = (await c.query(`INSERT INTO central_templates (created_by_user_id, name, prompt) VALUES ('mgr', 'x', 'p') RETURNING id`)).rows[0].id;
      const ins = (v: number) => c.query(`INSERT INTO central_template_versions (template_id, version, change_type, change_note, content, targets) VALUES ('${id}', ${v}, 'create', 'en lang nok note', '{}', '[]')`);
      await ins(1);
      await ins(2);
      await expectSqlState(ins(2), '23505');
      await expectSqlState(c.query(`UPDATE central_template_versions SET change_note = 'noget helt andet her'`), '55000');
      await expectSqlState(c.query(`UPDATE central_template_versions SET principal_targets = '[]'::jsonb`), '55000');
      await expectSqlState(c.query('TRUNCATE central_template_versions'), '55000');
      await c.query(`SELECT set_config('audit.allow_prune', 'on', false)`);
      await expectSqlState(c.query('DELETE FROM central_template_versions'), '55000');
      await expectSqlState(c.query(`DELETE FROM central_templates WHERE id = '${id}'`), '55000');
      expect(await count(c, 'central_template_versions')).toBe(2);
    }));

  it('update: version +1, a full snapshot per version, old snapshots untouched; units-only is a retarget', () =>
    withEnv(async (c, env) => {
      const a = await unit(c, 'A');
      const a1 = await unit(c, 'A1', a);
      await user(c, 'mgr', 'Mikkel Manager');
      await placeIn(c, 'mgr', [a]);
      const mgr = bygger('mgr');
      const tpl = await create(mgr, { ...BASE, targets: [{ orgUnitUuid: a }] }, env);
      const v1 = (await listVersions(mgr, tpl.id, env))[0].content;
      const out = await update(mgr, tpl.id, { baseVersion: 1, changeNote: NOTE, prompt: 'Helt ny prompt.', includeDato: true }, env);
      expect(out).toMatchObject({ currentVersion: 2, prompt: 'Helt ny prompt.', includeDato: true, name: 'Dialogmøde' });
      await update(mgr, tpl.id, { baseVersion: 2, changeNote: NOTE, targets: [{ orgUnitUuid: a1 }] }, env);

      const versions = await listVersions(mgr, tpl.id, env);
      expect(versions.map((v) => [v.version, v.changeType])).toEqual([[3, 'retarget'], [2, 'update'], [1, 'create']]);
      expect(versions[2].content).toEqual(v1);
      expect(versions[2].targets).toEqual([{ orgUnitUuid: a, includeDescendants: true }]);
      expect(versions[0]).toMatchObject({ changedByName: 'Mikkel Manager', targets: [{ orgUnitUuid: a1, includeDescendants: true }] });
      expect((await c.query(`SELECT event_type, details FROM audit_events WHERE event_type <> 'central_template.create' ORDER BY id`)).rows).toEqual([
        { event_type: 'central_template.update', details: { version: 2, changedFields: ['prompt', 'includeDato'] } },
        { event_type: 'central_template.retarget', details: { version: 3, targetCount: 1, principalTargetCount: 0 } },
      ]);
      // A deleted target unit drops the target row only; the snapshot still names it.
      await c.query('DELETE FROM org_units WHERE uuid = $1', [a1]);
      expect(await count(c, 'central_template_targets')).toBe(0);
      expect((await listVersions(mgr, tpl.id, env))[0].targets).toEqual([{ orgUnitUuid: a1, includeDescendants: true }]);
    }));

  it('a bygger publishes to their own unit and the units below it, never elsewhere; an admin anywhere', () =>
    withEnv(async (c, env) => {
      const top = await unit(c, 'Kommune');
      const afd = await unit(c, 'Afdeling', top);
      const team = await unit(c, 'Team', afd);
      const other = await unit(c, 'Anden afdeling', top);
      await user(c, 'mgr', 'Mikkel Manager');
      await user(c, 'off', 'Otto Ophørt');
      await user(c, 'adm', 'Anne Admin');
      await placeIn(c, 'mgr', [afd]);
      await placeIn(c, 'off', [afd], true);
      const mgr = bygger('mgr');
      env = { ...env, rollekatalogOrganisation: true };

      // Own unit and the one below it: allowed. The parent and a sibling: refused, audited, nothing written.
      const tpl = await create(mgr, { ...BASE, targets: [{ orgUnitUuid: afd }, { orgUnitUuid: team }] }, env);
      for (const outside of [top, other]) {
        await expect(create(mgr, { ...BASE, targets: [{ orgUnitUuid: outside }] }, env)).rejects.toMatchObject({ code: 'target_outside_own_units' });
        await expect(update(mgr, tpl.id, { baseVersion: 1, changeNote: NOTE, targets: [{ orgUnitUuid: afd }, { orgUnitUuid: outside }] }, env)).rejects.toMatchObject({
          code: 'target_outside_own_units',
        });
      }
      expect(await count(c, 'central_templates')).toBe(1);
      expect(recordAuthzDenied).toHaveBeenCalledWith(expect.objectContaining({ reason: 'target_outside_own_units' }));

      // The audience list shows the bygger their own tree only, with its root as a root.
      const units = await service.listAudienceOrgUnits(mgr, env);
      expect(units.map((u) => [u.uuid, u.parentUuid]).sort()).toEqual([[afd, null], [team, afd]].sort());

      // A disabled directory user sits nowhere; an admin may pick any unit.
      await expect(create(bygger('off'), { ...BASE, targets: [{ orgUnitUuid: team }] }, env)).rejects.toMatchObject({ code: 'target_outside_own_units' });
      await expect(create(admin('adm'), { ...BASE, targets: [{ orgUnitUuid: top }, { orgUnitUuid: other }] }, env)).resolves.toMatchObject({ currentVersion: 1 });
      // Moved to another department in Rollekatalog: the old unit is no longer theirs to add, but stays on the template.
      await c.query(`UPDATE org_unit_members SET org_unit_uuid = $1 WHERE directory_user_uuid = (SELECT uuid FROM directory_users WHERE app_user_id = 'mgr')`, [other]);
      await expect(create(mgr, { ...BASE, targets: [{ orgUnitUuid: afd }] }, env)).rejects.toMatchObject({ code: 'target_outside_own_units' });
      await expect(update(mgr, tpl.id, { baseVersion: 1, changeNote: NOTE, targets: [{ orgUnitUuid: afd }, { orgUnitUuid: other }] }, env)).resolves.toMatchObject({ currentVersion: 2 });
      // Units outside their tree are named for the editor and the list; the changelog snapshot holds no names.
      const named = [expect.objectContaining({ orgUnitUuid: afd, name: 'Afdeling' }), expect.objectContaining({ orgUnitUuid: other, name: 'Anden afdeling' })];
      expect((await service.getManageableTemplate(mgr, tpl.id, env)).targets).toEqual(expect.arrayContaining(named));
      expect((await service.listManageableTemplates(mgr, {}, env))[0].targets).toEqual(expect.arrayContaining(named));
      expect((await service.listVersions(mgr, tpl.id, env))[0].targets.every((t) => !('name' in t))).toBe(true);
    }));

  it('two concurrent updates with the same baseVersion: exactly one succeeds, the other conflicts', () =>
    withEnv(async (c, env) => {
      const tpl = await create(bygger('mgr'), BASE, env);
      const results = await Promise.allSettled([
        update(bygger('mgr'), tpl.id, { baseVersion: 1, changeNote: 'Ændring fra den første leder', prompt: 'Prompt fra leder et.' }, env),
        update(admin('adm'), tpl.id, { baseVersion: 1, changeNote: 'Ændring fra den anden leder', prompt: 'Prompt fra leder to.' }, env),
      ]);
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toBeInstanceOf(VersionConflictError);
      expect(failed[0].reason.currentVersion).toBe(2);
      expect(await count(c, 'central_template_versions')).toBe(2);
      expect(await count(c, 'audit_events', `event_type = 'central_template.update'`)).toBe(1);
      const row = (await c.query('SELECT prompt FROM central_templates')).rows[0];
      expect((await c.query(`SELECT content FROM central_template_versions WHERE version = 2`)).rows[0].content.prompt).toBe(row.prompt);
    }));

  it("ownership: another bygger gets 404 for every read and write (as for an unknown id); an administrator manages everything", () =>
    withEnv(async (c, env) => {
      await user(c, 'b', 'Olga Ejer');
      await user(c, 'adm', 'Anders Admin');
      const theirs = await create(bygger('b'), BASE, env);
      const mine = await create(bygger('a'), { ...BASE, name: 'Min' }, env);
      const orphan = (await c.query(`INSERT INTO central_templates (name, prompt) VALUES ('x', 'p') RETURNING id`)).rows[0].id;
      for (const run of [
        () => getManageableTemplate(bygger('a'), theirs.id, env),
        () => listVersions(bygger('a'), theirs.id, env),
        () => update(bygger('a'), theirs.id, { baseVersion: 1, changeNote: NOTE, name: 'X' }, env),
        () => archive(bygger('a'), theirs.id, { baseVersion: 1, changeNote: NOTE }, env),
        () => getManageableTemplate(bygger('a'), MISSING, env),
        () => getManageableTemplate(bygger('a'), orphan, env),
      ]) {
        await expect(run()).rejects.toBeInstanceOf(NotFoundError);
      }
      expect((await c.query('SELECT name, current_version, status FROM central_templates WHERE id = $1', [theirs.id])).rows[0]).toEqual({ name: 'Dialogmøde', current_version: 1, status: 'active' });
      const ids = async (p: Principal) => (await listManageableTemplates(p, { status: 'all' }, env)).map((x) => x.id).sort();
      expect(await ids(bygger('a'))).toEqual([mine.id]);
      expect(await ids(admin('g'))).toEqual([theirs.id, mine.id, orphan].sort());

      // An administrator's edit is named as the last editor; the creator still owns it.
      await update(admin('adm'), theirs.id, { baseVersion: 1, changeNote: NOTE, name: 'Nyt navn' }, env);
      const [item] = await listManageableTemplates(bygger('b'), {}, env);
      const detail = await getManageableTemplate(bygger('b'), theirs.id, env);
      expect(item).toMatchObject({ currentVersion: 2, createdByName: 'Olga Ejer', lastEditedByName: 'Anders Admin' });
      expect(detail).toMatchObject({ createdByName: 'Olga Ejer', lastEditedByName: 'Anders Admin', lastEditedAt: item.lastEditedAt });
      const v2 = (await c.query('SELECT changed_at FROM central_template_versions WHERE template_id = $1 AND version = 2', [theirs.id])).rows[0];
      expect(detail.lastEditedAt).toBe(new Date(v2.changed_at).toISOString());
    }));

  it('a refused write is rolled back and leaves one authz.denied (not_owner, version_conflict); an unknown id is no refusal', () =>
    withEnv(async (c, env) => {
      const theirs = await create(bygger('b'), BASE, env);
      const before = await count(c, 'audit_events');
      recordAuthzDenied.mockClear();
      await expect(update(bygger('a'), theirs.id, { baseVersion: 1, changeNote: NOTE, name: 'X' }, env)).rejects.toBeInstanceOf(NotFoundError);
      await expect(update(bygger('b'), theirs.id, { baseVersion: 7, changeNote: NOTE, name: 'X' }, env)).rejects.toBeInstanceOf(VersionConflictError);
      await expect(archive(bygger('a'), MISSING, { baseVersion: 1, changeNote: NOTE }, env)).rejects.toBeInstanceOf(NotFoundError);
      expect(recordAuthzDenied.mock.calls.map((x) => x[0])).toEqual([
        { actorUserId: 'a', required: 'template.manage', reason: 'not_owner', entityType: 'central_template', entityId: theirs.id },
        { actorUserId: 'b', required: 'template.manage', reason: 'version_conflict', entityType: 'central_template', entityId: theirs.id },
      ]);
      expect(await count(c, 'audit_events')).toBe(before);
      expect((await c.query('SELECT current_version FROM central_templates')).rows[0].current_version).toBe(1);
    }));

  it('archive and restore round-trip with a version row each; no hard delete; no name, prompt or note in any audit row', () =>
    withEnv(async (c, env) => {
      const mgr = bygger('mgr');
      const secret = { name: 'Hemmeligt navn', prompt: 'Hemmelig promptTekst', changeNote: 'Hemmelig ændringsnote her' };
      const tpl = await create(mgr, { ...BASE, ...secret }, env);
      expect(await archive(mgr, tpl.id, { baseVersion: 1, changeNote: secret.changeNote }, env)).toMatchObject({ status: 'archived', currentVersion: 2 });
      expect(await listManageableTemplates(mgr, {}, env)).toEqual([]);
      expect((await listManageableTemplates(mgr, { status: 'archived' }, env)).map((x) => x.id)).toEqual([tpl.id]);
      await expect(update(mgr, tpl.id, { baseVersion: 2, changeNote: NOTE, name: 'X' }, env)).rejects.toMatchObject({ code: 'template_archived' });
      expect(await restore(mgr, tpl.id, { baseVersion: 2, changeNote: secret.changeNote }, env)).toMatchObject({ status: 'active', currentVersion: 3 });
      expect((await listVersions(mgr, tpl.id, env)).map((v) => v.changeType)).toEqual(['restore', 'archive', 'create']);
      expect(await count(c, 'central_templates')).toBe(1);
      const rows = (await c.query(`SELECT * FROM audit_events WHERE event_type LIKE 'central_template.%'`)).rows;
      expect(rows).toHaveLength(3);
      for (const s of ['Hemmeligt', 'promptTekst', 'ændringsnote']) expect(JSON.stringify(rows)).not.toContain(s);
    }));

  describe('role/group targets', () => {
    it('created with names snapshotted and counts-only audit; only ACTIVE entries can be added; a withdrawn kept one shows inactive', () =>
      withEnv(async (c, env) => {
        await role(c, 'role', 'sagsbehandler', 'Sagsbehandler');
        await role(c, 'group', 'social', 'Socialforvaltningen');
        await role(c, 'role', 'gone', 'Udgået', false);
        const adm = admin('adm');
        for (const identifier of ['gone', 'finnes-ikke']) {
          await expect(create(adm, { ...BASE, principalTargets: [{ kind: 'role', identifier }] }, env)).rejects.toMatchObject({ code: 'principal_target_unknown' });
        }
        const out = await create(adm, { ...BASE, principalTargets: [{ kind: 'role', identifier: 'sagsbehandler' }, { kind: 'group', identifier: 'social' }] }, env);
        expect(out.principalTargets).toEqual([
          { kind: 'group', identifier: 'social', name: 'Socialforvaltningen', status: 'active', holders: 0 },
          { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler', status: 'active', holders: 0 },
        ]);
        const ev = (await c.query(`SELECT details FROM audit_events WHERE event_type = 'central_template.create'`)).rows[0];
        expect(ev.details).toEqual({ version: 1, targetCount: 0, principalTargetCount: 2 });

        await c.query(`UPDATE external_roles SET active = false WHERE identifier = 'social'`);
        expect((await getManageableTemplate(adm, out.id, env)).principalTargets[0].status).toBe('inactive');
        const next = await update(adm, out.id, { baseVersion: 1, changeNote: NOTE, principalTargets: [{ kind: 'group', identifier: 'social' }] }, env);
        expect(next.principalTargets).toHaveLength(1);
        const v = (await c.query('SELECT principal_targets FROM central_template_versions ORDER BY version')).rows.map((r) => r.principal_targets);
        expect(v[0]).toEqual([
          { kind: 'group', identifier: 'social', name: 'Socialforvaltningen' },
          { kind: 'role', identifier: 'sagsbehandler', name: 'Sagsbehandler' },
        ]);
        expect(v[1]).toEqual([{ kind: 'group', identifier: 'social', name: 'Socialforvaltningen' }]);
      }));

    it('can only be ADDED in claims mode; an existing audience can still be cleared elsewhere', () =>
      withEnv(async (c, env) => {
        await role(c, 'role', 'a');
        const target = { principalTargets: [{ kind: 'role' as const, identifier: 'a' }] };
        const local = { ...env, accessSource: 'local' as const };
        await expect(create(admin('adm'), { ...BASE, ...target }, local)).rejects.toMatchObject({ code: 'principal_targets_need_claims' });
        expect(await count(c, 'central_templates')).toBe(0);
        const tpl = await create(admin('adm'), { ...BASE, ...target }, env);
        expect((await update(admin('adm'), tpl.id, { baseVersion: 1, changeNote: NOTE, principalTargets: [] }, local)).principalTargets).toEqual([]);
      }));

    it('the catalogue cannot lose a targeted entry (RESTRICT) nor hold a target that is not in it', () =>
      withEnv(async (c, env) => {
        await role(c, 'role', 'a');
        await role(c, 'role', 'free');
        const tpl = await create(admin('adm'), { ...BASE, principalTargets: [{ kind: 'role', identifier: 'a' }] }, env);
        await expectSqlState(c.query(`DELETE FROM external_roles WHERE identifier = 'a'`), '23503');
        await c.query(`DELETE FROM external_roles WHERE identifier = 'free'`);
        await expectSqlState(c.query(`INSERT INTO central_template_principal_targets (template_id, kind, identifier) VALUES ('${tpl.id}', 'role', 'ukendt')`), '23503');
        await expectSqlState(c.query(`INSERT INTO central_template_principal_targets (template_id, kind, identifier) VALUES ('${tpl.id}', 'user', 'a')`), ['23503', '23514']);
      }));

    it('holders: a COUNT of fresh claim rows of linked, enabled users; none outside claims mode', () =>
      withEnv(async (c, env) => {
        for (const u of ['u1', 'u2', 'u3', 'u4']) await user(c, u);
        await role(c, 'role', 'a');
        await role(c, 'role', 'b');
        for (const [u, disabled] of [['u1', false], ['u2', false], ['u3', true]] as const) {
          await c.query(`INSERT INTO directory_users (ext_user_id, name, source, app_user_id, disabled) VALUES ($1, $1, 'claims', $1, $2)`, [u, disabled]);
        }
        // u1 fresh; u2 stale; u3 disabled; u4 has no directory user.
        for (const [u, age] of [['u1', 0], ['u2', 7200], ['u3', 0], ['u4', 0]] as const) {
          await c.query(`INSERT INTO user_external_roles (user_id, kind, identifier, seen_at) VALUES ($1, 'role', 'a', now() - make_interval(secs => $2::int))`, [u, age]);
        }
        expect((await listCatalogue(env)).entries.map((e) => [e.identifier, e.holders])).toEqual([['a', 1], ['b', 0]]);
        const tpl = await create(admin('adm'), { ...BASE, principalTargets: [{ kind: 'role', identifier: 'a' }, { kind: 'role', identifier: 'b' }] }, env);
        expect(tpl.principalTargets.map((p) => p.holders)).toEqual([1, 0]);
        expect((await listManageableTemplates(admin('adm'), {}, env))[0].principalTargets.map((p) => p.holders)).toEqual([1, 0]);
        const local = { ...env, accessSource: 'local' as const, claimsMaxSeconds: undefined };
        expect((await listCatalogue(local)).entries.every((e) => e.holders === 0)).toBe(true);
      }));
  });
});
