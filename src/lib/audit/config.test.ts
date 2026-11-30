import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditClientEventsDailyCap, auditRetentionDays, auditStdout, auditStoreIp, internalCronSecret } from './config';

afterEach(() => vi.unstubAllEnvs());

/** The value of `read()` for each setting of `name`. */
const valuesFor = <T>(name: string, read: () => T, settings: string[]) =>
  settings.map((v) => {
    vi.stubEnv(name, v);
    return read();
  });

describe('audit settings (read at call time; a typo falls back to the safe default)', () => {
  it('AUDIT_STDOUT is on only for "true"; AUDIT_STORE_IP is off only for "false"', () => {
    expect(valuesFor('AUDIT_STDOUT', auditStdout, ['', '1', ' TRUE '])).toEqual([false, false, true]);
    expect(valuesFor('AUDIT_STORE_IP', auditStoreIp, ['', 'nej', ' False '])).toEqual([true, true, false]);
  });

  it('AUDIT_RETENTION_DAYS: 365 by default and for any typo, null only for the explicit opt-out', () => {
    expect(valuesFor('AUDIT_RETENTION_DAYS', auditRetentionDays, ['', '   ', ' 90 ', '1'])).toEqual([365, 365, 90, 1]);
    const optOut = ['0', 'off', 'false', 'never', 'forever', ' Never ', 'FOREVER'];
    expect(valuesFor('AUDIT_RETENTION_DAYS', auditRetentionDays, optOut)).toEqual(optOut.map(() => null));
    const typos = ['abc', '-5', '1.5', '10d', 'no', 'disabled', '99999999999999999999'];
    expect(valuesFor('AUDIT_RETENTION_DAYS', auditRetentionDays, typos)).toEqual(typos.map(() => 365));
  });

  it('AUDIT_CLIENT_EVENTS_DAILY_CAP: a positive integer, else 20000 (it cannot be switched off)', () => {
    const settings = ['', '0', '-1', 'abc', '1.5', '99999999999999999999', ' 50 '];
    expect(valuesFor('AUDIT_CLIENT_EVENTS_DAILY_CAP', auditClientEventsDailyCap, settings)).toEqual([20000, 20000, 20000, 20000, 20000, 20000, 50]);
  });

  it('INTERNAL_CRON_SECRET is trimmed, null when blank', () => {
    expect(valuesFor('INTERNAL_CRON_SECRET', internalCronSecret, ['  ', ' s3cret '])).toEqual([null, 's3cret']);
  });
});
