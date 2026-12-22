// Rollekatalog integration settings, read from process.env at CALL time (a restart is enough,
// never NEXT_PUBLIC_*). Nothing here throws: an invalid value falls back to the safe default.
// (ACCESS_SOURCE, the mode switch itself, does throw: src/lib/authz/config.ts.)
import type { AccessSource } from '@/lib/authz/config';
import { ROLE_KEYS, type RoleKey } from '@/lib/authz/types';
import { isLoopbackHost } from '@/lib/net/url-policy';

type UserIdTransform = 'none' | 'strip-upn-domain';

const DEFAULT_ITSYSTEM_ID = 'os2taletiltekst';
/** Per attempt, body included: every call is a bulk call (organisation v3 can be tens of MB). */
const DEFAULT_TIMEOUT_MS = 120_000;
/** undici's default headersTimeout is 300 s: a longer timeout would end in a (retried) `network` error. */
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_SYNC_MAX_REMOVAL_PERCENT = 30;
const DEFAULT_ROLE_STALE_MAX_SECONDS = 86_400;
/** 64 MiB covers organisation v3 of a very large municipality. */
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

type RollekatalogConfigIssue = 'not_configured' | 'insecure_url';

function clean(name: string): string {
  return (process.env[name] ?? '').trim();
}

function boolFlag(name: string, fallback: boolean): boolean {
  const v = clean(name).toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
}

function intInRange(name: string, fallback: number, min: number, max: number): number {
  const raw = clean(name);
  if (!/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}

type RollekatalogUrl = { url: string; issue: null } | { url: null; issue: RollekatalogConfigIssue };

/** https, or http only for loopback or with ROLLEKATALOG_ALLOW_HTTP=true, so a key never travels in cleartext by accident. */
export function validateRollekatalogUrl(raw: string): RollekatalogUrl {
  const value = raw.trim();
  if (!value) return { url: null, issue: 'not_configured' };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { url: null, issue: 'not_configured' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { url: null, issue: 'not_configured' };
  // Credentials in the URL would end up in logs and error text.
  if (parsed.username || parsed.password) return { url: null, issue: 'not_configured' };
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname) && !boolFlag('ROLLEKATALOG_ALLOW_HTTP', false)) {
    return { url: null, issue: 'insecure_url' };
  }
  return { url: `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, ''), issue: null };
}

/** The validated ROLLEKATALOG_URL, or the reason there is none. */
export function rollekatalogUrl(): RollekatalogUrl {
  return validateRollekatalogUrl(clean('ROLLEKATALOG_URL'));
}

/** API key with client role READ_ACCESS (read/*). null when unset. */
export function readKey(): string | null {
  return clean('ROLLEKATALOG_READ_API_KEY') || null;
}

/** API key with client role ORGANISATION (organisation v3). null when unset. */
export function orgKey(): string | null {
  return clean('ROLLEKATALOG_ORG_API_KEY') || null;
}

/** Why the full sync cannot run (needs a usable URL and BOTH keys), or null when it can. */
export function rollekatalogConfigIssue(): RollekatalogConfigIssue | null {
  const u = rollekatalogUrl();
  if (u.issue) return u.issue;
  return readKey() && orgKey() ? null : 'not_configured';
}

/** Why the organisation-only sync (claims mode) cannot run: it needs a usable URL and the ORG key only. */
export function orgSyncConfigIssue(): RollekatalogConfigIssue | null {
  const u = rollekatalogUrl();
  if (u.issue) return u.issue;
  return orgKey() ? null : 'not_configured';
}

/**
 * Whether Rollekatalog supplies this installation's organisation: URL and ORG key both filled in, outside
 * local mode. This is the switch for the organisation-only sync and for the rule that a bygger shares with
 * their own units only; blank means neither exists. Deliberately NOT a validity check: a typo in the URL
 * stops the sync, but must not lift the bygger's restriction.
 */
export function organisationFromRollekatalog(source: AccessSource): boolean {
  return source !== 'local' && clean('ROLLEKATALOG_URL') !== '' && orgKey() !== null;
}

/**
 * Which Rollekatalog sync an access mode runs: the full one (users, units, roles) in rollekatalog mode,
 * the organisation only (units and who sits where, for the template audience) in claims mode, where
 * the roles come from the login, once it is switched on. Otherwise none.
 */
export type SyncKind = 'full' | 'org_only';

export function syncKindFor(source: AccessSource): SyncKind | null {
  if (source === 'rollekatalog') return 'full';
  if (source === 'claims' && organisationFromRollekatalog(source)) return 'org_only';
  return null;
}

/** Why the sync of this kind cannot run, or null. */
export function syncConfigIssue(kind: SyncKind): RollekatalogConfigIssue | null {
  return kind === 'org_only' ? orgSyncConfigIssue() : rollekatalogConfigIssue();
}

/** Why the role catalogue refresh cannot run (it needs a usable URL and the READ key only), or null when it can. */
export function catalogueConfigIssue(): RollekatalogConfigIssue | null {
  const u = rollekatalogUrl();
  if (u.issue) return u.issue;
  return readKey() ? null : 'not_configured';
}

// The role/group catalogue endpoints (READ_ACCESS, GET only). Defaults from the OS2rollekatalog
// source (ReadOnlyApi.java), not verified live. Only a path under /api/read/ is accepted (never a
// write endpoint or another host); anything else, and unset, gives the default. `none` = not read.
const DEFAULT_ROLES_PATH = '/api/read/userroles/itsystems';
const DEFAULT_ROLEGROUPS_PATH = '/api/read/rolegroups';
const READ_PATH_RE = /^\/api\/read\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){0,3}$/;

function cataloguePath(name: string, fallback: string): string | null {
  const v = clean(name);
  if (v === '') return fallback;
  if (v.toLowerCase() === 'none') return null;
  if (READ_PATH_RE.test(v)) return v;
  // The variable's name only, never the value.
  console.warn(`[rollekatalog] ${name} is not an accepted read-API path; using the default`);
  return fallback;
}

/** ROLLEKATALOG_ROLES_PATH: where the user roles (jobfunktionsroller) are listed; null = not read. */
export function rolesPath(): string | null {
  return cataloguePath('ROLLEKATALOG_ROLES_PATH', DEFAULT_ROLES_PATH);
}

/** ROLLEKATALOG_ROLEGROUPS_PATH: where the role groups (rollebuketter) are listed; null = not read. */
export function roleGroupsPath(): string | null {
  return cataloguePath('ROLLEKATALOG_ROLEGROUPS_PATH', DEFAULT_ROLEGROUPS_PATH);
}

export function itSystemId(): string {
  const v = clean('ROLLEKATALOG_ITSYSTEM_ID');
  return /^[A-Za-z0-9_-]{1,100}$/.test(v) ? v : DEFAULT_ITSYSTEM_ID;
}

/** Optional Rollekatalog domain; null = Rollekatalog's primary domain. */
export function rollekatalogDomain(): string | null {
  const v = clean('ROLLEKATALOG_DOMAIN');
  return v && v.length <= 200 ? v : null;
}

export function timeoutMs(): number {
  return intInRange('ROLLEKATALOG_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1000, MAX_TIMEOUT_MS);
}

export function maxResponseBytes(): number {
  return intInRange('ROLLEKATALOG_MAX_RESPONSE_BYTES', DEFAULT_MAX_RESPONSE_BYTES, 1024, 512 * 1024 * 1024);
}

/** ROLLEKATALOG_GLOBAL_ROLES: only admin depends on it. Default admin; 'none' = no role; unknown tokens are dropped. */
export function globalRoles(): RoleKey[] {
  const raw = clean('ROLLEKATALOG_GLOBAL_ROLES').toLowerCase();
  if (!raw) return ['admin'];
  if (raw === 'none') return [];
  const out = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is RoleKey => (ROLE_KEYS as readonly string[]).includes(s));
  return out.length > 0 ? [...new Set(out)] : ['admin'];
}

export function syncMaxRemovalPercent(): number {
  return intInRange('ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT', DEFAULT_SYNC_MAX_REMOVAL_PERCENT, 0, 100);
}

/** After this many seconds without a refresh, rollekatalog-sourced elevated roles are ignored. */
export function roleStaleMaxSeconds(): number {
  return intInRange('ROLE_STALE_MAX_SECONDS', DEFAULT_ROLE_STALE_MAX_SECONDS, 1, 10 * 365 * 86_400);
}

export function directoryUserIdTransform(): UserIdTransform {
  return clean('DIRECTORY_USERID_TRANSFORM').toLowerCase() === 'strip-upn-domain' ? 'strip-upn-domain' : 'none';
}

/** DIRECTORY_USERID_DOMAIN, lower-cased, a leading "@" tolerated; blank, whitespace or another "@" = not set. */
export function directoryUserIdDomain(): string {
  const v = clean('DIRECTORY_USERID_DOMAIN').toLowerCase().replace(/^@/, '');
  return v && !/[\s@]/.test(v) ? v : '';
}

/** strip-upn-domain without a usable domain can never match; reported apart from rollekatalogConfigIssue (login matching only). */
export function directoryConfigIssue(): 'userid_domain_missing' | null {
  return directoryUserIdTransform() === 'strip-upn-domain' && directoryUserIdDomain() === '' ? 'userid_domain_missing' : null;
}

/**
 * DIRECTORY_USERID_TRANSFORM for a login identifier before it is matched against ext_user_id. With
 * strip-upn-domain the claim must be exactly `<name>@<DIRECTORY_USERID_DOMAIN>` (one "@", no guest
 * "#EXT#"), else null = no match: stripping unchecked would let "abc123@evil.example" become "abc123".
 */
export function transformUserId(value: string): string | null {
  if (directoryUserIdTransform() !== 'strip-upn-domain') return value;
  const domain = directoryUserIdDomain();
  if (!domain) return null;
  const v = value.trim();
  if (v.toUpperCase().includes('#EXT#')) return null;
  const parts = v.split('@');
  if (parts.length !== 2 || parts[0] === '' || parts[1].toLowerCase() !== domain) return null;
  return parts[0];
}
