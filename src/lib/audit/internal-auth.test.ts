import { afterEach, expect, it, vi } from 'vitest';
import { CRON_SECRET_HEADER, cronGuard, secretEquals } from './internal-auth';

const reqWith = (secret?: string) => ({ headers: new Headers(secret === undefined ? {} : { [CRON_SECRET_HEADER]: secret }) });

afterEach(() => vi.unstubAllEnvs());

// The 404 / 401 answers through a real route are in api/internal/audit/prune/route.test.ts.
it('cronGuard lets only the exact secret through, also refusing an over-long value; secretEquals copes with any length', () => {
  vi.stubEnv('INTERNAL_CRON_SECRET', 's3cret-value');
  expect(cronGuard(reqWith('s3cret-value'))).toBeNull();
  for (const wrong of [undefined, 's3cret-valuf', 's3cret', 'x'.repeat(5000)]) expect(cronGuard(reqWith(wrong))!.status).toBe(401);
  expect(secretEquals('a', 'abcdef')).toBe(false);
});
