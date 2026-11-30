import { describe, it, expect, vi } from 'vitest';
vi.mock('@/lib/db', () => ({ pool: { query: vi.fn() }, db: {} }));
import { pool } from '@/lib/db';
import { changeNotesFor } from './change-notes';
import type { AuditEventRow } from './query';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';

const row = (over: Partial<AuditEventRow>): AuditEventRow => ({
  id: '1',
  occurredAt: new Date(),
  source: 'server',
  eventType: 'central_template.update',
  outcome: 'success',
  actorUserId: 'u',
  actorName: 'A',
  actorOrgUnitUuid: null,
  entityType: 'central_template',
  entityId: T1,
  secondaryEntityType: null,
  secondaryEntityId: null,
  ipAddress: null,
  userAgent: null,
  requestId: null,
  details: { version: 2 },
  clientOccurredAt: null,
  ...over,
});
const personalRow = (over: Partial<AuditEventRow>) =>
  row({ eventType: 'template.update', entityType: 'template', actorUserId: 'user-a', entityId: P1, details: { changedFields: ['prompt'], hasChangeNote: true, version: 3 }, ...over });

describe('changeNotesFor (looked up at read time, keyed by audit row id)', () => {
  it('looks central notes up by (template, version) in one query, and personal notes per actor in their own history', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { template_id: T1, version: 2, change_note: 'Præciserer tonen.', template_name: 'Referat' },
        { template_id: T2, version: 1, change_note: 'Første version.', template_name: null },
      ],
    });
    const personal = vi.fn().mockImplementation(async (userId: string) =>
      userId === 'user-a' ? [{ skabelon_id: P1, version: 3, change_note: 'Min note.' }] : [{ skabelon_id: T2, version: 1, change_note: 'Første udgave.' }],
    );
    const notes = await changeNotesFor(
      [
        row({ id: '10' }),
        row({ id: '11', entityId: T2, eventType: 'central_template.create', details: { version: 1 } }),
        personalRow({ id: '20' }),
        personalRow({ id: '21', actorUserId: 'user-b', entityId: T2, details: { changedFields: ['name'], hasChangeNote: true, version: 1 } }),
      ],
      { query, personal },
    );
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.any(String), [[T1, T2], [2, 1]]);
    expect(personal).toHaveBeenCalledWith('user-a', [P1], [3]);
    expect(personal).toHaveBeenCalledWith('user-b', [T2], [1]);
    expect(Object.fromEntries(notes)).toEqual({
      10: { changeNote: 'Præciserer tonen.', templateName: 'Referat' },
      11: { changeNote: 'Første version.', templateName: null },
      20: { changeNote: 'Min note.', templateName: null },
      21: { changeNote: 'Første udgave.', templateName: null },
    });
  });

  it('looks nothing up for rows without a note to show', async () => {
    const query = vi.fn();
    const personal = vi.fn();
    const notes = await changeNotesFor(
      [
        row({ id: '1', eventType: 'central_template.read' }), // a removed legacy type
        row({ id: '2', eventType: 'export.download' }),
        row({ id: '3', entityId: 'not-a-uuid' }),
        row({ id: '4', entityId: null }),
        row({ id: '5', details: { version: 0 } }),
        row({ id: '6', details: { version: '2' } }),
        personalRow({ id: '7', details: { changedFields: ['prompt'], hasChangeNote: false, version: 3 } }),
        personalRow({ id: '8', details: { changedFields: ['prompt'], hasChangeNote: true } }), // older event, no version
        personalRow({ id: '9', actorUserId: null }),
        personalRow({ id: '10', eventType: 'template.delete', details: {} }),
      ],
      { query, personal },
    );
    expect(query).not.toHaveBeenCalled();
    expect(personal).not.toHaveBeenCalled();
    expect(notes.size).toBe(0);
  });

  it('omits a version that is gone and a row that is not a string note', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const personal = vi.fn().mockResolvedValue([{ skabelon_id: P1, version: 9, change_note: 'Anden.' }, { skabelon_id: P1, version: 3, change_note: null }]);
    expect((await changeNotesFor([row({ id: '9' }), personalRow({ id: '30' })], { query, personal })).size).toBe(0);
  });

  it('by default: no notes for a person without a schema or history table, any other failure is rethrown (the export is refused)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const poolQuery = vi.mocked(pool.query) as unknown as ReturnType<typeof vi.fn>;
    for (const code of ['3F000', '42P01']) {
      poolQuery.mockRejectedValueOnce(Object.assign(new Error('missing'), { code }));
      expect((await changeNotesFor([personalRow({ id: '40' })])).size).toBe(0);
    }
    poolQuery.mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await expect(changeNotesFor([personalRow({ id: '40' })])).rejects.toThrow('reset');
  });
});
