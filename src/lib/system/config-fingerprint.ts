// "Change of system configuration" for the audit log. Every setting comes from the environment, so the only
// observable change is a different effective configuration at the next start: a short fingerprint over the setting
// NAMES and non-secret values is compared with the one in public.system_flags, and system.config_changed is
// recorded in the same transaction when it differs (or is the first). The event says THAT, and which settings
// (`changedKeys`, names only), changed, never a value.
//
// A secret enters the readable `NAME=<set>` line only as set/unset. A ROTATED secret is detected through a keyed
// digest (HMAC-SHA-256 over name and value, keyed from BETTER_AUTH_SECRET, which never leaves the host): it enters
// the fingerprint and, shortened, the stored flag (`secretDigests`), never an event, and reveals nothing without
// the key. Without BETTER_AUTH_SECRET there is no key and rotations go unseen. Rotating BETTER_AUTH_SECRET itself
// changes the key (`keyId`): then only it is named, the other digests are not comparable.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CODE_RE } from '@/lib/audit/events/types';
import { recordEvent } from '@/lib/audit/record';
import { defaultRunner, type SqlRunner } from '@/lib/authz/pg-runner';

export const CONFIG_FLAG_KEY = 'config_fingerprint';

export const SETTING_NAMES = [
  'BETTER_AUTH_URL', 'BETTER_AUTH_TRUSTED_ORIGINS', 'BETTER_AUTH_SECRET',
  'NEXT_PUBLIC_APP_URL', 'NEXT_APP_URL', 'DATABASE_URL', 'AUDIO_STORAGE_PATH',
  'EMAIL_PASSWORD_ENABLED', 'MICROSOFT_ENABLED', 'OIDC_ENABLED',
  // Deprecated aliases that providers.ts still honours when the canonical flag is unset (MICROSOFT's is ignored on purpose).
  'NEXT_PUBLIC_EMAIL_PASSWORD_ENABLED', 'NEXT_PUBLIC_AUTHENTIK_ENABLED',
  'MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET', 'MICROSOFT_TENANT_ID',
  'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_DISCOVERY_URL', 'OIDC_PKCE', 'OIDC_PROVIDER_ID', 'OIDC_PROVIDER_NAME',
  'AUTHENTIK_CLIENT_ID', 'AUTHENTIK_CLIENT_SECRET', 'AUTHENTIK_DISCOVERY_URL',
  'ACCESS_SOURCE', 'REQUIRE_ROLE_TO_LOGIN', 'BOOTSTRAP_ADMIN_EMAILS',
  'DIRECTORY_MATCH', 'DIRECTORY_USERID_CLAIM', 'DIRECTORY_USERID_TRANSFORM', 'DIRECTORY_USERID_DOMAIN',
  'AUTH_IP_HEADERS', 'ROLE_STALE_MAX_SECONDS', 'ROLE_CLAIMS_MAX_SECONDS', 'ACCESS_LOCAL_ADMIN', 'AUTH_CONFIG_FILE',
  'ROLLEKATALOG_URL', 'ROLLEKATALOG_READ_API_KEY', 'ROLLEKATALOG_ORG_API_KEY', 'ROLLEKATALOG_ITSYSTEM_ID',
  'ROLLEKATALOG_DOMAIN', 'ROLLEKATALOG_TIMEOUT_MS', 'ROLLEKATALOG_MAX_RESPONSE_BYTES', 'ROLLEKATALOG_ALLOW_HTTP',
  'ROLLEKATALOG_GLOBAL_ROLES', 'ROLLEKATALOG_SYNC_MAX_REMOVAL_PERCENT',
  'ROLLEKATALOG_ROLES_PATH', 'ROLLEKATALOG_ROLEGROUPS_PATH',
  'SKABELON_SHARE_CODE', 'SKABELON_SHARE_LINK',
  'OPENAI_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'VLLM_MODEL',
  'HVISKE_URL', 'HVISKE_MODEL', 'HVISKE_API_KEY', 'ASR_LANGUAGE', 'HVISKE_DIARIZE', 'HVISKE_BATCH_CONCURRENCY',
  'DIARIZATION_URL', 'DIARIZATION_API_KEY', 'DIARIZATION_TIMEOUT_MS',
  'LLM_CONTEXT_TOKENS', 'VLLM_CHAT_MAX_MODEL_LEN', 'LLM_MAX_OUTPUT_TOKENS',
  'TEAMS_GRAPH_ENABLED', 'TEAMS_ARTIFACT_MODE', 'TEAMS_DELETE_RECORDING', 'GRAPH_BASE_URL',
  'TEAMS_SPOKEN_LANGUAGE', 'TEAMS_POLL_INTERVAL_MS', 'TEAMS_POLLER_DISABLED',
  'OUTLOOK_ADDIN_ENABLED', 'OUTLOOK_ADDIN_ID', 'OUTLOOK_ADDIN_CLIENT_ID', 'OUTLOOK_ADDIN_ALLOWED_USERS',
  'AUDIT_STDOUT', 'AUDIT_STORE_IP', 'AUDIT_RETENTION_DAYS', 'AUDIT_CLIENT_EVENTS_DAILY_CAP',
  'INTERNAL_CRON_SECRET',
] as const;

const SECRET_NAME = /SECRET|KEY|PASSWORD|TOKEN|HASH|DATABASE_URL/;
// scheme://user:pass@host: credentials inside a URL make the whole value a secret.
const URL_CREDENTIALS = /:\/\/[^/\s]*@/;

function isSecret(name: string, value: string): boolean {
  return SECRET_NAME.test(name) || URL_CREDENTIALS.test(value);
}

const KEY_CONTEXT = 'referat.config-fingerprint.v1';

/** The HMAC key, derived (never BETTER_AUTH_SECRET itself) so the secret is not used raw; null when there is no secret. */
function deriveKey(env: Record<string, string | undefined>): Buffer | null {
  const base = (env.BETTER_AUTH_SECRET ?? '').trim();
  return base ? createHmac('sha256', base).update(KEY_CONTEXT).digest() : null;
}

const keyedDigest = (key: Buffer, name: string, value: string): string =>
  createHmac('sha256', key).update(`${name}\u0000${value}`).digest('hex');

/** Identifies the key (not the secret). */
const keyIdOf = (key: Buffer | null): string | null => (key ? createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8) : null);

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function fileDigest(path: string): string {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16);
  } catch {
    return '<unreadable>';
  }
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** Pseudo-settings: the secrets the auth config pulls in by ${ENV}, and the SAML metadata files it names (the trust anchor). */
const AUTH_FILE_REFERENCES = 'AUTH_CONFIG_FILE_REFERENCES';
const AUTH_FILE_METADATA = 'AUTH_CONFIG_FILE_METADATA';

interface SettingLine {
  name: string;
  /** `NAME=value`, a secret's value replaced by `<set>` / `<unset>`. */
  line: string;
  /** Keyed digest of a SET secret's value (only with a key). */
  keyed?: string;
}

interface Settings {
  lines: SettingLine[];
  keyId: string | null;
}

/** The values behind the `${NAME}` references of the auth config file, as one string; null when none or unreadable. */
function referencedValues(path: string, env: Record<string, string | undefined>): string | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const names = [...new Set([...text.matchAll(ENV_REF)].map((m) => m[1]))].sort();
  return names.length === 0 ? null : names.map((n) => `${n}=${(env[n] ?? '').trim()}`).join('\n');
}

/** A digest of the `idpMetadataFile`s the auth config names (`${NAME}` expanded); null for none. Tolerant on purpose. */
function referencedMetadataDigest(path: string, env: Record<string, string | undefined>): string | null {
  let providers: unknown;
  try {
    providers = (JSON.parse(readFileSync(path, 'utf8')) as { providers?: unknown } | null)?.providers;
  } catch {
    return null;
  }
  if (!Array.isArray(providers)) return null;
  const paths = new Set<string>();
  for (const p of providers) {
    const file = (p as { idpMetadataFile?: unknown } | null)?.idpMetadataFile;
    if (typeof file === 'string' && file) paths.add(file.replace(ENV_REF, (_, name: string) => (env[name] ?? '').trim()));
  }
  if (paths.size === 0) return null;
  return sha([...paths].sort().map((f) => `${f}=${fileDigest(f)}`).join('\n')).slice(0, 16);
}

/**
 * One line per setting (see SettingLine), plus pseudo-settings for the auth config file: a digest of its bytes
 * (AUTH_CONFIG_FILE_CONTENT: providers and role mapping are configuration too), of the metadata files it names,
 * and a keyed digest of the values its ${ENV} references resolve to.
 */
function settingLines(env: Record<string, string | undefined>): Settings {
  const key = deriveKey(env);
  const lines: SettingLine[] = [...SETTING_NAMES].sort().map((name) => {
    const value = (env[name] ?? '').trim();
    if (!isSecret(name, value)) return { name, line: `${name}=${value}` };
    return { name, line: `${name}=${value ? '<set>' : '<unset>'}`, ...(key && value ? { keyed: keyedDigest(key, name, value) } : {}) };
  });
  const authFile = (env.AUTH_CONFIG_FILE ?? '').trim();
  if (authFile) {
    lines.push({ name: 'AUTH_CONFIG_FILE_CONTENT', line: `AUTH_CONFIG_FILE_CONTENT=${fileDigest(authFile)}` });
    const metadata = referencedMetadataDigest(authFile, env);
    if (metadata) lines.push({ name: AUTH_FILE_METADATA, line: `${AUTH_FILE_METADATA}=${metadata}` });
    const referenced = key ? referencedValues(authFile, env) : null;
    if (key && referenced !== null) {
      lines.push({ name: AUTH_FILE_REFERENCES, line: `${AUTH_FILE_REFERENCES}=<set>`, keyed: keyedDigest(key, AUTH_FILE_REFERENCES, referenced) });
    }
  }
  return { lines, keyId: keyIdOf(key) };
}

const fingerprintOf = ({ lines }: Settings): string =>
  sha(lines.map((l) => (l.keyed ? `${l.line}:${l.keyed}` : l.line)).join('\n')).slice(0, 16);

function digestsOf({ lines }: Settings): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lines) out[l.name] = sha(l.line).slice(0, 12);
  return out;
}

function secretDigestsOf({ lines }: Settings): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lines) if (l.keyed) out[l.name] = l.keyed.slice(0, 12);
  return out;
}

/** 16 hex characters over the setting lines and keyed digests. Pure. */
export function configFingerprint(env: Record<string, string | undefined> = process.env): string {
  return fingerprintOf(settingLines(env));
}

/** name -> short digest of that setting's line (a secret's: of its set/unset state only). */
export function settingDigests(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return digestsOf(settingLines(env));
}

const MAX_CHANGED_KEYS = 32;

/** Names (never values) whose digest differs, appeared or disappeared; sorted, at most 32, code-shaped. */
export function changedSettingNames(before: Record<string, string>, after: Record<string, string>): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names]
    .filter((n) => before[n] !== after[n] && CODE_RE.test(n))
    .sort()
    .slice(0, MAX_CHANGED_KEYS);
}

function stringMap(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v;
  return out;
}

interface StoredFlag {
  digests: Record<string, string>;
  secretDigests: Record<string, string> | null;
  keyId: string | null;
}

function storedFlag(value: unknown): StoredFlag | null {
  const v = value as { digests?: unknown; secretDigests?: unknown; keyId?: unknown } | null;
  const digests = stringMap(v?.digests);
  if (!digests) return null;
  return { digests, secretDigests: stringMap(v?.secretDigests), keyId: typeof v?.keyId === 'string' ? v.keyId : null };
}

/** The names that differ; secrets by keyed digest only under the same key (a flag without them names none). */
function changedNames(previous: StoredFlag, current: Settings): string[] {
  const names = changedSettingNames(previous.digests, digestsOf(current));
  const extra = new Set<string>();
  const nowKeyId = current.keyId;
  if (previous.keyId !== null && nowKeyId !== null && previous.keyId !== nowKeyId) extra.add('BETTER_AUTH_SECRET');
  if (previous.secretDigests && previous.keyId !== null && previous.keyId === nowKeyId) {
    const now = secretDigestsOf(current);
    for (const n of new Set([...Object.keys(previous.secretDigests), ...Object.keys(now)])) {
      if (previous.secretDigests[n] !== now[n] && CODE_RE.test(n)) extra.add(n);
    }
  }
  return [...new Set([...names, ...extra])].sort().slice(0, MAX_CHANGED_KEYS);
}

// Compare-and-swap in ONE statement, so instances starting together record one event: inserted = true for the
// first, false for a change, and no row when unchanged.
const SWAP_SQL = `
  INSERT INTO public.system_flags (key, value)
  VALUES ($1, jsonb_build_object('fingerprint', $2::text, 'digests', $3::jsonb, 'secretDigests', $4::jsonb, 'keyId', $5::text))
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, set_at = now()
    WHERE public.system_flags.value ->> 'fingerprint' IS DISTINCT FROM $2::text
  RETURNING (xmax = 0) AS inserted`;

type ConfigCheck = 'unchanged' | 'baseline' | 'changed';

/**
 * Stores the fingerprint and records system.config_changed when it is new or different, in one transaction (a
 * failed audit write rolls the update back, so the next start tries again). THROWS; callers use checkConfigOnce.
 */
export async function recordConfigFingerprint(
  env: Record<string, string | undefined> = process.env,
  runner: SqlRunner = defaultRunner(),
): Promise<ConfigCheck> {
  const settings = settingLines(env);
  const fingerprint = fingerprintOf(settings);
  const digests = digestsOf(settings);
  return runner.transaction(async (tx) => {
    const before = await tx.query<{ value: unknown }>('SELECT value FROM public.system_flags WHERE key = $1 FOR UPDATE', [CONFIG_FLAG_KEY]);
    const previous = storedFlag(before.rows[0]?.value);
    const res = await tx.query<{ inserted: boolean }>(SWAP_SQL, [
      CONFIG_FLAG_KEY,
      fingerprint,
      JSON.stringify(digests),
      JSON.stringify(secretDigestsOf(settings)),
      settings.keyId,
    ]);
    const row = res.rows[0];
    if (!row) return 'unchanged' as const;
    const changed = row.inserted === false;
    const changedKeys = changed && previous ? changedNames(previous, settings) : [];
    await recordEvent(
      {
        type: 'system.config_changed',
        source: 'system',
        details: { fingerprint, changed, ...(changedKeys.length > 0 ? { changedKeys } : {}) },
      },
      { tx },
    );
    return changed ? ('changed' as const) : ('baseline' as const);
  });
}

let checked = false;

/** Waits before attempts 2-5: the database may not be up yet when the app starts. */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Never keeps the process (or a test run) alive by itself.
    timer.unref?.();
  });

/** Once per process, never throws or blocks startup; five attempts, then a content-free warning. Skipped in `next build`. */
export async function checkConfigOnce(opts: { sleep?: (ms: number) => Promise<void> } = {}): Promise<ConfigCheck | 'failed' | 'skipped'> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return 'skipped';
  if (checked) return 'unchanged';
  checked = true;
  const sleep = opts.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await recordConfigFingerprint();
    } catch (err) {
      lastError = err;
      if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  const code = (lastError as { code?: unknown } | null)?.code;
  console.warn(
    `[audit] config fingerprint check failed code=${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown'} attempts=${RETRY_DELAYS_MS.length + 1}`,
  );
  return 'failed';
}

/** Test only. */
export function __resetConfigCheck(): void {
  checked = false;
}
