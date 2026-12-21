// Static checks of the central-access migration; what the constraints do is tested in the *.pg.test.ts files.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const DRIZZLE = path.join(ROOT, 'drizzle');
const journal = JSON.parse(readFileSync(path.join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
const sql = readFileSync(path.join(DRIZZLE, '0001_central_access.sql'), 'utf8');
const statements = sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
const createTable = (t: string) => new RegExp(`CREATE TABLE "${t}" \\(([\\s\\S]*?)\\n\\);`).exec(sql)![1];
const columns = (t: string) => [...createTable(t).matchAll(/^\s*"(\w+)"/gm)].map((m) => m[1]);

describe('migration 0001_central_access', () => {
  it('follows 0000 and has its snapshot', () => {
    expect(journal.entries.map((e) => e.tag)).toEqual(['0000_past_shooting_star', '0001_central_access']);
    expect(readdirSync(path.join(DRIZZLE, 'meta')).filter((f) => f.endsWith('_snapshot.json'))).toEqual(['0000_snapshot.json', '0001_snapshot.json']);
  });

  // Regression: the snapshot once lagged schema.ts, so the next db:generate would have repeated a change.
  it('has a snapshot that matches schema.ts (drizzle-kit finds nothing to generate)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'drizzle-check-'));
    try {
      cpSync(DRIZZLE, path.join(tmp, 'drizzle'), { recursive: true });
      const config = path.join(tmp, 'drizzle.config.json'); // drizzle-kit wants `out` relative to the cwd
      writeFileSync(config, JSON.stringify({ schema: path.join(ROOT, 'src/lib/db/schema.ts'), out: path.relative(ROOT, path.join(tmp, 'drizzle')), dialect: 'postgresql' }));
      const run = spawnSync(path.join(ROOT, 'node_modules/.bin/drizzle-kit'), ['generate', '--config', config], { cwd: ROOT, input: '', encoding: 'utf8', timeout: 60_000 });
      expect(`${run.stdout}${run.stderr}`).toContain('No schema changes');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 90_000);

  it('never drops the legacy meeting_status type (older per-user meeting tables still use it)', () => {
    expect(sql).not.toMatch(/DROP TYPE/);
  });

  it('is one statement per breakpoint (the pg driver sends each on its own)', () => {
    for (const s of statements) {
      const code = s.replace(/\$\$[\s\S]*?\$\$/g, '').replace(/--[^\n]*/g, '');
      expect(code.split(';').filter((p) => p.trim()).length, s.slice(0, 60)).toBe(1);
    }
  });

  it('keeps audit_events free of foreign keys (rows must survive user and org-unit deletion)', () => {
    expect(statements.filter((s) => /ALTER TABLE "audit_events".*FOREIGN KEY/.test(s))).toEqual([]);
    expect(createTable('audit_events')).not.toMatch(/REFERENCES/);
  });

  it("stores only the catalogue key of a person's roles and groups, never a name", () => {
    expect(columns('user_external_roles')).toEqual(['user_id', 'kind', 'identifier', 'seen_at']);
  });
});
