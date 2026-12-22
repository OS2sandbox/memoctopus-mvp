// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// End to end: mock Rollekatalog -> runSync -> an app user linked to its directory row ->
// resolvePrincipal. What the sync writes is exactly what the permission code reads.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { hasPg, withFreshSchema, pgSchemaEnv } from '@/test/pg';

// resolvePrincipal uses the app's Drizzle instance: point it at the throwaway schema's connection
// (Drizzle's unqualified table names resolve through its search_path).
const holder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/db', async () => {
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const schema = await import('@/lib/db/schema');
  const db = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = drizzle(holder.client as Client, { schema }) as unknown as Record<string | symbol, unknown>;
        const value = real[prop];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(real) : value;
      },
    },
  );
  return { db, pool: {} };
});

import { resolvePrincipal } from '@/lib/authz/principal';
import type { Principal } from '@/lib/authz/types';
import { createRollekatalogClient } from './client';
import { fixtureData, startMockRollekatalog, type MockRollekatalog } from './mock-server';
import { runSync } from './sync';

const U = (n: number) => `7e5e0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const O = (n: number) => `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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
  vi.stubEnv('ACCESS_SOURCE', 'rollekatalog');
  vi.stubEnv('ROLLEKATALOG_URL', mock.url);
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', mock.readKey);
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', mock.orgKey);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  holder.client = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.allSettled(opened.splice(0).map((c) => c.end()));
});
const schemaEnv = pgSchemaEnv(opened);

interface World {
  c: Client;
  sync: () => ReturnType<typeof runSync>;
  /** Links an app account to the directory row exactly as login matching does (app_user_id) and resolves it. */
  principalOf: (n: number) => Promise<Principal>;
}
const app = (n: number) => `app-${U(n)}`;
const withWorld = (fn: (w: World) => Promise<void>) =>
  withFreshSchema(async (c, schema) => {
    holder.client = c;
    const env = schemaEnv(schema);
    let tick = 0;
    const base = Date.now();
    const client = createRollekatalogClient({ backoffMs: 1, sleep: async () => {} });
    await fn({
      c,
      sync: () => runSync({ trigger: 'cron', kind: 'full' }, { env, now: () => new Date(base + ++tick), client }),
      principalOf: async (n) => {
        await c.query('INSERT INTO users (id, name, email) VALUES ($1, $1, $2) ON CONFLICT DO NOTHING', [app(n), `${app(n)}@example.dk`]);
        await c.query('UPDATE directory_users SET app_user_id = $1 WHERE uuid = $2', [app(n), U(n)]);
        return resolvePrincipal(app(n));
      },
    });
  });
type RA = { userId: string; assignments: unknown[] };
const without = (userId: string) => {
  const d = fixtureData();
  mock.setData({ users: d.users.filter((u) => u.userId !== userId), roleAssignments: (d.roleAssignments as RA[]).filter((a) => a.userId !== userId) });
};
const GONE = { disabled: true, capabilities: [], roles: [] };

describe.skipIf(!hasPg)('Rollekatalog sync -> principal (real Postgres)', () => {
  it('every bygger becomes an unscoped bygger whatever its constraints: template.manage, no administration', () =>
    withWorld(async (w) => {
      expect((await w.sync()).status).toBe('success');
      const jens = await w.principalOf(2); // constraint = Borgerservice
      expect(jens).toMatchObject({ disabled: false, source: 'rollekatalog', roles: ['bruger', 'bygger'], capabilities: ['template.use', 'template.manage'] });
      for (const n of [3, 4, 7, 8]) {
        // two units, an unknown unit, none, only an unknown unit
        const p = await w.principalOf(n);
        expect(p.capabilities, `user ${n}`).toContain('template.manage');
        expect(p.capabilities, `user ${n}`).not.toContain('template.manage_all');
      }
    }));

  it('admin is global, even with an org-unit constraint attached; without admin in ROLLEKATALOG_GLOBAL_ROLES there is no row', () =>
    withWorld(async (w) => {
      await w.sync();
      for (const n of [1, 9]) {
        expect((await w.principalOf(n)).capabilities).toEqual(expect.arrayContaining(['access.manage', 'sync.run', 'audit.export', 'template.manage_all']));
      }
      vi.stubEnv('ROLLEKATALOG_GLOBAL_ROLES', 'none');
      await w.sync();
      expect((await resolvePrincipal(app(9))).roles).not.toContain('admin');
      expect((await w.principalOf(2)).roles).toContain('bygger');
    }));

  it('a user disabled in Rollekatalog has no capabilities, although the roles are still listed upstream', () =>
    withWorld(async (w) => {
      await w.sync();
      expect((await w.c.query('SELECT count(*)::int AS n FROM role_assignments WHERE directory_user_uuid = $1', [U(5)])).rows[0].n).toBe(1);
      expect(await w.principalOf(5)).toMatchObject(GONE);
    }));

  it('a leaver loses everything and their sessions in the sync that disables them; a colleague keeps theirs', () =>
    withWorld(async (w) => {
      await w.sync();
      expect((await w.principalOf(9)).capabilities).toContain('sync.run');
      await w.principalOf(3);
      for (const u of [app(9), app(3)]) {
        await w.c.query(`INSERT INTO sessions (id, expires_at, token, user_id) VALUES ($1, now() + interval '7 days', $2, $3)`, [`${u}-s`, `${u}-tok`, u]);
      }
      without('rune.a');
      expect((await w.sync()).counts.sessionsRevoked).toBe(1);
      expect((await w.c.query('SELECT user_id FROM sessions')).rows.map((s) => s.user_id)).toEqual([app(3)]);
      expect(await resolvePrincipal(app(9))).toMatchObject(GONE);
    }));

  it('a moved constraint changes nothing; a role revoked upstream is gone after the next sync, the baseline stays', () =>
    withWorld(async (w) => {
      await w.sync();
      expect((await w.principalOf(2)).capabilities).toContain('template.manage');
      const d = fixtureData();
      const moved = { roleIdentifier: 'bygger', roleConstraintValues: [{ constraintType: 'http://digital-identity.dk/constraints/orgunit/1', constraintValues: [O(4)] }] };
      mock.setData({ roleAssignments: (d.roleAssignments as RA[]).map((a) => (a.userId === 'jens.t' ? { ...a, assignments: [moved] } : a)) });
      expect((await w.sync()).counts).toMatchObject({ assignmentsUpserted: 0, assignmentsRemoved: 0 });
      mock.setData({ roleAssignments: (d.roleAssignments as RA[]).filter((a) => a.userId !== 'jens.t') });
      await w.sync();
      expect(await resolvePrincipal(app(2))).toMatchObject({ roles: ['bruger'], capabilities: ['template.use'] });
    }));

  it('local mode ignores mirrored grants, and rollekatalog mode ignores a leftover source=local grant', () =>
    withWorld(async (w) => {
      await w.sync();
      await w.c.query(`INSERT INTO role_assignments (directory_user_uuid, role_key, source) VALUES ($1, 'admin', 'local')`, [U(7)]);
      expect((await w.principalOf(7)).roles).not.toContain('admin');
      vi.stubEnv('ACCESS_SOURCE', 'local');
      expect(await w.principalOf(2)).toMatchObject({ source: 'baseline', capabilities: ['template.use'] });
      expect((await w.principalOf(9)).capabilities).not.toContain('sync.run');
    }));

  it('grants older than ROLE_STALE_MAX_SECONDS vanish (the baseline stays), and an unchanged re-sync brings them back', () =>
    withWorld(async (w) => {
      await w.sync();
      const age = () => w.c.query(`UPDATE role_assignments SET synced_at = now() - interval '2 days' WHERE source = 'rollekatalog'`);
      await age();
      expect(await w.principalOf(2)).toMatchObject({ disabled: false, roles: ['bruger'], capabilities: ['template.use'] });
      expect((await w.sync()).counts.assignmentsUpserted).toBe(0);
      expect((await resolvePrincipal(app(2))).capabilities).toContain('template.manage');
      await age();
      vi.stubEnv('ROLE_STALE_MAX_SECONDS', String(3 * 86_400)); // read at call time
      expect((await resolvePrincipal(app(2))).capabilities).toContain('template.manage');
    }));
});
