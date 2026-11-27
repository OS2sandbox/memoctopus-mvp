// The audience rule over a real org tree and real role claims (Postgres 15+, TEST_DATABASE_URL).
import { describe, expect, it, vi } from 'vitest';
import type { Client } from 'pg';
import { hasPg, withFreshSchema } from '@/test/pg';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));

import { MAX_ORG_DEPTH } from '@/lib/authz/scope';
import { listCentralForUser, resolveCentralTemplate, type ResolveEnv } from './resolve';

const PROMPT = 'HEMMELIG-PROMPT-TEKST';
const MAX = 8 * 3600;
const UNKNOWN = '00000000-0000-4000-8000-000000000000';

function envOf(c: Client, schema: string, claimsMaxSeconds: number | null = MAX) {
  const calls: string[] = [];
  const env: ResolveEnv = {
    schema,
    claimsMaxSeconds,
    query: (text, params) => {
      calls.push(text);
      return c.query(text, params as unknown[]) as unknown as Promise<{ rows: Array<Record<string, unknown>> }>;
    },
  };
  return { env, calls };
}

const unit = async (c: Client, name: string, parent: string | null = null): Promise<string> =>
  (await c.query(`INSERT INTO org_units (name, parent_uuid, source) VALUES ($1, $2, 'local') RETURNING uuid`, [name, parent])).rows[0].uuid;

/** An app user, optionally linked to a directory user that is a member of the given units. */
async function person(c: Client, id: string, opts: { units?: string[]; linked?: boolean; disabled?: boolean } = {}) {
  await c.query('INSERT INTO users (id, name, email) VALUES ($1, $1, $2)', [id, `${id}@example.dk`]);
  if (opts.linked === false) return;
  const d = await c.query(`INSERT INTO directory_users (name, source, disabled, app_user_id) VALUES ($1, 'local', $2, $1) RETURNING uuid`, [id, opts.disabled ?? false]);
  for (const u of opts.units ?? []) await c.query('INSERT INTO org_unit_members (directory_user_uuid, org_unit_uuid) VALUES ($1, $2)', [d.rows[0].uuid, u]);
}

async function template(c: Client, name: string, targets: Array<{ unit: string; descendants?: boolean }>) {
  const id = (await c.query(`INSERT INTO central_templates (created_by_user_id, name, prompt, current_version) VALUES ('bygger', $1, $2, 5) RETURNING id`, [name, PROMPT])).rows[0].id as string;
  for (const t of targets) {
    await c.query('INSERT INTO central_template_targets (template_id, org_unit_uuid, include_descendants) VALUES ($1, $2, $3)', [id, t.unit, t.descendants ?? true]);
  }
  return id;
}

/** Kommune ─┬─ A ── A1 ── A11
 *           └─ B ── B1 */
async function tree(c: Client) {
  const root = await unit(c, 'Kommune');
  const a = await unit(c, 'A', root);
  const a1 = await unit(c, 'A1', a);
  const a11 = await unit(c, 'A11', a1);
  const b = await unit(c, 'B', root);
  const b1 = await unit(c, 'B1', b);
  return { root, a, a1, a11, b, b1 };
}

const ids = async (c: Client, schema: string, userId: string, max: number | null = MAX) =>
  (await listCentralForUser(userId, envOf(c, schema, max).env)).map((s) => s.id).sort();
const resolve = (c: Client, schema: string, userId: string, id: string, max: number | null = MAX) =>
  resolveCentralTemplate(userId, id, envOf(c, schema, max).env);

describe.skipIf(!hasPg)('central template audience (real Postgres)', () => {
  it('org units: members of a target, and of its descendants only with include_descendants; never upwards or sideways; the CURRENT tree counts', () =>
    withFreshSchema(async (c, schema) => {
      const t = await tree(c);
      const underA = await template(c, 'Under A', [{ unit: t.a }]);
      const underB = await template(c, 'Under B', [{ unit: t.b }]);
      const incl = await template(c, 'Med', [{ unit: t.a1, descendants: true }]);
      const excl = await template(c, 'Uden', [{ unit: t.a1, descendants: false }]);
      const both = await template(c, 'Begge', [{ unit: t.a11, descendants: false }, { unit: t.b1, descendants: false }]);
      await template(c, 'Ingen modtagere', []);
      await person(c, 'u-a1', { units: [t.a1] });
      await person(c, 'u-deep', { units: [t.a11] });
      await person(c, 'u-multi', { units: [t.a11, t.b1] });
      for (const [u, units] of [['u-a', [t.a]], ['u-root', [t.root]], ['u-b', [t.b]], ['u-sib', [await unit(c, 'A2', t.a)]]] as const) await person(c, u, { units: [...units] });

      expect(await ids(c, schema, 'u-a1')).toEqual([underA, incl, excl].sort());
      expect(await ids(c, schema, 'u-deep')).toEqual([underA, incl, both].sort());
      expect(await ids(c, schema, 'u-multi')).toEqual([underA, underB, incl, both].sort()); // each template once
      expect(await ids(c, schema, 'u-root')).toEqual([]);
      for (const [u, only] of [['u-a', underA], ['u-sib', underA], ['u-b', underB]]) {
        expect(await ids(c, schema, u)).toEqual([only]);
        expect(await resolve(c, schema, u, incl)).toBeNull();
      }
      expect(await resolve(c, schema, 'u-deep', incl)).toMatchObject({ id: incl, prompt: PROMPT, version: 5 });
      await c.query('UPDATE org_units SET parent_uuid = $1 WHERE uuid = $2', [t.b, t.a1]); // move A1 under B
      expect(await ids(c, schema, 'u-a1')).toEqual([underB, incl, excl].sort());
      expect(await resolve(c, schema, 'u-a1', underA)).toBeNull();
    }));

  it('fail closed: unlinked, disabled and unknown users receive nothing through either branch', () =>
    withFreshSchema(async (c, schema) => {
      const t = await tree(c);
      await c.query(`INSERT INTO external_roles (kind, identifier, name, source) VALUES ('role', 'r', 'r', 'config')`);
      const tpl = await template(c, 'Alle i A', [{ unit: t.a }]);
      await c.query(`INSERT INTO central_template_principal_targets (template_id, kind, identifier) VALUES ($1, 'role', 'r')`, [tpl]);
      await person(c, 'u-unlinked', { linked: false });
      await person(c, 'u-disabled', { units: [t.a1], disabled: true });
      await person(c, 'u-ok', { units: [t.a1] });
      for (const u of ['u-unlinked', 'u-disabled']) await c.query(`INSERT INTO user_external_roles (user_id, kind, identifier) VALUES ($1, 'role', 'r')`, [u]);
      for (const u of ['u-unlinked', 'u-disabled', 'no-such-user']) {
        expect(await ids(c, schema, u)).toEqual([]);
        expect(await resolve(c, schema, u, tpl)).toBeNull();
      }
      expect(await ids(c, schema, 'u-ok')).toEqual([tpl]);
    }));

  it('the list never reads or carries the prompt; a malformed id never reaches Postgres', () =>
    withFreshSchema(async (c, schema) => {
      const t = await tree(c);
      await template(c, 'T', [{ unit: t.a }]);
      await person(c, 'u-1', { units: [t.a] });
      const { env, calls } = envOf(c, schema);
      const list = await listCentralForUser('u-1', env);
      expect(list).toHaveLength(1);
      expect(JSON.stringify(list)).not.toContain(PROMPT);
      expect(calls.every((q) => !/\bprompt\b/.test(q))).toBe(true);
      expect(await resolveCentralTemplate('u-1', 'not-a-uuid', env)).toBeNull();
      expect(calls).toHaveLength(1);
    }));

  it(`a parent cycle and a self-parented unit terminate; ancestors deeper than MAX_ORG_DEPTH (${MAX_ORG_DEPTH}) are not covered`, () =>
    withFreshSchema(async (c, schema) => {
      const x = await unit(c, 'X');
      const y = await unit(c, 'Y', x);
      await c.query('UPDATE org_units SET parent_uuid = $1 WHERE uuid = $2', [y, x]); // X -> Y -> X
      const self = await unit(c, 'Selv');
      await c.query('UPDATE org_units SET parent_uuid = uuid WHERE uuid = $1', [self]);
      const viaCycle = await template(c, 'I cyklen', [{ unit: x }]);
      const viaSelf = await template(c, 'Selv', [{ unit: self }]);
      await person(c, 'u-cycle', { units: [y, self] });
      expect(await ids(c, schema, 'u-cycle')).toEqual([viaCycle, viaSelf].sort());

      const chain: string[] = [];
      for (let i = 0; i < MAX_ORG_DEPTH + 6; i++) chain.push(await unit(c, `N${i}`, chain[i - 1] ?? null));
      const tooFar = await template(c, 'Rod', [{ unit: chain[0] }]);
      const near = await template(c, 'Nær', [{ unit: chain[chain.length - 10] }]);
      await person(c, 'u-leaf', { units: [chain[chain.length - 1]] });
      expect(await ids(c, schema, 'u-leaf')).toEqual([near]);
      expect(await resolve(c, schema, 'u-leaf', tooFar)).toBeNull();
    }));

  it('stays ONE query and fast on a tree of a few thousand units', () =>
    withFreshSchema(async (c, schema) => {
      const root = await unit(c, 'Rod');
      const kids: string[] = [];
      for (let i = 0; i < 50; i++) kids.push(await unit(c, `K${i}`, root));
      let leaf = '';
      for (const k of kids) {
        leaf = (await c.query(`INSERT INTO org_units (name, parent_uuid, source) SELECT 'G' || g, $1::uuid, 'local' FROM generate_series(1, 60) g RETURNING uuid`, [k])).rows[0].uuid;
      }
      const all = await template(c, 'Hele kommunen', [{ unit: root }]);
      await template(c, 'Anden gren', [{ unit: kids[1] }]);
      await person(c, 'u-leaf', { units: [leaf] });
      const { env, calls } = envOf(c, schema);
      const t0 = Date.now();
      expect((await listCentralForUser('u-leaf', env)).map((s) => s.id)).toEqual([all]);
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(calls).toHaveLength(1);
    }), 60_000);

  describe('by role or group (claims mode)', () => {
    const catalogue = (c: Client, kind: 'role' | 'group', identifier: string) =>
      c.query(`INSERT INTO external_roles (kind, identifier, name, source) VALUES ($1, $2, $2, 'config')`, [kind, identifier]);
    /** The person's latest IdP login claimed this catalogue value `ageSeconds` ago. */
    const holds = (c: Client, userId: string, kind: 'role' | 'group', identifier: string, ageSeconds = 0) =>
      c.query(`INSERT INTO user_external_roles (user_id, kind, identifier, seen_at) VALUES ($1, $2, $3, now() - make_interval(secs => $4))`, [userId, kind, identifier, ageSeconds]);
    const target = (c: Client, templateId: string, kind: 'role' | 'group', identifier: string) =>
      c.query('INSERT INTO central_template_principal_targets (template_id, kind, identifier) VALUES ($1, $2, $3)', [templateId, kind, identifier]);

    /** A template targeted at the role `sagsbehandler` and no org unit. */
    async function wide(c: Client) {
      await catalogue(c, 'role', 'sagsbehandler');
      const id = await template(c, 'Org-bred', []);
      await target(c, id, 'role', 'sagsbehandler');
      return id;
    }

    it('a holder receives it (the prompt only through the resolver); a non-recipient, even holding a GROUP of the same identifier, gets the same null as an unknown id', () =>
      withFreshSchema(async (c, schema) => {
        const tpl = await wide(c);
        await catalogue(c, 'group', 'sagsbehandler');
        await person(c, 'u-yes');
        await holds(c, 'u-yes', 'role', 'sagsbehandler');
        await person(c, 'u-no');
        await holds(c, 'u-no', 'group', 'sagsbehandler');
        expect(await ids(c, schema, 'u-yes')).toEqual([tpl]);
        expect(await resolve(c, schema, 'u-yes', tpl)).toMatchObject({ id: tpl, prompt: PROMPT });
        expect(await ids(c, schema, 'u-no')).toEqual([]);
        expect(await resolve(c, schema, 'u-no', tpl)).toBeNull();
        expect(await resolve(c, schema, 'u-no', UNKNOWN)).toBeNull();
      }));

    it('the claim must be fresh (to the second) and the branch is off with a null freshness (not claims mode)', () =>
      withFreshSchema(async (c, schema) => {
        const tpl = await wide(c);
        await person(c, 'u-stale');
        await holds(c, 'u-stale', 'role', 'sagsbehandler', MAX + 5);
        await person(c, 'u-fresh');
        await holds(c, 'u-fresh', 'role', 'sagsbehandler', MAX - 60);
        expect(await ids(c, schema, 'u-stale')).toEqual([]);
        expect(await resolve(c, schema, 'u-stale', tpl)).toBeNull();
        expect(await ids(c, schema, 'u-fresh')).toEqual([tpl]);
        expect(await ids(c, schema, 'u-fresh', 30)).toEqual([]);
        expect(await ids(c, schema, 'u-fresh', null)).toEqual([]);
        expect(await resolve(c, schema, 'u-fresh', tpl, null)).toBeNull();
      }));

    it('a withdrawn catalogue entry, archiving, retargeting and a role gone at the next login each withdraw access at once', () =>
      withFreshSchema(async (c, schema) => {
        const tpl = await wide(c);
        await person(c, 'u-yes');
        await holds(c, 'u-yes', 'role', 'sagsbehandler');
        const steps: Array<[string, string]> = [
          [`UPDATE external_roles SET active = false`, `UPDATE external_roles SET active = true`],
          [`UPDATE central_templates SET status = 'archived'`, `UPDATE central_templates SET status = 'active'`],
          ['DELETE FROM central_template_principal_targets', `INSERT INTO central_template_principal_targets (template_id, kind, identifier) VALUES ('${tpl}', 'role', 'sagsbehandler')`],
        ];
        for (const [withdraw, undo] of steps) {
          await c.query(withdraw);
          expect([await ids(c, schema, 'u-yes'), await resolve(c, schema, 'u-yes', tpl)]).toEqual([[], null]);
          await c.query(undo);
          expect(await ids(c, schema, 'u-yes')).toEqual([tpl]);
        }
        await c.query(`DELETE FROM user_external_roles WHERE user_id = 'u-yes'`);
        expect(await ids(c, schema, 'u-yes')).toEqual([]);
      }));

    it('either branch is enough, and a template matched by both is listed once', () =>
      withFreshSchema(async (c, schema) => {
        const t = await tree(c);
        await catalogue(c, 'role', 'r');
        const both = await template(c, 'Begge', [{ unit: t.a1 }]);
        await target(c, both, 'role', 'r');
        const unitOnly = await template(c, 'Kun enhed', [{ unit: t.a1 }]);
        const roleOnly = await template(c, 'Kun rolle', []);
        await target(c, roleOnly, 'role', 'r');
        await person(c, 'u-unit', { units: [t.a1] });
        await person(c, 'u-role');
        await holds(c, 'u-role', 'role', 'r');
        await person(c, 'u-both', { units: [t.a1] });
        await holds(c, 'u-both', 'role', 'r');
        expect(await ids(c, schema, 'u-unit')).toEqual([both, unitOnly].sort());
        expect(await ids(c, schema, 'u-role')).toEqual([both, roleOnly].sort());
        expect(await ids(c, schema, 'u-both')).toEqual([both, unitOnly, roleOnly].sort());
      }));
  });
});
