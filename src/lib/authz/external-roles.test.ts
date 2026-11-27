// The upsert and deactivation SQL are proven against Postgres in claims-roles.pg.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeFakeRunner } from '@/test/fake-runner';

vi.mock('@/lib/db', () => ({ pool: {} }));
const catalogue = vi.fn();
const catalogueState = vi.fn();
vi.mock('@/lib/auth/providers', () => ({
  authConfigCatalogue: () => catalogue(),
  authConfigCatalogueState: () => catalogueState(),
}));

import { __resetCatalogueSync, syncConfigCatalogue, syncConfigCatalogueOnce } from './external-roles';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  catalogue.mockReset().mockReturnValue([]);
  catalogueState.mockReset().mockReturnValue('absent');
  __resetCatalogueSync();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  __resetCatalogueSync();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('syncConfigCatalogue', () => {
  it('NEVER touches the stored catalogue when the section is invalid, or an explicitly empty list', async () => {
    const { runner, calls } = makeFakeRunner();
    expect(await syncConfigCatalogue([{ kind: 'role', identifier: 'r', name: 'R' }], runner, 'invalid')).toEqual({ upserted: 0, deactivated: 0, skipped: 'invalid' });
    expect(await syncConfigCatalogue([], runner, 'ok')).toEqual({ upserted: 0, deactivated: 0, skipped: 'empty' });
    expect(calls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('reads the catalogue from the auth config by default, under a lock in one transaction', async () => {
    catalogue.mockReturnValue([{ kind: 'role', identifier: 'x', name: 'X' }]);
    catalogueState.mockReturnValue('ok');
    const { runner, sqls } = makeFakeRunner();
    expect(await syncConfigCatalogue(undefined, runner)).toEqual({ upserted: 0, deactivated: 0 });
    expect(sqls()[1]).toMatch(/pg_advisory_xact_lock/);
    expect(sqls().at(-1)).toBe('COMMIT');
  });
});

describe('syncConfigCatalogueOnce', () => {
  it('does nothing during `next build` (an absent catalogue there must not deactivate the stored one)', async () => {
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    expect(await syncConfigCatalogueOnce()).toBe('skipped');
    expect(catalogueState).not.toHaveBeenCalled();
  });

  it('never throws: a failure is a content-free warning, retried with a growing, capped delay', async () => {
    vi.useFakeTimers();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    // The pool is mocked as {}, so the default runner fails.
    expect(await syncConfigCatalogueOnce()).toBe('failed');
    expect(String(warn.mock.calls[0][0])).toMatch(/config catalogue sync failed \(/);
    const delays = () => setSpy.mock.calls.map((c) => Number(c[1]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(delays()).toEqual([5_000, 15_000]);
    await vi.advanceTimersByTimeAsync(10 * 60_000 * 20);
    expect(delays().length).toBeLessThanOrEqual(9);
    expect(Math.max(...delays())).toBeLessThanOrEqual(300_000);
  });

  it('after a success a second call is skipped', async () => {
    catalogueState.mockReturnValue('invalid'); // a successful no-op
    expect(await syncConfigCatalogueOnce()).toMatchObject({ skipped: 'invalid' });
    expect(await syncConfigCatalogueOnce()).toBe('skipped');
  });
});
