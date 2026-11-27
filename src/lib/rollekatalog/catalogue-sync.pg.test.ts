// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// The real catalogue refresh (mock Rollekatalog over HTTP, real SQL, lock and transaction): the
// upsert, deactivation instead of deletion, the references that must survive, the guards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { addUser, hasPg, withFreshSchema, pgSchemaEnv } from '@/test/pg';

vi.mock('@/lib/db', () => ({ pool: {}, db: {} }));

import { createRollekatalogClient } from './client';
import { runCatalogueRefresh } from './catalogue-sync';
import { startMockRollekatalog, type MockRollekatalog } from './mock-server';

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
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.allSettled(opened.splice(0).map((c) => c.end()));
});

const schemaEnv = pgSchemaEnv(opened);
const refresh = (schema: string, force = false) =>
  runCatalogueRefresh({ trigger: 'cron', force }, { env: schemaEnv(schema), client: createRollekatalogClient({ backoffMs: 1, sleep: async () => {} }) });
const catalogueRows = async (c: Client) => (await c.query(`SELECT kind, identifier, name, source, active FROM external_roles ORDER BY kind, identifier`)).rows;
const entry = async (c: Client, identifier: string) => (await catalogueRows(c)).find((x) => x.identifier === identifier);
const count = async (c: Client, sql: string) => (await c.query(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0].n;
const withoutLeder = () => mock.setData({ userRoles: (mock.getData().userRoles as Array<{ identifier: string | null }>).filter((r) => r.identifier !== 'leder') });

describe.skipIf(!hasPg)('role catalogue refresh (real Postgres)', () => {
  it('fills the catalogue from user roles and role groups with GETs and the READ key only, then refreshes names idempotently', () =>
    withFreshSchema(async (c, schema) => {
      expect(await refresh(schema)).toEqual({ status: 'success', counts: { fetched: 6, added: 6, updated: 0, deactivated: 0, skipped: 0 }, errorCode: null });
      expect(await catalogueRows(c)).toEqual(
        [
          ['group', '11', 'Rollebuket: Socialforvaltningen'],
          ['group', '12', 'Rollebuket: Skole og dagtilbud'],
          ['role', '104', 'Rolle uden identifikator'],
          ['role', 'bygger', 'Bygger'],
          ['role', 'leder', 'Leder'],
          ['role', 'sagsbehandler', 'Sagsbehandler'],
        ].map(([kind, identifier, name]) => ({ kind, identifier, name, source: 'rollekatalog', active: true })),
      );
      expect(mock.requests.every((q) => q.method === 'GET' && q.keyRole === 'read')).toBe(true);
      mock.setData({ roleGroups: [{ id: 11, name: 'Omdøbt buket' }, { id: 12, name: 'Rollebuket: Skole og dagtilbud' }] });
      expect((await refresh(schema)).counts).toMatchObject({ added: 0, updated: 6, deactivated: 0 });
      expect((await entry(c, '11'))!.name).toBe('Omdøbt buket');
    }));

  it('a withdrawn entry is DEACTIVATED, never deleted: the people holding it and the templates targeting it keep their reference; a returning one is reactivated', () =>
    withFreshSchema(async (c, schema) => {
      await refresh(schema);
      await addUser(c, 'u1');
      await c.query(`INSERT INTO user_external_roles (user_id, kind, identifier) VALUES ('u1', 'role', 'leder')`);
      const tpl = await c.query(`INSERT INTO central_templates (name, prompt) VALUES ('Org-bred', 'P') RETURNING id`);
      await c.query(`INSERT INTO central_template_principal_targets (template_id, kind, identifier) VALUES ($1, 'role', 'leder')`, [tpl.rows[0].id]);
      withoutLeder();
      expect(await refresh(schema)).toMatchObject({ status: 'success', counts: { fetched: 5, deactivated: 1 } });
      expect(await entry(c, 'leder')).toMatchObject({ active: false });
      expect([(await catalogueRows(c)).length, await count(c, 'user_external_roles'), await count(c, 'central_template_principal_targets')]).toEqual([6, 1, 1]);
      mock.resetData();
      await refresh(schema);
      expect(await entry(c, 'leder')).toMatchObject({ active: true });
    }));

  it("never touches a config row: its key is left out of the refresh (config wins) and a config-only entry stays active", () =>
    withFreshSchema(async (c, schema) => {
      await c.query(`INSERT INTO external_roles (kind, identifier, name, source) VALUES ('role', 'leder', 'Min leder', 'config'), ('group', 'kun-config', 'Kun config', 'config')`);
      expect((await refresh(schema)).status).toBe('success');
      expect(await entry(c, 'leder')).toMatchObject({ name: 'Min leder', source: 'config', active: true });
      expect(await entry(c, 'kun-config')).toMatchObject({ source: 'config', active: true });
      expect(await catalogueRows(c)).toHaveLength(7);
    }));

  it('an empty answer, or an empty list of ONE kind with active entries, aborts even when forced; a kind switched off is left alone', () =>
    withFreshSchema(async (c, schema) => {
      await refresh(schema);
      const before = await catalogueRows(c);
      mock.setData({ userRoles: [], roleGroups: [] });
      expect(await refresh(schema, true)).toMatchObject({ status: 'aborted', errorCode: 'empty_response' });
      mock.resetData();
      mock.setData({ roleGroups: [] });
      for (const force of [false, true]) expect(await refresh(schema, force)).toMatchObject({ status: 'aborted', errorCode: 'empty_response' });
      expect(await catalogueRows(c)).toEqual(before);
      vi.stubEnv('ROLLEKATALOG_ROLEGROUPS_PATH', 'none');
      expect(await refresh(schema)).toMatchObject({ status: 'success', counts: { fetched: 4, deactivated: 0 } });
      expect((await catalogueRows(c)).filter((x) => x.kind === 'group').every((x) => x.active)).toBe(true);
    }));

  it('too many removals abort unless forced; the forced run deactivates them', () =>
    withFreshSchema(async (c, schema) => {
      const many = Array.from({ length: 20 }, (_, i) => ({ id: 1000 + i, identifier: `r${i}`, name: `Rolle ${i}` }));
      mock.setData({ userRoles: many, roleGroups: [{ id: 1, name: 'Buket' }] });
      expect((await refresh(schema)).counts.added).toBe(21);
      mock.setData({ userRoles: many.slice(0, 10) });
      expect(await refresh(schema)).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
      expect(await count(c, 'external_roles WHERE active')).toBe(21);
      expect(await refresh(schema, true)).toMatchObject({ status: 'success', counts: { deactivated: 10 } });
      expect(await count(c, 'external_roles WHERE active')).toBe(11);
    }));

  it('a failed fetch changes nothing and reports only the short code, never a key, URL or role name', () =>
    withFreshSchema(async (c, schema) => {
      await refresh(schema);
      const before = await catalogueRows(c);
      mock.setFaults([{ match: '/api/read/rolegroups', status: 500, times: 10 }]);
      expect(await refresh(schema)).toMatchObject({ status: 'error', errorCode: 'server_error' });
      mock.setFaults([]);
      vi.stubEnv('ROLLEKATALOG_READ_API_KEY', 'wrong-key-value');
      const r = await refresh(schema);
      expect(r).toMatchObject({ status: 'error', errorCode: 'unauthorized' });
      expect(await catalogueRows(c)).toEqual(before);
      expect(JSON.stringify(r) + JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/wrong-key-value|127\.0\.0\.1|Sagsbehandler/);
    }));

  it('two overlapping runs: one wins, the other answers already_running; the lock is free afterwards', () =>
    withFreshSchema(async (c, schema) => {
      mock.setFaults([{ match: '/api/read/userroles', delayMs: 300, times: 1 }]);
      const later = async () => {
        await new Promise((r) => setTimeout(r, 50));
        return refresh(schema);
      };
      const [a, b] = await Promise.all([refresh(schema), later()]);
      expect([a.status, b.status].sort()).toEqual(['already_running', 'success']);
      expect((await refresh(schema)).status).toBe('success');
      expect(await catalogueRows(c)).toHaveLength(6);
    }));
});
