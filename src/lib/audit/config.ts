// Audit settings, read at call time. A bad value falls back to the safe default instead of throwing.

function clean(name: string): string {
  return (process.env[name] ?? '').trim();
}

function flag(name: string, defaultValue: boolean): boolean {
  const v = clean(name).toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return defaultValue;
}

/** Mirror every event to stdout as one JSON line (for the customer's log shipper). Default off. */
export function auditStdout(): boolean {
  return flag('AUDIT_STDOUT', false);
}

/** `false` stores no IP address at all. Default on. */
export function auditStoreIp(): boolean {
  return flag('AUDIT_STORE_IP', true);
}

const DEFAULT_AUDIT_RETENTION_DAYS = 365;
const RETENTION_OPT_OUT = new Set(['0', 'off', 'false', 'never', 'forever']);

/**
 * Retention in whole days, default 365. Only the explicit opt-out (0, off, false, never, forever) keeps
 * the log forever (null); a typo falls back to the default, never toward keeping everything.
 */
export function auditRetentionDays(): number | null {
  const v = clean('AUDIT_RETENTION_DAYS').toLowerCase();
  if (v === '') return DEFAULT_AUDIT_RETENTION_DAYS;
  if (RETENTION_OPT_OUT.has(v)) return null;
  if (!/^\d+$/.test(v)) return DEFAULT_AUDIT_RETENTION_DAYS;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_AUDIT_RETENTION_DAYS;
}

const DEFAULT_CLIENT_EVENTS_DAILY_CAP = 20000;

/** Client events stored per user per rolling 24 h; default 20000, and a typo or 0 cannot switch it off. */
export function auditClientEventsDailyCap(): number {
  const v = clean('AUDIT_CLIENT_EVENTS_DAILY_CAP');
  if (!/^\d+$/.test(v)) return DEFAULT_CLIENT_EVENTS_DAILY_CAP;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_CLIENT_EVENTS_DAILY_CAP;
}

/** Secret for the retention prune route; null makes the route answer 404. */
export function internalCronSecret(): string | null {
  return clean('INTERNAL_CRON_SECRET') || null;
}
