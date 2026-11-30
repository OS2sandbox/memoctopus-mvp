import { describe, expect, it } from 'vitest';
import { CSV_HEADER, auditExportFilename, auditRowToCsvFields, auditRowsToCsv, csvCell } from './csv';
import type { AuditEventRow } from './query';

const row = (over: Partial<AuditEventRow> = {}): AuditEventRow => ({
  id: '7',
  occurredAt: new Date('2026-10-05T09:30:00.000Z'),
  source: 'server',
  eventType: 'export.download',
  outcome: 'success',
  actorUserId: 'u1',
  actorName: 'Anne Admin',
  actorOrgUnitUuid: null,
  entityType: 'meeting',
  entityId: '11111111-1111-4111-8111-111111111111',
  secondaryEntityType: null,
  secondaryEntityId: null,
  ipAddress: '10.0.0.1',
  userAgent: 'Mozilla/5.0',
  requestId: 'req-1',
  details: { format: 'pdf' },
  clientOccurredAt: null,
  ...over,
});

describe('csvCell', () => {
  it.each(['=1+1', '+SUM(A1)', '-2+3', '@SUM(A1)', '\tcmd', '\rcmd', '\ncmd'])('neutralises a formula starting with %j', (input) => {
    expect(csvCell(input).replace(/^"/, '').startsWith("'")).toBe(true);
  });

  it.each([
    ['a=b', 'a=b'],
    ['a,b', '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ['line1\r\nline2', '"line1\r\nline2"'],
    ['=HYPERLINK("http://x","y")', `"'=HYPERLINK(""http://x"",""y"")"`],
    [null, ''],
    [12, '12'],
    [new Date('2026-10-05T09:30:00.000Z'), '2026-10-05T09:30:00.000Z'],
  ])('%j -> %j', (input, out) => {
    expect(csvCell(input)).toBe(out);
  });
});

describe('auditRowsToCsv', () => {
  it('starts with a BOM and the Danish header, one CRLF line per row, header only when empty', () => {
    const csv = auditRowsToCsv([row(), row({ id: '8' })]);
    expect(csv.startsWith('﻿')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe(CSV_HEADER.map(csvCell).join(','));
    expect(lines).toEqual([lines[0], expect.any(String), expect.any(String), '']);
    expect(auditRowsToCsv([])).toBe(`﻿${CSV_HEADER.map(csvCell).join(',')}\r\n`);
  });

  it('labels the event and the source in Danish, shows an unknown type instead of hiding it, and details as JSON', () => {
    const fields = auditRowToCsvFields(row({ details: { format: 'pdf', n: 2 } }));
    expect(fields).toHaveLength(CSV_HEADER.length);
    expect(fields.slice(2, 6)).toEqual(['Eksport hentet', 'export.download', 'Gennemført', 'Serveren']);
    expect(auditRowToCsvFields(row({ source: 'client' }))[5]).toBe('Selvrapporteret af klienten');
    expect(auditRowToCsvFields(row({ eventType: 'future.thing' }))[2]).toBe('Ukendt hændelsestype (future.thing)');
    expect(auditRowsToCsv([row({ details: { format: 'pdf', n: 2 } })])).toContain('"{""format"":""pdf"",""n"":2}"');
  });

  it('has the self-reported client time in column 2, empty unless the event carries one', () => {
    const at = CSV_HEADER.indexOf('Tidspunkt (klient, selvrapporteret)');
    expect(at).toBe(1);
    expect(auditRowToCsvFields(row())[at]).toBeNull();
    const t = new Date('2026-10-05T07:00:00.000Z');
    expect(auditRowToCsvFields(row({ source: 'client', clientOccurredAt: t }))[at]).toBe(t);
  });

  it('neutralises a hostile actor name', () => {
    const csv = auditRowsToCsv([row({ actorName: "=cmd|' /C calc'!A0" })]);
    expect(csv).toContain(`,'=cmd|`);
    expect(csv).not.toMatch(/,=cmd/);
  });

  it('puts the change note looked up at read time in the last column, neutralised and quoted', () => {
    expect(CSV_HEADER.at(-1)).toBe('Ændringsbeskrivelse');
    const notes = new Map([['9', { changeNote: 'Gjorde tonen mere formel, tak.' }]]);
    expect(auditRowToCsvFields(row({ id: '9' }), notes).at(-1)).toBe('Gjorde tonen mere formel, tak.');
    expect(auditRowToCsvFields(row({ id: '10' }), notes).at(-1)).toBe('');
    expect(auditRowsToCsv([row({ id: '9' })], new Map([['9', { changeNote: '=HYPERLINK("http://x")' }]]))).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(auditRowsToCsv([row({ id: '9' })], new Map([['9', { changeNote: 'Linje 1\nLinje 2' }]]))).toContain('"Linje 1\nLinje 2"');
  });

  it('names a truncated export -afkortet', () => {
    expect(auditExportFilename('2026-10-06', false)).toBe('log-2026-10-06.csv');
    expect(auditExportFilename('2026-10-06', true)).toBe('log-2026-10-06-afkortet.csv');
  });
});
