// Acceptance run for claims mode WITH the organisation-only Rollekatalog sync (docs/central-access/
// rollekatalog.md section 14) against a RUNNING stack. It plays the first switch-on of an installation
// that already runs claims mode, so it has two parts on one database:
//
//   SIM_ACCESS_SOURCE=claims scripts/dev-sim/start-app.sh                   # as before the change
//   npx tsx scripts/dev-sim/acceptance-claims-org.ts --before               # people log in and share a template
//   ... stop the app and the stand-ins, start both again with SIM_CLAIMS_ORG=1 ...
//   SIM_CLAIMS_ORG=1 npx tsx scripts/dev-sim/acceptance-claims-org.ts
import pg from 'pg';
import { z } from 'zod';
import type { MeResponse } from '../../src/lib/authz/me';
import type { CentralScopeOrgUnit, CentralTemplateListItem } from '../../src/lib/skabeloner/central-types';
import { AppSession, type Reply, type SkabelonerBody, type TemplateBody } from './client';
import { controlUrl, SIM } from './config';

const DB_URL = process.env.DATABASE_URL ?? 'postgres://localhost:5432/referat_sim';
const NOTE = 'Skabelon til afdelingens møder.';
const OLD_NAME = 'Delt med rollen bruger før enhederne';
const unit = (n: number) => `5a1b0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BORGERSERVICE, TEAM, OKONOMI, SUPPORT] = [unit(2), unit(3), unit(4), unit(5)];

let failed = 0;
let passed = 0;
const heading = (name: string) => console.log(`\n── ${name}`);
const brief = (r: Reply) => `status ${r.status} ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`;
function check(name: string, ok: boolean | undefined, detail = '') {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${ok ? '' : detail ? `\n          ${detail}` : ''}`);
}
const control = (path: string, body: unknown = {}) =>
  fetch(controlUrl + path, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json().catch(() => null));
const syncReply = z.object({ status: z.string().optional(), code: z.string().optional(), counts: z.record(z.string(), z.number()).optional() });
const cronSync = async () => {
  const r = await fetch(`${SIM.appUrl}/api/internal/rollekatalog/sync`, { method: 'POST', headers: { 'X-Cron-Secret': SIM.cronSecret } });
  return { http: r.status, body: syncReply.parse(await r.json()) };
};

// Rollekatalog people whose ROLES come with the login, as at a municipality.
const PEOPLE = { 'mette.e': 'referat-admin', 'anne.p': 'referat-superuser', 'peter.d': 'referat-bruger', 'lars.f': 'referat-bruger' } as const;
type Person = keyof typeof PEOPLE;
async function login(who: Person): Promise<AppSession> {
  await control('/idp/claims', { username: who, claims: { roles: [PEOPLE[who]] } });
  const s = new AppSession(who);
  await s.login(who);
  return s;
}
const rolesOf = async (s: AppSession) => (await s.get<MeResponse>('/api/me')).json?.roles?.join() ?? '';
const template = (name: string, audience: object) => ({ name, description: '', prompt: 'Skriv kort.', targets: [], ...audience, changeNote: NOTE });
const received = async (s: AppSession) => (await s.get<SkabelonerBody>('/api/skabeloner')).json?.centralSkabeloner?.map((t) => t.name) ?? [];

async function main() {
  const db = new pg.Client({ connectionString: DB_URL });
  await db.connect();
  const linkOf = async (who: Person) =>
    (await db.query(`select d.source, d.ext_user_id from public.directory_users d join public.users u on u.id = d.app_user_id where u.email = $1 || '@example.dk'`, [who])).rows[0];

  if (process.argv.includes('--before')) {
    heading('Before: claims mode without the organisation');
    const mette = await login('mette.e');
    const anne = await login('anne.p');
    const peter = await login('peter.d');
    check('roles come from the login', (await rolesOf(mette)) === 'admin' && (await rolesOf(anne)) === 'bygger' && (await rolesOf(peter)) === 'bruger');
    const cron = await cronSync();
    check('the organisation sync is off (409 not_rollekatalog_mode)', cron.http === 409 && cron.body.code === 'not_rollekatalog_mode', JSON.stringify(cron));
    const shared = await anne.post<TemplateBody>('/api/admin/central-templates', template(OLD_NAME, { principalTargets: [{ kind: 'role', identifier: 'referat-bruger' }] }));
    check('a bygger shares with a role', shared.status === 201, brief(shared));
    check('...and the role holder receives it', (await received(peter)).includes(OLD_NAME));
  } else {
    heading('1. The first sync, as the scheduler does it');
    const sync = await cronSync();
    check('it succeeds, disables nobody and ends no session', sync.http === 200 && sync.body.status === 'success' && sync.body.counts?.usersDisabled === 0 && sync.body.counts?.sessionsRevoked === 0, JSON.stringify(sync));
    const kept = (await db.query(`select count(*)::int as n from public.sessions`)).rows[0].n;
    check('the sessions from before are still there', kept >= 3, String(kept));

    heading('2. Log in as admin, bygger and bruger');
    const mette = await login('mette.e');
    const anne = await login('anne.p');
    const peter = await login('peter.d');
    const lars = await login('lars.f');
    for (const [who, s, role] of [['mette.e', mette, 'admin'], ['anne.p', anne, 'bygger'], ['peter.d', peter, 'bruger'], ['lars.f', lars, 'bruger']] as const) {
      const link = await linkOf(who);
      check(`${who}: ${role} from the login, linked to their Rollekatalog entry`, (await rolesOf(s)) === role && link?.source === 'rollekatalog' && link?.ext_user_id === who, JSON.stringify(link));
    }
    const list = await anne.get<{ templates: CentralTemplateListItem[] }>('/api/admin/central-templates');
    check('the template shared before is still anne.p’s and still reaches the role', list.json?.templates?.some((t) => t.name === OLD_NAME) && (await received(peter)).includes(OLD_NAME), brief(list));

    heading('3. A bygger shares with their own units only');
    const scope = await anne.get<{ orgUnits: CentralScopeOrgUnit[] }>('/api/admin/central-templates/scope');
    check('the picker offers anne.p her units and the one below', JSON.stringify(scope.json?.orgUnits?.map((u) => u.uuid).sort()) === JSON.stringify([TEAM, OKONOMI, SUPPORT]), brief(scope));
    const name = `Til teamet ${Date.now()}`;
    const own = await anne.post<TemplateBody>('/api/admin/central-templates', template(name, { targets: [{ orgUnitUuid: TEAM, includeDescendants: true }] }));
    check('sharing with her own unit works', own.status === 201, brief(own));
    check('peter.d (in the unit) receives it, lars.f (another department) does not', (await received(peter)).includes(name) && !(await received(lars)).includes(name));
    const above = await anne.post<{ code?: string }>('/api/admin/central-templates', template('x', { targets: [{ orgUnitUuid: BORGERSERVICE, includeDescendants: true }] }));
    check('the unit above hers is refused', above.status === 403 && above.json?.code === 'target_outside_own_units', brief(above));
    const role = await anne.post<{ code?: string }>('/api/admin/central-templates', template('x', { principalTargets: [{ kind: 'role', identifier: 'referat-bruger' }] }));
    check('a role is refused (administrators only)', role.status === 403 && role.json?.code === 'principal_targets_admin_only', brief(role));
    const byAdmin = await mette.post<TemplateBody>('/api/admin/central-templates', template(`Fra admin ${Date.now()}`, { targets: [{ orgUnitUuid: BORGERSERVICE, includeDescendants: true }], principalTargets: [{ kind: 'role', identifier: 'referat-bruger' }] }));
    check('an administrator may do both', byAdmin.status === 201, brief(byAdmin));

    heading('4. The admin screens');
    const button = await mette.post<{ status?: string }>('/api/admin/access/sync');
    check('"Synkroniser nu" works for the administrator, not for the bygger', button.json?.status === 'success' && (await anne.post('/api/admin/access/sync')).status === 403, brief(button));
    for (const [page, s] of [['/admin/brugere', mette], ['/admin/skabeloner', anne]] as const) {
      const r = await s.get(page);
      check(`${page} renders`, r.status === 200, `status ${r.status}`);
    }

    heading('5. Rollekatalog changes or fails: nobody loses access');
    await control('/user/peter.d/disabled', { disabled: true });
    check('a person disabled in Rollekatalog', (await cronSync()).body.status === 'success');
    check('...keeps session and role, and loses the unit template', (await rolesOf(peter)) === 'bruger' && !(await received(peter)).includes(name));
    await control('/fault', { kind: 'down' });
    const down = await cronSync();
    check('Rollekatalog down: the sync fails and everybody still works', down.http >= 500 && (await rolesOf(anne)) === 'bygger' && (await rolesOf(await login('mette.e'))) === 'admin', JSON.stringify(down));
    await control('/reset');
    check('back again: the person has the template again', (await cronSync()).body.status === 'success' && (await received(peter)).includes(name));
    const calls = (await db.query(`select count(*)::int as n from public.role_assignments where source = 'rollekatalog'`)).rows[0].n;
    check('no role ever came from Rollekatalog', calls === 0, String(calls));
  }

  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('acceptance-claims-org crashed:', err instanceof Error ? err.stack : err);
  process.exit(1);
});
