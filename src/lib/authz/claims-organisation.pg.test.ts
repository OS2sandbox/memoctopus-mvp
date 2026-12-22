// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// The organisation-only Rollekatalog sync switched on for an installation that already runs claims mode with
// Microsoft logins: the real login hook, sync, principal and template services over one database, configured
// the way such a municipality is (preferred_username `abc@kommune.dk`, Rollekatalog userId `abc`).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type Client, type PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { addUser, hasPg, withFreshSchema } from '@/test/pg';

const TENANT = '99999999-8888-4777-8666-555555555555';
const DOMAIN = 'kommune.dk';
const NOTE = 'Første version til afdelingen';

// `@/lib/db` over the throwaway schema: the app's `public.` qualifier is rewritten, unqualified names (Drizzle)
// follow the search_path.
const holder = vi.hoisted(() => ({ pool: null as unknown, db: null as unknown }));
vi.mock('@/lib/db', () => ({
  get pool() {
    return holder.pool;
  },
  get db() {
    return holder.db;
  },
}));

import { stashLoginClaims } from '@/lib/authz/claims-stash';
import { startMockRollekatalog, type MockRollekatalog } from '@/lib/rollekatalog/mock-server';
import { runSync } from '@/lib/rollekatalog/sync';
import { createCentralTemplate, getManageableTemplate } from '@/lib/skabeloner/central';
import { createCentralTemplateSchema } from '@/lib/skabeloner/central-schemas';
import { listCentralForUser } from '@/lib/skabeloner/resolve';
import { runLoginHooks } from './login-hook';
import { resolvePrincipal } from './principal';

const O = (n: number) => `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BORGERSERVICE = O(2);
const TEAM = O(3); // below Borgerservice; anne.p, peter.d and rune.a sit here
const OKONOMI = O(4);

let mock: MockRollekatalog;
let configDir: string;
beforeAll(async () => {
  if (!hasPg) return;
  mock = await startMockRollekatalog();
  configDir = mkdtempSync(path.join(tmpdir(), 'claims-org-'));
  const file = path.join(configDir, 'auth.json');
  writeFileSync(
    file,
    JSON.stringify({
      providers: [{ type: 'entra', label: 'Microsoft', clientId: 'cid', clientSecret: 'x', tenantId: TENANT, rolesClaim: 'roles' }],
      roles: { appRoleMap: { admin: 'admin', bygger: 'bygger', bruger: 'bruger' } },
    }),
  );
  // Read once per process, so it is set before the first login.
  process.env.AUTH_CONFIG_FILE = file;
});
afterAll(async () => {
  if (!hasPg) return;
  delete process.env.AUTH_CONFIG_FILE;
  rmSync(configDir, { recursive: true, force: true });
  await mock.close();
});

const switchOn = () => {
  vi.stubEnv('ROLLEKATALOG_URL', mock.url);
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', mock.orgKey);
};
const switchOff = () => {
  vi.stubEnv('ROLLEKATALOG_URL', '');
  vi.stubEnv('ROLLEKATALOG_ORG_API_KEY', '');
};

beforeEach(() => {
  if (!hasPg) return;
  mock.resetData();
  mock.clearRequests();
  vi.stubEnv('ACCESS_SOURCE', 'claims');
  vi.stubEnv('REQUIRE_ROLE_TO_LOGIN', '');
  vi.stubEnv('ROLLEKATALOG_READ_API_KEY', '');
  vi.stubEnv('DIRECTORY_MATCH', 'userid-claim');
  vi.stubEnv('DIRECTORY_USERID_CLAIM', 'preferred_username');
  vi.stubEnv('DIRECTORY_USERID_TRANSFORM', 'strip-upn-domain');
  vi.stubEnv('DIRECTORY_USERID_DOMAIN', DOMAIN);
  vi.stubEnv('AUDIT_STDOUT', '');
  switchOff();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const withApp = (fn: (c: Client) => Promise<void>) => () =>
  withFreshSchema(async (c, schema) => {
    const rewrite = (q: unknown) =>
      typeof q === 'string' ? q.replaceAll('"public".', `"${schema}".`).replaceAll('public.', `"${schema}".`) : q;
    const wrap = <T extends { query: (...a: never[]) => unknown }>(target: T): T => {
      const query = target.query.bind(target) as (...a: unknown[]) => unknown;
      target.query = ((q: unknown, ...rest: unknown[]) => query(rewrite(q), ...rest)) as never;
      return target;
    };
    const real = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5, options: `-c search_path=${schema}` });
    real.on('connect', (client: PoolClient) => void wrap(client));
    holder.pool = real;
    holder.db = drizzle(real);
    try {
      await fn(c);
    } finally {
      await real.end();
    }
  });

/** One Microsoft login as better-auth leaves it: user and account with this login's id token, then the hook. */
async function login(c: Client, userId: string, upn: string, roles: string[] = ['bruger'], tid = TENANT) {
  const claims = { sub: `sub-${userId}`, oid: `oid-${userId}`, tid, preferred_username: upn, name: userId, email: `${userId}@${DOMAIN}` };
  const idToken = `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  if ((await c.query('SELECT 1 FROM users WHERE id = $1', [userId])).rowCount === 0) {
    await addUser(c, userId);
    await c.query(`INSERT INTO accounts (id, account_id, provider_id, user_id) VALUES ($1, $1, 'microsoft', $1)`, [userId]);
  }
  await c.query('UPDATE accounts SET id_token = $1 WHERE user_id = $2', [idToken, userId]);
  await c.query(`INSERT INTO sessions (id, expires_at, token, user_id) VALUES (gen_random_uuid(), now() + interval '8 hours', gen_random_uuid(), $1)`, [userId]);
  stashLoginClaims('microsoft', userId, { roles, tid });
  await runLoginHooks(userId, { path: '/callback/:id', params: { id: 'microsoft' } });
}
let clock = Date.parse('2026-12-22T08:00:00Z');
const sync = (force = false) => runSync({ trigger: 'cron', kind: 'org_only', force }, { now: () => new Date((clock += 60_000)) });

/** Which directory row a person is linked to: its source and Rollekatalog userId. */
const linkOf = async (c: Client, userId: string) => {
  const { rows } = await c.query('SELECT source, ext_user_id FROM directory_users WHERE app_user_id = $1', [userId]);
  return rows.map((r) => (r.ext_user_id ? `${r.source}:${r.ext_user_id}` : r.source));
};
const can = async (userId: string) => {
  const p = await resolvePrincipal(userId);
  return { roles: p.roles, disabled: p.disabled };
};
const sessions = async (c: Client, userId: string) => (await c.query('SELECT 1 FROM sessions WHERE user_id = $1', [userId])).rowCount;
const create = async (userId: string, over: object) =>
  createCentralTemplate(
    await resolvePrincipal(userId),
    createCentralTemplateSchema.parse({ name: 'Dialogmøde', prompt: 'Skriv kort.', changeNote: NOTE, ...over }),
  );
const received = async (userId: string) => (await listCentralForUser(userId)).map((t) => t.id);
type MockUser = Record<string, unknown> & { uuid: string; userId: string };
const editUsers = (fn: (users: MockUser[]) => MockUser[]) => mock.setData({ users: fn(mock.getData().users as unknown as MockUser[]) as never });

describe.skipIf(!hasPg)('the organisation-only sync in claims mode (real Postgres, Microsoft logins)', () => {
  it('first switch-on: people signed in keep session, roles, template and row; the next login adds their units; switching off keeps access',
    withApp(async (c) => {
      // Before: claims mode as it runs today. A bygger shares with a role, as they always could.
      await c.query(`INSERT INTO external_roles (kind, identifier, name, source, active) VALUES ('role', 'bruger', 'Bruger', 'config', true)`);
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      await login(c, 'mette', `mette.e@${DOMAIN}`, ['admin']);
      await login(c, 'peter', `peter.d@${DOMAIN}`, ['bruger']);
      const old = await create('anne', { principalTargets: [{ kind: 'role', identifier: 'bruger' }] });
      expect(await received('peter')).toEqual([old.id]);
      expect([await linkOf(c, 'anne'), await linkOf(c, 'mette')]).toEqual([['claims'], ['claims']]);

      // Restarted with the settings, then the first sync: nobody logs in again yet.
      switchOn();
      expect(await sync()).toMatchObject({ status: 'success', counts: { usersDisabled: 0, sessionsRevoked: 0 } });
      expect(mock.requests.map((r) => `${r.method} ${r.path} ${r.keyRole}`)).toEqual(['GET /api/organisation/v3 org']);
      expect([await can('anne'), await can('mette'), await can('peter')]).toEqual([
        { roles: ['bygger'], disabled: false },
        { roles: ['admin'], disabled: false },
        { roles: ['bruger'], disabled: false },
      ]);
      expect([await sessions(c, 'anne'), await linkOf(c, 'anne')]).toEqual([1, ['claims']]);
      // Until then a bygger has no units; nothing already shared is lost.
      await expect(create('anne', { targets: [{ orgUnitUuid: TEAM }] })).rejects.toMatchObject({ code: 'target_outside_own_units' });
      expect(await received('peter')).toEqual([old.id]);

      // The next login moves the link to the Rollekatalog row; the roles still come from the login.
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      await login(c, 'mette', `mette.e@${DOMAIN}`, ['admin']);
      await login(c, 'peter', `peter.d@${DOMAIN}`, ['bruger']);
      expect([await linkOf(c, 'anne'), await linkOf(c, 'mette')]).toEqual([['rollekatalog:anne.p'], ['rollekatalog:mette.e']]);
      expect([await can('anne'), await can('mette')]).toEqual([{ roles: ['bygger'], disabled: false }, { roles: ['admin'], disabled: false }]);
      expect([await sessions(c, 'anne'), await sessions(c, 'mette')]).toEqual([2, 2]); // the older sessions live on
      // The old claims rows are kept, unlinked; the old template is still hers and still shared.
      expect((await c.query(`SELECT 1 FROM directory_users WHERE source = 'claims' AND app_user_id IS NULL`)).rowCount).toBe(3);
      expect((await getManageableTemplate(await resolvePrincipal('anne'), old.id)).principalTargets).toMatchObject([{ identifier: 'bruger' }]);
      expect(await received('peter')).toContain(old.id);

      // Own unit: yes. The unit above it, another department and a role: no.
      const mine = await create('anne', { targets: [{ orgUnitUuid: TEAM }] });
      expect((await received('peter')).sort()).toEqual([old.id, mine.id].sort());
      await expect(create('anne', { targets: [{ orgUnitUuid: BORGERSERVICE }] })).rejects.toMatchObject({ code: 'target_outside_own_units' });
      await expect(create('anne', { principalTargets: [{ kind: 'role', identifier: 'bruger' }] })).rejects.toMatchObject({ code: 'principal_targets_admin_only' });

      // Switched off again: the link stays, logins and roles work, and a bygger shares as before.
      switchOff();
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      expect([await can('anne'), await linkOf(c, 'anne')]).toEqual([{ roles: ['bygger'], disabled: false }, ['rollekatalog:anne.p']]);
      await expect(create('anne', { principalTargets: [{ kind: 'role', identifier: 'bruger' }] })).resolves.toMatchObject({ currentVersion: 1 });
      expect(await sync()).toMatchObject({ status: 'error', errorCode: 'not_configured' });
    }));

  it('switched off, a login never looks at Rollekatalog rows, even when some exist',
    withApp(async (c) => {
      switchOn();
      await sync();
      switchOff();
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      expect([await linkOf(c, 'anne'), (await can('anne')).roles]).toEqual([['claims'], ['bygger']]);
    }));

  it('a Microsoft login links the right row, or none, and always keeps the roles of the login',
    withApp(async (c) => {
      // Two userIds that differ only in case: ambiguous.
      editUsers((u) => u.map((x) => (x.userId === 'ole.k' ? { ...x, userId: 'IDA.L' } : x)));
      switchOn();
      await sync();
      const cases: Array<[why: string, id: string, upn: string, link: string, tid?: string]> = [
        ['same case', 'u1', `anne.p@${DOMAIN}`, 'rollekatalog:anne.p'],
        ['upper case name and domain', 'u2', `PETER.D@${DOMAIN.toUpperCase()}`, 'rollekatalog:peter.d'],
        ['a guest (#EXT#) carrying an employee name', 'u3', `lars.f_${DOMAIN}#EXT#@${DOMAIN}`, 'claims'],
        ['a guest with their home address', 'u4', 'lars.f@anden.dk', 'claims'],
        ['a subdomain', 'u5', `lars.f@sub.${DOMAIN}`, 'claims'],
        ['no such userId', 'u6', `ukendt@${DOMAIN}`, 'claims'],
        ['two candidates', 'u7', `ida.l@${DOMAIN}`, 'claims'],
        ['a row already linked to somebody else', 'u8', `anne.p@${DOMAIN}`, 'claims'],
      ];
      for (const [why, id, upn, link] of cases) {
        await login(c, id, upn, ['bygger']);
        expect([why, await linkOf(c, id), (await can(id)).roles]).toEqual([why, [link], ['bygger']]);
      }
      // A login that now matches another listed person: the own entry is still listed, so the link does not move.
      await login(c, 'u1', `jens.t@${DOMAIN}`, ['bruger']);
      expect([await linkOf(c, 'u1'), (await can('u1')).roles]).toEqual([['rollekatalog:anne.p'], ['bruger']]);
      // Another tenant: neither a link nor a role.
      await login(c, 'u9', `jens.t@${DOMAIN}`, ['admin'], '00000000-0000-4000-8000-000000000000');
      expect([await linkOf(c, 'u9'), (await can('u9')).roles]).toEqual([['claims'], []]);
    }));

  it('a person re-created in Rollekatalog, and a new colleague who gets a used userId, are not ambiguous with the old entry',
    withApp(async (c) => {
      switchOn();
      await sync();
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      await login(c, 'lars', `lars.f@${DOMAIN}`, ['bruger']);

      // anne.p: new uuid, same userId. lars.f has left (still listed, disabled) and a new person got the userId.
      editUsers((users) => {
        const anne = users.find((u) => u.userId === 'anne.p')!;
        const lars = users.find((u) => u.userId === 'lars.f')!;
        return [
          ...users.filter((u) => u !== anne && u !== lars),
          { ...anne, uuid: '7e5e0000-0000-4000-8000-0000000000a1' },
          { ...lars, disabled: true },
          { ...lars, uuid: '7e5e0000-0000-4000-8000-0000000000b1', extUuid: '9d3c0000-0000-4000-8000-0000000000b1', name: 'Ny Kollega' },
        ];
      });
      expect((await sync()).status).toBe('success');
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      await login(c, 'ny', `lars.f@${DOMAIN}`, ['bruger']);
      const uuidOf = async (id: string) => (await c.query('SELECT uuid FROM directory_users WHERE app_user_id = $1', [id])).rows[0].uuid;
      expect([await uuidOf('anne'), await uuidOf('ny')]).toEqual(['7e5e0000-0000-4000-8000-0000000000a1', '7e5e0000-0000-4000-8000-0000000000b1']);
      await expect(create('anne', { targets: [{ orgUnitUuid: OKONOMI }] })).resolves.toMatchObject({ currentVersion: 1 });
      // The person who left keeps their own row (Entra decides access) and sits in no unit.
      expect(await linkOf(c, 'lars')).toEqual(['rollekatalog:lars.f']);
      expect(await received('lars')).toEqual([]);
      expect((await received('ny')).length).toBe(1);
    }));

  it('a person blocked in the app (disabled) stays blocked: no login moves the link away from the block, no sync lifts it',
    withApp(async (c) => {
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      await c.query(`UPDATE directory_users SET disabled = true WHERE app_user_id = 'anne'`);
      switchOn();
      await sync();
      await login(c, 'peter', `peter.d@${DOMAIN}`, ['bruger']);
      await c.query(`UPDATE directory_users SET disabled = true WHERE app_user_id = 'peter'`);
      await sync();
      await login(c, 'anne', `anne.p@${DOMAIN}`, ['bygger']);
      await login(c, 'peter', `peter.d@${DOMAIN}`, ['bruger']);
      expect([await can('anne'), await can('peter')]).toEqual([{ roles: [], disabled: true }, { roles: [], disabled: true }]);
      expect(await linkOf(c, 'anne')).toEqual(['claims']);
    }));

  it('an answer that lacks most people is refused (their units would vanish) until it is forced',
    withApp(async (c) => {
      switchOn();
      await sync();
      const members = async () => (await c.query('SELECT 1 FROM org_unit_members')).rowCount;
      const before = await members();
      editUsers((u) => u.slice(0, 2));
      expect(await sync()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
      expect(await members()).toBe(before);
      // The same people, but every position names a unit that is not in the answer.
      mock.resetData();
      editUsers((u) => u.map((x) => ({ ...x, positions: [{ orgUnitUuid: O(99) }] })));
      expect(await sync()).toMatchObject({ status: 'aborted', errorCode: 'removal_threshold' });
      expect(await members()).toBe(before);
      mock.resetData();
      editUsers((u) => u.slice(0, 2));
      expect((await sync(true)).status).toBe('success');
      expect(await members()).toBeLessThan(before!);
      expect((await c.query('SELECT 1 FROM directory_users WHERE disabled')).rowCount).toBe(0);
    }));
});
