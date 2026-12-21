import { NextResponse } from 'next/server';
import { z } from 'zod';
import { changeNotesFor } from '@/lib/audit/change-notes';
import { AUDIT_EXPORT_MAX_ROWS, AUDIT_TRUNCATED_HEADER, auditExportFilename, auditRowsToCsv } from '@/lib/audit/csv';
import { filterShape, searchParamsToObject, toFilters } from '@/lib/audit/filters';
import { collectAuditEvents } from '@/lib/audit/query';
import { recordServerEvent } from '@/lib/audit/record';
import { safeLogError } from '@/lib/audit/safe-log';
import { parseWith } from '@/lib/authz/access-http';
import { withAuthz } from '@/lib/authz/guard';

const querySchema = z.object(filterShape).strict();

export const GET = withAuthz('admin/audit/export GET', 'audit.export', async (req, { session }) => {
  const parsed = parseWith(querySchema, searchParamsToObject(req.nextUrl.searchParams));
  if (!parsed.ok) return parsed.response;

  const { rows, truncated } = await collectAuditEvents({
    filters: toFilters(parsed.data),
    maxRows: AUDIT_EXPORT_MAX_ROWS,
  });

  // An export without its change notes would have silent gaps: refused.
  let notes;
  try {
    notes = await changeNotesFor(rows);
  } catch (err) {
    safeLogError('admin/audit/export change notes', err);
    return NextResponse.json({ error: 'Eksporten kunne ikke hente ændringsbeskrivelserne og er derfor afvist' }, { status: 500 });
  }

  // Recorded BEFORE the file leaves; an export that cannot be recorded is refused.
  const recorded = await recordServerEvent(req, {
    type: 'audit.export',
    actorUserId: session.user.id,
    details: { rowCount: rows.length, format: 'csv', ...(truncated ? { truncated: true } : {}) },
  });
  if (recorded.status === 'dropped') {
    return NextResponse.json({ error: 'Eksporten kunne ikke logges og er derfor afvist' }, { status: 500 });
  }

  const day = new Date().toISOString().slice(0, 10);
  return new Response(auditRowsToCsv(rows, notes), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${auditExportFilename(day, truncated)}"`,
      'Cache-Control': 'no-store',
      [AUDIT_TRUNCATED_HEADER]: truncated ? 'true' : 'false',
    },
  });
});
