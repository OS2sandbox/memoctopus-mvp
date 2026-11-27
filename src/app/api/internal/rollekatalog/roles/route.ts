import { NextRequest, NextResponse } from 'next/server';
import { withHandler } from '@/lib/api-handler';
import { cronGuard } from '@/lib/audit/internal-auth';
import { runCatalogueRefresh } from '@/lib/rollekatalog/catalogue-sync';
import { catalogueResultResponse } from '@/lib/rollekatalog/catalogue-http';
import { catalogueConfigIssue } from '@/lib/rollekatalog/config';
import { recordIntegrationRun } from '@/lib/rollekatalog/run-audit';

// The role/group catalogue refresh for the operator's scheduler (INTERNAL_CRON_SECRET), in every
// ACCESS_SOURCE (in claims mode Rollekatalog is only the list). Never forced; without a URL or READ
// key 409 and nothing runs. A run that ran is one integration.sync_run audit event.
export const POST = withHandler('internal/rollekatalog/roles POST', async (req: NextRequest) => {
  const denied = cronGuard(req);
  if (denied) return denied;

  const issue = catalogueConfigIssue();
  if (issue) return NextResponse.json({ error: 'not_configured', code: issue }, { status: 409 });

  const result = await runCatalogueRefresh({ trigger: 'cron' });
  await recordIntegrationRun({ kind: 'role_catalogue', trigger: 'cron', result });
  return catalogueResultResponse(result, false);
});
