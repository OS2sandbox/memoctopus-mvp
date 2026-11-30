// Access-control settings, read from process.env at call time (never NEXT_PUBLIC_*).

export type AccessSource = 'local' | 'rollekatalog' | 'claims';
export type DirectoryMatchMode = 'userid-claim' | 'extuuid-claim' | 'email';

function clean(name: string): string {
  return (process.env[name] ?? '').trim();
}

/** An unusable security setting (never a silent default). The message never echoes the value; routes answer 503. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Unset or blank => 'local'; 'local' / 'rollekatalog' / 'claims' trimmed, any case. Anything
 * else THROWS ConfigError: 'local' is the permissive mode, so a typo must never fall back to it.
 */
export function accessSource(): AccessSource {
  const v = clean('ACCESS_SOURCE').toLowerCase();
  if (v === '' || v === 'local') return 'local';
  if (v === 'rollekatalog') return 'rollekatalog';
  if (v === 'claims') return 'claims';
  throw new ConfigError('ACCESS_SOURCE must be "local", "rollekatalog" or "claims"');
}

/**
 * Kill switch for the in-app role administration (grants, org units, members, bootstrap):
 * always off outside 'local' mode (local rows are ignored there); in 'local' mode on unless
 * ACCESS_LOCAL_ADMIN=false.
 */
export function localAdminEnabled(): boolean {
  if (accessSource() !== 'local') return false;
  return clean('ACCESS_LOCAL_ADMIN').toLowerCase() !== 'false';
}

const DEFAULT_ROLE_CLAIMS_MAX_SECONDS = 8 * 3600;

/**
 * How long roles from IdP claims count after the login that wrote them (default 8 h; the
 * claims-mode session lasts as long, auth/index.ts). An unusable value means the default,
 * never "unlimited".
 */
export function roleClaimsMaxSeconds(): number {
  const raw = clean('ROLE_CLAIMS_MAX_SECONDS');
  if (raw === '') return DEFAULT_ROLE_CLAIMS_MAX_SECONDS;
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  return n >= 60 && n <= 30 * 86_400 ? n : DEFAULT_ROLE_CLAIMS_MAX_SECONDS;
}

/** Freshness limit (seconds) of claim rows, or null when claim roles are off. `override` is a test seam. */
export function claimsFreshnessSeconds(override?: number | null, source: AccessSource = accessSource()): number | null {
  if (override !== undefined) return override;
  return source === 'claims' ? roleClaimsMaxSeconds() : null;
}

/**
 * "No role, no access". Default off, except in claims mode, where a person the IdP maps to no
 * role must be refused; only an explicit REQUIRE_ROLE_TO_LOGIN=false opens it there.
 */
export function requireRoleToLogin(): boolean {
  const v = clean('REQUIRE_ROLE_TO_LOGIN').toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  try {
    return accessSource() === 'claims';
  } catch {
    return false;
  }
}

export function bootstrapAdminEmails(): string[] {
  return [
    ...new Set(
      clean('BOOTSTRAP_ADMIN_EMAILS')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export function directoryMatchMode(): DirectoryMatchMode {
  const v = clean('DIRECTORY_MATCH').toLowerCase();
  return v === 'extuuid-claim' || v === 'email' ? v : 'userid-claim';
}

export function directoryUserIdClaim(): string {
  return clean('DIRECTORY_USERID_CLAIM') || 'preferred_username';
}
