import { NextRequest, NextResponse } from 'next/server';
import { withHandler } from '@/lib/api-handler';
import { cronGuard } from '@/lib/audit/internal-auth';
import { accessSource } from '@/lib/authz/config';
import { syncConfigIssue, syncKindFor } from '@/lib/rollekatalog/config';
import { runSync } from '@/lib/rollekatalog/sync';
import { recordIntegrationRun } from '@/lib/rollekatalog/run-audit';
import { syncResultResponse } from '@/lib/rollekatalog/sync-http';

// The sync for the operator's scheduler (INTERNAL_CRON_SECRET; a cron, not an in-process timer, which
// would run once per replica). Never forced. Rollekatalog mode runs the full sync, claims mode the
// organisation only (units and memberships for the template audience). Local mode or missing URL/keys:
// 409 and no sync_runs row. A run that ran is one integration.sync_run audit event.
export const POST = withHandler('internal/rollekatalog/sync POST', async (req: NextRequest) => {
  const denied = cronGuard(req);
  if (denied) return denied;

  const kind = syncKindFor(accessSource());
  if (!kind) {
    return NextResponse.json({ error: 'not_rollekatalog_mode', code: 'not_rollekatalog_mode' }, { status: 409 });
  }
  const issue = syncConfigIssue(kind);
  if (issue) return NextResponse.json({ error: 'not_configured', code: issue }, { status: 409 });

  const result = await runSync({ trigger: 'cron', orgOnly: kind === 'org_only' });
  await recordIntegrationRun({ kind: 'org_sync', trigger: 'cron', result });
  return syncResultResponse(result, false);
});
