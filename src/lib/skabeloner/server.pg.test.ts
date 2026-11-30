// Needs a real Postgres 15+; skipped unless TEST_DATABASE_URL is set (see src/test/pg.ts).
// The personal template changelog and default against a real per-user schema (u_<id>).
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { hasPg } from '@/test/pg';

const holder = vi.hoisted(() => ({ pool: undefined as unknown as import('pg').Pool }));
vi.mock('@/lib/db', async () => {
  const { Pool: P } = await import('pg');
  holder.pool = new P({ connectionString: process.env.TEST_DATABASE_URL, max: 12 });
  return { pool: holder.pool, db: {} };
});

import { createSkabelon, updateSkabelonWithHistory, listSkabeloner, setDefaultSkabelon, getCentralDefaultId, setCentralDefault } from './server';

const users: string[] = [];
const newUser = () => {
  const id = randomUUID();
  users.push(id);
  return id;
};
const schemaOf = (id: string) => `u_${id.replace(/-/g, '_')}`;
const sql = (text: string, params: unknown[] = []) => holder.pool.query(text, params);

afterAll(async () => {
  if (!hasPg) return;
  for (const u of users) await sql(`DROP SCHEMA IF EXISTS "${schemaOf(u)}" CASCADE`);
  await holder.pool.end();
});

const versionsOf = async (u: string, id: string) =>
  (await sql(`SELECT version, change_note, changed_fields FROM "${schemaOf(u)}".skabelon_versions WHERE skabelon_id = $1 ORDER BY version`, [id])).rows;

describe.skipIf(!hasPg)('personal templates (real Postgres, per-user schema)', () => {
  it('concurrent edits all land, numbered 1..N without gaps or collisions (serialised by the row lock)', async () => {
    const u = newUser();
    const t = await createSkabelon(u, { name: 'Min', prompt: 'P0' });
    const N = 10;
    const results = await Promise.all(Array.from({ length: N }, (_, i) => updateSkabelonWithHistory(u, t.id, { name: 'Min', prompt: `P${i + 1}` }, `Rettelse ${i + 1}`)));
    expect(results.every((r) => r !== null)).toBe(true);
    const rows = await versionsOf(u, t.id);
    expect(rows[0]).toEqual({ version: 1, change_note: null, changed_fields: [] });
    expect(rows.map((r) => r.version)).toEqual(Array.from({ length: N + 1 }, (_, i) => i + 1));
    expect(new Set(rows.slice(1).map((r) => r.change_note)).size).toBe(N);
    expect(rows.slice(1).every((r) => r.changed_fields.includes('prompt'))).toBe(true);
  });

  it('a note alone is a version, nothing at all is none, version 1 is created lazily, and nothing is ever pruned', async () => {
    const u = newUser();
    const t = await createSkabelon(u, { name: 'Min', prompt: 'P' });
    await sql(`DELETE FROM "${schemaOf(u)}".skabelon_versions`); // a template that predates the changelog
    expect((await updateSkabelonWithHistory(u, t.id, { name: 'Min', prompt: 'P' }, 'Bare en note'))?.version).toBe(2);
    await updateSkabelonWithHistory(u, t.id, { name: 'Min', prompt: 'P' }, null);
    expect(await versionsOf(u, t.id)).toEqual([
      { version: 1, change_note: null, changed_fields: [] },
      { version: 2, change_note: 'Bare en note', changed_fields: [] },
    ]);
    await sql(`INSERT INTO "${schemaOf(u)}".skabelon_versions (skabelon_id, version, change_note, changed_fields) SELECT $1, g, 'n', '{}' FROM generate_series(3, 120) g`, [t.id]);
    await updateSkabelonWithHistory(u, t.id, { name: 'Min', prompt: 'Ny' }, null);
    expect((await versionsOf(u, t.id)).map((r) => r.version)).toEqual(Array.from({ length: 121 }, (_, i) => i + 1));
    expect(await updateSkabelonWithHistory(u, 'findes-ikke', { name: 'y' }, 'note')).toBeNull();
  });

  it('a legacy NOT NULL snapshot column is relaxed by ensureUserSchema, its data kept, and edits still work', async () => {
    const u = newUser();
    const t = await createSkabelon(u, { name: 'Min', prompt: 'P0' });
    await sql(`ALTER TABLE "${schemaOf(u)}".skabelon_versions ADD COLUMN snapshot JSONB NOT NULL DEFAULT '{"prompt":"P0"}'`);
    (globalThis as unknown as { initializedSchemas: Set<string> }).initializedSchemas.delete(u);
    await updateSkabelonWithHistory(u, t.id, { name: 'Min', prompt: 'P1' }, 'efter');
    expect((await sql(`SELECT snapshot FROM "${schemaOf(u)}".skabelon_versions ORDER BY version`)).rows.map((r) => r.snapshot)).toHaveLength(2);
    const col = await sql(`SELECT is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'skabelon_versions' AND column_name = 'snapshot'`, [schemaOf(u)]);
    expect(col.rows[0].is_nullable).toBe('YES');
  });

  it('the default: one personal flag or one central choice (a uuid, one row, replaced); a personal choice drops the central one', async () => {
    const [A, B] = ['99999999-2222-4333-8444-555555555551', '99999999-2222-4333-8444-555555555552'];
    const u = newUser();
    expect(await getCentralDefaultId(u)).toBeNull();
    await setCentralDefault(u, "x'; DROP TABLE skabeloner; --");
    expect(await getCentralDefaultId(u)).toBeNull();
    await setCentralDefault(u, A);
    await setCentralDefault(u, B.toUpperCase());
    expect(await getCentralDefaultId(u)).toBe(B);
    expect((await sql(`SELECT count(*)::int AS n FROM "${schemaOf(u)}".skabelon_central_default`)).rows[0].n).toBe(1);
    expect((await listSkabeloner(u)).filter((t) => t.isDefault)).toHaveLength(1); // the personal fallback stays

    expect(await setDefaultSkabelon(u, 'does-not-exist')).toBeNull();
    expect(await getCentralDefaultId(u)).toBe(B);
    const mine = await createSkabelon(u, { name: 'Min', prompt: 'P' });
    expect((await setDefaultSkabelon(u, mine.id))?.isDefault).toBe(true);
    expect(await getCentralDefaultId(u)).toBeNull();
    expect((await listSkabeloner(u)).filter((t) => t.isDefault).map((t) => t.id)).toEqual([mine.id]);
  });
});
