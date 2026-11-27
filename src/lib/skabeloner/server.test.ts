import { beforeEach, describe, expect, it, vi } from 'vitest';

// withUserSchemaTx runs the callback with a scripted query function: `tx.script` answers by SQL text.
const q = vi.hoisted(() => {
  const tx = { log: [] as Array<{ sql: string; params: unknown[] }>, script: (_sql: string): unknown[] | Error => [] };
  return {
    queryUserSchema: vi.fn(),
    queryUserSchemaOne: vi.fn(),
    withUserSchemaTx: vi.fn(async (_u: string, fn: (query: (sql: string, params?: unknown[]) => Promise<unknown[]>) => Promise<unknown>) =>
      fn(async (sql: string, params: unknown[] = []) => {
        const flat = sql.replace(/\s+/g, ' ').trim();
        tx.log.push({ sql: flat, params });
        const r = tx.script(flat);
        if (r instanceof Error) throw r;
        return r;
      }),
    ),
    tx,
  };
});
vi.mock('@/lib/db/user-schema', () => q);
const mockSafeLog = vi.hoisted(() => vi.fn());
vi.mock('@/lib/audit/safe-log', () => ({ safeLogError: mockSafeLog }));

import { createSkabelon, listSkabelonVersions, updateSkabelonWithHistory } from './server';

const row = { id: 'sk-1', name: 'Mit navn', description: '', prompt: 'Gammel', include_deltagere: false, include_beslutningspunkter: true, include_dagsorden: false, include_dato: false, is_default: false, created_at: '2026-06-01T08:00:00.000Z', updated_at: '2026-06-01T08:00:00.000Z' };
const versionInserts = () => q.tx.log.filter((l) => l.sql.startsWith('INSERT INTO skabelon_versions') && !l.sql.includes('NOT EXISTS'));
const sqls = () => q.tx.log.map((l) => l.sql);
/** Scripted answers for an update: the locked row, the updated row and the version number written. */
const script = (over: (sql: string) => unknown[] | Error | undefined = () => undefined) => (sql: string): unknown[] | Error =>
  over(sql) ?? (sql.startsWith('SELECT * FROM skabeloner') ? [row] : sql.startsWith('UPDATE skabeloner') ? [{ ...row, prompt: 'Ny' }] : sql.includes('RETURNING version') ? [{ version: 2 }] : sql.startsWith('INSERT INTO skabeloner') ? [row] : []);

beforeEach(() => {
  q.queryUserSchema.mockReset().mockResolvedValue([]);
  q.queryUserSchemaOne.mockReset();
  q.tx.log.length = 0;
  q.tx.script = script();
  mockSafeLog.mockReset();
});

describe('personal template changelog (own schema)', () => {
  it('create writes the row and version 1 (no note, no fields) in ONE transaction', async () => {
    expect((await createSkabelon('u', { name: 'Mit navn', prompt: 'Gammel' })).id).toBe('sk-1');
    expect(q.queryUserSchema).not.toHaveBeenCalled();
    expect(versionInserts().map((l) => l.params)).toEqual([['sk-1', null, []]]);
  });

  it.each([
    ['create', () => createSkabelon('u', { name: 'Mit navn', prompt: 'Gammel' })],
    ['update', () => updateSkabelonWithHistory('u', 'sk-1', { name: 'Mit navn', prompt: 'Ny' }, 'note')],
  ])('a failing changelog write on %s rolls back to its savepoint, is logged without content, and never loses the edit', async (_l, run) => {
    q.tx.script = script((s) => (s.startsWith('INSERT INTO skabelon_versions') ? new Error('boom Gammel') : undefined));
    expect(await run()).toBeTruthy();
    expect(mockSafeLog).toHaveBeenCalledTimes(1);
    expect(sqls()).toContain('ROLLBACK TO SAVEPOINT skabelon_version');
    expect(sqls()).not.toContain('RELEASE SAVEPOINT skabelon_version');
  });

  it('lists newest first; null for a template that is not in the schema', async () => {
    q.queryUserSchemaOne.mockResolvedValueOnce(row);
    q.queryUserSchema.mockResolvedValueOnce([
      { version: 2, change_note: 'Strammet op', changed_fields: ['prompt'], created_at: new Date('2026-06-02T08:00:00Z') },
      { version: 1, change_note: null, changed_fields: null, created_at: '2026-06-01T08:00:00.000Z' },
    ]);
    expect(await listSkabelonVersions('u', 'sk-1')).toEqual([
      { version: 2, changeNote: 'Strammet op', changedFields: ['prompt'], createdAt: '2026-06-02T08:00:00.000Z' },
      { version: 1, changeNote: null, changedFields: [], createdAt: '2026-06-01T08:00:00.000Z' },
    ]);
    q.queryUserSchemaOne.mockResolvedValueOnce(null);
    expect(await listSkabelonVersions('u', 'nope')).toBeNull();
  });

  describe('updateSkabelonWithHistory', () => {
    it('locks the row, updates, creates a missing version 1 lazily and writes the entry with the note, in one transaction', async () => {
      const r = await updateSkabelonWithHistory('u', 'sk-1', { name: 'Mit navn', prompt: 'Ny' }, 'Strammet op');
      expect(r).toMatchObject({ changedFields: ['prompt'], version: 2 });
      expect(sqls()[0]).toBe('SELECT * FROM skabeloner WHERE id = $1 FOR UPDATE');
      expect(q.tx.log.filter((l) => l.sql.includes('NOT EXISTS')).map((l) => l.params)).toEqual([['sk-1']]);
      expect(versionInserts().map((l) => l.params)).toEqual([['sk-1', 'Strammet op', ['prompt']]]);
      expect(sqls().some((s) => s.startsWith('DELETE'))).toBe(false); // never pruned
    });

    it('a note with no field change is kept; no change and no note writes no entry', async () => {
      q.tx.script = script((s) => (s.startsWith('UPDATE skabeloner') ? [row] : s.includes('RETURNING version') ? [] : undefined));
      expect(await updateSkabelonWithHistory('u', 'sk-1', { name: 'Mit navn', prompt: 'Gammel' }, 'Bare en note')).toMatchObject({ changedFields: [], version: null });
      expect(versionInserts().map((l) => l.params)).toEqual([['sk-1', 'Bare en note', []]]);
      q.tx.log.length = 0;
      await updateSkabelonWithHistory('u', 'sk-1', { name: 'Mit navn', prompt: 'Gammel' }, null);
      expect(sqls().some((s) => s.startsWith('INSERT INTO skabelon_versions'))).toBe(false);
    });

    it('null for a missing template (nothing written); an error in the update itself propagates', async () => {
      q.tx.script = script((s) => (s.startsWith('SELECT * FROM skabeloner') ? [] : undefined));
      expect(await updateSkabelonWithHistory('u', 'nope', { name: 'x' }, null)).toBeNull();
      expect(q.tx.log).toHaveLength(1);
      q.tx.script = script((s) => (s.startsWith('UPDATE skabeloner') ? new Error('db down') : undefined));
      await expect(updateSkabelonWithHistory('u', 'sk-1', { name: 'x' }, null)).rejects.toThrow('db down');
    });
  });
});
