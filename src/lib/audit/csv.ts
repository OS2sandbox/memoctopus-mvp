// CSV for the audit export: RFC 4180, CRLF, a UTF-8 BOM for Excel, and every cell guarded against
// formula injection (a display name is not under our control). Client-safe.
import type { AuditEventRow } from './query';
import { eventTypeLabel, outcomeLabels, sourceLabels } from './labels.da';

/** Hard cap on one export (shared by the route and the UI warning); a larger result is cut off and flagged. */
export const AUDIT_EXPORT_MAX_ROWS = 50_000;

/** Response header the export route sets to 'true' when the file was cut off at the cap. */
export const AUDIT_TRUNCATED_HEADER = 'X-Audit-Truncated';

/** A truncated file is named `-afkortet` so it stays recognisable off-platform (the CSV has no marker row). */
export function auditExportFilename(day: string, truncated: boolean): string {
  return `log-${day}${truncated ? '-afkortet' : ''}.csv`;
}

const BOM = '\uFEFF';
const FORMULA_START = /^[=+\-@\t\r\n]/;
const NEEDS_QUOTES = /[",\r\n]/;

/** One safe, correctly quoted CSV cell. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const CSV_HEADER = [
  'Tidspunkt (UTC)',
  'Tidspunkt (klient, selvrapporteret)',
  'Hændelse',
  'Hændelseskode',
  'Resultat',
  'Kilde',
  'Bruger-id',
  'Brugernavn',
  'Enhed (bruger)',
  'Objekttype',
  'Objekt-id',
  'Sekundær objekttype',
  'Sekundær objekt-id',
  'IP-adresse',
  'Browser',
  'Anmodnings-id',
  'Detaljer',
  'Ændringsbeskrivelse',
] as const;

/** Change notes by audit row id (looked up at read time, never stored in the log). */
type CsvChangeNotes = ReadonlyMap<string, { changeNote: string }>;

export function auditRowToCsvFields(row: AuditEventRow, notes?: CsvChangeNotes): unknown[] {
  return [
    row.occurredAt,
    row.clientOccurredAt,
    eventTypeLabel(row.eventType),
    row.eventType,
    outcomeLabels[row.outcome] ?? row.outcome,
    sourceLabels[row.source] ?? row.source,
    row.actorUserId,
    row.actorName,
    row.actorOrgUnitUuid,
    row.entityType,
    row.entityId,
    row.secondaryEntityType,
    row.secondaryEntityId,
    row.ipAddress,
    row.userAgent,
    row.requestId,
    JSON.stringify(row.details),
    notes?.get(row.id)?.changeNote ?? '',
  ];
}

/** The whole file: BOM, header, one line per row. */
export function auditRowsToCsv(rows: readonly AuditEventRow[], notes?: CsvChangeNotes): string {
  const lines = [CSV_HEADER.map(csvCell).join(','), ...rows.map((r) => auditRowToCsvFields(r, notes).map(csvCell).join(','))];
  return `${BOM}${lines.join('\r\n')}\r\n`;
}
