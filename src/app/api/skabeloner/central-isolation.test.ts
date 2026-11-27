// Central templates are locked: the personal-template routes operate on the per-user
// `skabeloner` table only, so they must never reach the central modules (a central
// prompt could otherwise be copied out through share/import or edited in place).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

describe('personal skabelon route sources', () => {
  const ROOT = path.resolve(__dirname);
  const routeFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? routeFiles(path.join(dir, f)) : f === 'route.ts' ? [path.join(dir, f)] : []));
  // The list route and the default route (choosing a central template as the default) read summaries only.
  const MAY_LIST_CENTRAL = ['route.ts', path.join('[id]', 'default', 'route.ts')];

  it('never import the manager service or the prompt-carrying resolver; only the list and default routes list summaries', () => {
    const files = routeFiles(ROOT);
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const rel = path.relative(ROOT, f);
      expect(src, rel).not.toMatch(/skabeloner\/central['"]|central-schemas|resolveCentralTemplate/);
      if (MAY_LIST_CENTRAL.includes(rel)) expect(src, rel).toMatch(/listCentralForUser/);
      else expect(src, rel).not.toMatch(/skabeloner\/resolve['"]/);
    }
  });
});
