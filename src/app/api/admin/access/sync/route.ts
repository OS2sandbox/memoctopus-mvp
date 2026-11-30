import { NextResponse } from 'next/server';
import { hasCapability, requireCapability, withAuthz } from '@/lib/authz/guard';
import { accessSource } from '@/lib/authz/config';
import { forceBodySchema, parseWith, readOptionalJsonBody } from '@/lib/authz/access-http';
import { itSystemId, rollekatalogConfigIssue } from '@/lib/rollekatalog/config';
import { recordIntegrationRun } from '@/lib/rollekatalog/run-audit';
import { runSync } from '@/lib/rollekatalog/sync';
import { getLatestSyncRun } from '@/lib/rollekatalog/sync-run';
import { syncResultResponse } from '@/lib/rollekatalog/sync-http';

const NOT_ROLLEKATALOG_MODE = 'Synkronisering er kun tilgængelig, når roller og organisation styres af Rollekatalog.';

// Latest run summary (counts and codes only): sync.run for the panel, access.manage for "last synchronised".
export const GET = withAuthz('admin/access/sync GET', null, async (_req, { principal }) => {
  if (!hasCapability(principal, 'access.manage')) {
    const denied = requireCapability(principal, 'sync.run');
    if (denied) return denied;
  }
  const run = await getLatestSyncRun();
  const source = accessSource();
  return NextResponse.json(
    // itSystem: the Rollekatalog IT system the roles live under (not a secret; null outside that mode).
    { run, source, configIssue: rollekatalogConfigIssue(), itSystem: source === 'rollekatalog' ? itSystemId() : null },
    { headers: { 'Cache-Control': 'no-store' } },
  );
});

// "Synkroniser nu". The mode is checked after the capability, so a caller without access learns nothing.
export const POST = withAuthz('admin/access/sync POST', 'sync.run', async (req, { principal }) => {
  if (accessSource() !== 'rollekatalog') {
    return NextResponse.json({ error: NOT_ROLLEKATALOG_MODE, code: 'not_rollekatalog_mode' }, { status: 409 });
  }
  const raw = await readOptionalJsonBody(req);
  if (!raw.ok) return raw.response;
  const parsed = parseWith(forceBodySchema, raw.value);
  if (!parsed.ok) return parsed.response;

  const result = await runSync({ trigger: 'manual', force: parsed.data.force === true, actorUserId: principal.userId });
  await recordIntegrationRun({ kind: 'org_sync', trigger: 'manual', result, actorUserId: principal.userId, req });
  return syncResultResponse(result, true);
});
