// Reads and validates AUTH_CONFIG_FILE, the per-installation JSON with the identity providers (`providers`), the
// claim -> role mapping (`roles`) and the role/group `catalogue` (format: docs/central-access/idp.md); which
// providers are enabled is decided in ./providers.ts. `${ENV_VAR}` in a string is expanded from process.env, and
// the file is read ONCE per process. Server-only, no @/lib/db.
//
// Failure policy: an invalid provider is skipped with a content-free warning (the others still work); an
// invalid `roles` section FAILS CLOSED (nobody gets a role from claims); an invalid `catalogue` is dropped and
// reported as 'invalid', so authz/external-roles.ts never deactivates the stored catalogue over a bad file.
// Warnings name the section, provider index and field path, never a value (role map keys are claim values).
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ROLE_KEYS, type RoleKey } from '@/lib/authz/types';
import { UUID_RE } from '@/lib/ids';
import { isHttpsOrLoopbackHttp } from '@/lib/net/url-policy';

// providerId ends up in the callback path and in accounts.provider_id, so it must be a safe URL segment.
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ENTRA_PROVIDER_ID = 'microsoft';
/**
 * Ids no provider may take (the built-in Entra provider, better-auth's password account, the audit log's
 * placeholders): two sources writing one accounts.provider_id would cross-match, a look-alike would fool the log.
 */
export const RESERVED_PROVIDER_IDS: readonly string[] = [ENTRA_PROVIDER_ID, 'credential', 'password', 'unknown'];

/** https, or http for a loopback host outside production (dev simulation, a local Keycloak). */
function isAllowedIdpUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return isHttpsOrLoopbackHttp(u, process.env.NODE_ENV !== 'production');
}

/** ACCESS_SOURCE=claims, read straight from the environment (authz/config.ts imports this module, not vice versa). */
export function claimsModeConfigured(): boolean {
  return (process.env.ACCESS_SOURCE ?? '').trim().toLowerCase() === 'claims';
}

export const isGuid = (v: string): boolean => UUID_RE.test(v.trim());

/** Authorities of Microsoft's multi-tenant endpoints: any tenant can sign in through them. */
const MULTI_TENANT_PATH_RE = /\/(common|organizations|consumers)(\/|$)/i;
function isMultiTenantAuthority(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return MULTI_TENANT_PATH_RE.test(new URL(raw).pathname);
  } catch {
    return MULTI_TENANT_PATH_RE.test(raw);
  }
}

/** In production BETTER_AUTH_URL must be a valid https URL, or the redirect / ACS URLs are not safe to hand to an IdP. */
function baseUrlProblem(): string | null {
  if (process.env.NODE_ENV !== 'production') return null;
  const raw = process.env.BETTER_AUTH_URL?.trim();
  if (!raw) return 'BETTER_AUTH_URL is not set';
  try {
    const u = new URL(raw);
    return isHttpsOrLoopbackHttp(u, false) && u.hostname !== '' && !u.search && !u.hash ? null : 'BETTER_AUTH_URL is not a plain https URL';
  } catch {
    return 'BETTER_AUTH_URL is not a valid URL';
  }
}

/** Claim names that identify a person only by something an administrator can change or re-assign. */
const MUTABLE_USERID_CLAIMS = new Set(['email', 'mail', 'upn', 'preferred_username', 'name', 'email_verified']);

/** SAML attribute names are often URIs: their last segment tells a mutable name or address from a stable id. */
const MUTABLE_SAML_USERID_NAMES = new Set([
  'email', 'emailaddress', 'mail', 'upn', 'userprincipalname', 'preferred_username', 'preferredusername',
  'name', 'displayname', 'givenname', 'surname', 'samaccountname', 'mailnickname',
]);
function isMutableUserIdAttribute(attribute: string): boolean {
  const a = attribute.trim().toLowerCase();
  if (MUTABLE_USERID_CLAIMS.has(a)) return true;
  const last = a.split(/[/:#]/).filter(Boolean).pop() ?? a;
  return MUTABLE_SAML_USERID_NAMES.has(last);
}

const nonEmpty = (max: number) => z.string().trim().min(1).max(max);
const urlString = z.string().trim().url().max(2048);
const IDP_PROMPTS = ['login', 'select_account', 'consent'] as const;
export type IdpPrompt = (typeof IDP_PROMPTS)[number];

const idpUrl = urlString.refine(isAllowedIdpUrl, { message: 'insecure_url' });

export interface ClaimListSpec {
  /** Claim (OIDC) or attribute (SAML) name; a dotted path is tried when the exact key is absent. */
  name: string;
  /** 'array': a JSON array (a lone string counts as one value). 'delimited': one string split on `separator`. */
  format: 'array' | 'delimited';
  separator: string;
}

const claimList = z
  .union([
    nonEmpty(512).transform((name): ClaimListSpec => ({ name, format: 'array', separator: ',' })),
    z
      .object({
        name: nonEmpty(512),
        format: z.enum(['array', 'delimited']).default('array'),
        separator: z.string().min(1).max(8).default(','),
      })
      .strict(),
  ])
  .optional();

const claimMapping = z
  .object({
    email: nonEmpty(512).optional(),
    name: nonEmpty(512).optional(),
    /** The claim that identifies the person at this IdP (becomes the account id); default `sub`. */
    userId: nonEmpty(512).optional(),
    emailVerified: nonEmpty(512).optional(),
    firstName: nonEmpty(512).optional(),
    lastName: nonEmpty(512).optional(),
    /** SAML only (OIDC tokens already carry them). */
    upn: nonEmpty(512).optional(),
    preferredUsername: nonEmpty(512).optional(),
  })
  .strict()
  .optional();

export type ClaimMapping = NonNullable<z.infer<typeof claimMapping>>;

const providerId = z
  .string()
  .trim()
  .toLowerCase()
  .regex(PROVIDER_ID_RE)
  .refine((id) => !RESERVED_PROVIDER_IDS.includes(id), { message: 'reserved' });

const label = nonEmpty(60).optional();
const scopes = z.array(z.string().trim().regex(/^[^\s]{1,200}$/)).min(1).max(30);

const oidcSchema = z
  .object({
    type: z.literal('oidc'),
    id: providerId,
    label,
    enabled: z.boolean().default(true),
    clientId: nonEmpty(512),
    clientSecret: nonEmpty(4096),
    discoveryUrl: idpUrl.optional(),
    issuer: idpUrl.optional(),
    authorizationUrl: idpUrl.optional(),
    tokenUrl: idpUrl.optional(),
    userInfoUrl: idpUrl.optional(),
    scopes: scopes.default(['openid', 'profile', 'email']),
    pkce: z.boolean().default(true),
    /** `prompt` / `max_age` sent to the IdP: session hygiene on shared workstations (idp.md section 5). */
    prompt: z.enum(IDP_PROMPTS).optional(),
    maxAge: z.number().int().min(0).max(86_400).optional(),
    claims: claimMapping,
    rolesClaim: claimList,
    groupsClaim: claimList,
  })
  .strict()
  .refine((p) => !!p.discoveryUrl || (!!p.authorizationUrl && !!p.tokenUrl), {
    message: 'needs discoveryUrl, or authorizationUrl and tokenUrl',
    path: ['discoveryUrl'],
  });

const entraSchema = z
  .object({
    type: z.literal('entra'),
    id: z.literal(ENTRA_PROVIDER_ID).default(ENTRA_PROVIDER_ID),
    label,
    enabled: z.boolean().default(true),
    clientId: nonEmpty(512),
    clientSecret: nonEmpty(4096),
    /** ONE tenant GUID: the multi-tenant authorities let any tenant in, and group GUIDs / app role names are only unique inside one. */
    tenantId: z
      .string()
      .trim()
      .refine(isGuid, { message: 'tenant_guid_required' })
      .transform((v) => v.toLowerCase()),
    /** Extra scopes beside openid, profile and email (offline_access only with TEAMS_GRAPH_ENABLED). */
    scopes: scopes.optional(),
    prompt: z.enum(IDP_PROMPTS).optional(),
    rolesClaim: claimList,
    groupsClaim: claimList,
  })
  .strict();

const samlSchema = z
  .object({
    type: z.literal('saml'),
    id: providerId,
    label,
    enabled: z.boolean().default(true),
    /** IdP metadata (preferred), or else its single-sign-on URL, entity id and PEM signing certificate(s). */
    idpMetadataFile: nonEmpty(1024).optional(),
    idpMetadataXml: z.string().trim().min(1).max(500_000).optional(),
    entryPoint: idpUrl.optional(),
    idpEntityId: nonEmpty(1024).optional(),
    cert: z.union([z.string().trim().min(1).max(20_000), z.array(z.string().trim().min(1).max(20_000)).min(1).max(5)]).optional(),
    /** Our SP entity id (default: our metadata URL). The Audience must equal it; there is no `audience` option. */
    spEntityId: nonEmpty(1024).optional(),
    authnRequestsSigned: z.boolean().default(false),
    /** Accept a response that answers no AuthnRequest of ours (IdP-initiated: login-CSRF material, so off by default). */
    allowIdpInitiated: z.boolean().default(false),
    /** Accept SHA-1 signatures. Installation-wide (the plugin has one switch): one provider opts all of them in. */
    allowDeprecatedAlgorithms: z.boolean().default(false),
    signingPrivateKey: z.string().trim().min(1).max(20_000).optional(),
    signatureAlgorithm: nonEmpty(200).optional(),
    digestAlgorithm: nonEmpty(200).optional(),
    identifierFormat: nonEmpty(200).optional(),
    claims: claimMapping,
    rolesClaim: claimList,
    groupsClaim: claimList,
  })
  .strict()
  .refine((p) => !!p.idpMetadataFile || !!p.idpMetadataXml || (!!p.entryPoint && !!p.idpEntityId && !!p.cert), {
    message: 'needs idpMetadataFile, idpMetadataXml, or entryPoint + idpEntityId + cert',
    path: ['idpMetadataFile'],
  })
  .refine((p) => !p.authnRequestsSigned || !!p.signingPrivateKey, {
    message: 'authnRequestsSigned needs signingPrivateKey',
    path: ['signingPrivateKey'],
  });

type OidcFileProvider = z.infer<typeof oidcSchema>;
type EntraFileProvider = z.infer<typeof entraSchema>;
export type SamlFileProvider = z.infer<typeof samlSchema> & { idpMetadata?: string };
type FileProvider = OidcFileProvider | EntraFileProvider | SamlFileProvider;

// Picked by hand rather than z.discriminatedUnion: two carry refinements, and "unknown type" is a clearer warning.
const PROVIDER_SCHEMAS = { oidc: oidcSchema, entra: entraSchema, saml: samlSchema } as const;

const roleKey = z.enum(ROLE_KEYS);
const roleMapEntry = z.union([
  roleKey.transform((role) => ({ role, global: true })),
  z.object({ role: roleKey, global: z.boolean().default(true) }).strict(),
]);
const roleMap = z.record(nonEmpty(512), roleMapEntry).refine((m) => Object.keys(m).length <= 500, 'too many entries');

/** Values of the provider's `rolesClaim` / `groupsClaim` -> app role. */
const providerRoleMaps = z.object({ appRoleMap: roleMap.default({}), groupRoleMap: roleMap.default({}) }).strict();

const rolesSchema = z
  .object({
    /** Fallback maps, used only when the file has exactly ONE provider (see RolesConfig). */
    appRoleMap: roleMap.default({}),
    groupRoleMap: roleMap.default({}),
    /** Maps per provider id; a provider listed here uses ONLY its own maps. */
    byProvider: z
      .record(z.string().trim().toLowerCase().regex(PROVIDER_ID_RE), providerRoleMaps)
      .default({}),
  })
  .strict();

const catalogueEntry = z
  .object({
    kind: z.enum(['role', 'group']),
    identifier: nonEmpty(200),
    name: nonEmpty(200),
    /** Provider ids this entry's values belong to (absent = all), so provider B's values never match A's targets. */
    providers: z.array(z.string().trim().toLowerCase().regex(PROVIDER_ID_RE)).min(1).max(20).optional(),
  })
  .strict();
const catalogueSchema = z.array(catalogueEntry).max(5000);

interface RoleMapping {
  role: RoleKey;
  /** Claims carry no org unit, so a claim role can only ever be global. `global: false` disables the entry. */
  global: boolean;
}

interface ProviderRoleMaps {
  appRoleMap: ReadonlyMap<string, RoleMapping>;
  groupRoleMap: ReadonlyMap<string, RoleMapping>;
}

export type RolesConfig =
  | { state: 'unset' }
  | { state: 'invalid' }
  | ({
      state: 'ok';
      /** The global maps apply to a provider without a `byProvider` entry only when the file lists ONE provider. */
      byProvider: ReadonlyMap<string, ProviderRoleMaps>;
      providerCount: number;
    } & ProviderRoleMaps);

export interface CatalogueEntry {
  kind: 'role' | 'group';
  identifier: string;
  name: string;
  providers?: string[];
}

/** 'absent': no catalogue section (or no config file). 'invalid': there is one, but it could not be used. */
export type CatalogueState = 'absent' | 'invalid' | 'ok';

interface LoadedAuthConfig {
  /** AUTH_CONFIG_FILE is set (even if it turned out to be unusable): legacy env providers then stay off. */
  configured: boolean;
  providers: FileProvider[];
  roles: RolesConfig;
  catalogue: CatalogueEntry[];
  catalogueState: CatalogueState;
}

const NOT_CONFIGURED: LoadedAuthConfig = { configured: false, providers: [], roles: { state: 'unset' }, catalogue: [], catalogueState: 'absent' };
const UNUSABLE: LoadedAuthConfig = { configured: true, providers: [], roles: { state: 'invalid' }, catalogue: [], catalogueState: 'invalid' };

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Expands ${NAME} in every string of a JSON value. Names that are unset (or blank) are collected, not echoed as values. */
function expandEnv(value: unknown, missing: Set<string>): unknown {
  if (typeof value === 'string') {
    return value.replace(ENV_REF, (_m, name: string) => {
      const v = process.env[name];
      if (v === undefined || v.trim() === '') {
        missing.add(name);
        return '';
      }
      return v;
    });
  }
  if (Array.isArray(value)) return value.map((v) => expandEnv(v, missing));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v, missing)]));
  }
  return value;
}

/** Zod issues as `path:code` pairs, never a value; a role map key is a claim value, so it is redacted to `*`. */
function issueSummary(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => {
      const path = i.path
        .map((seg, idx, all) =>
          idx > 0 && (all[idx - 1] === 'appRoleMap' || all[idx - 1] === 'groupRoleMap') ? '*' : String(seg),
        )
        .join('.');
      return `${path || '(root)'}:${i.code}`;
    })
    .join(', ');
}

function warn(message: string): void {
  console.warn(`[auth] ${message}`);
}

function readJsonFile(path: string): unknown | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function parseProvider(raw: unknown, index: number, seen: Set<string>): FileProvider | null {
  const where = `providers[${index}]`;
  const missing = new Set<string>();
  const expanded = expandEnv(raw, missing);
  if (missing.size > 0) {
    warn(`Ignoring ${where}: environment variable(s) not set: ${[...missing].join(', ')}.`);
    return null;
  }
  const type = (expanded as { type?: unknown } | null)?.type;
  if (typeof type !== 'string' || !Object.hasOwn(PROVIDER_SCHEMAS, type)) {
    warn(`Ignoring ${where}: "type" must be one of ${Object.keys(PROVIDER_SCHEMAS).join(', ')}.`);
    return null;
  }
  const parsed = PROVIDER_SCHEMAS[type as keyof typeof PROVIDER_SCHEMAS].safeParse(expanded);
  if (!parsed.success) {
    warn(`Ignoring ${where}: invalid (${issueSummary(parsed.error)}).`);
    return null;
  }
  const provider = parsed.data as FileProvider;
  if (provider.enabled === false) return null;
  if (seen.has(provider.id)) {
    warn(`Ignoring ${where}: the id is already used by another provider.`);
    return null;
  }

  if (provider.type !== 'entra') {
    const problem = baseUrlProblem();
    if (problem) {
      warn(`Ignoring ${where}: ${problem}; an OIDC or SAML provider needs the public https URL of this installation in production.`);
      return null;
    }
  }

  if (provider.type === 'oidc') {
    if (provider.claims?.userId && MUTABLE_USERID_CLAIMS.has(provider.claims.userId.trim().toLowerCase())) {
      warn(`Ignoring ${where}: claims.userId must be a stable identifier (sub, oid, ...), not an address or a name.`);
      return null;
    }
    if (claimsModeConfigured()) {
      const urls = [provider.discoveryUrl, provider.issuer, provider.authorizationUrl, provider.tokenUrl, provider.userInfoUrl];
      if (urls.some(isMultiTenantAuthority)) {
        warn(`Ignoring ${where}: a multi-tenant authority (common / organizations / consumers) cannot be used with ACCESS_SOURCE=claims; use the tenant-specific URL.`);
        return null;
      }
      if (!provider.discoveryUrl && !provider.issuer) {
        warn(`Ignoring ${where}: with ACCESS_SOURCE=claims the provider needs discoveryUrl or issuer (the id token issuer is checked against it).`);
        return null;
      }
    }
  }

  if (provider.type === 'saml') {
    if (provider.idpMetadataFile) {
      try {
        provider.idpMetadata = readFileSync(provider.idpMetadataFile, 'utf8');
      } catch {
        warn(`Ignoring ${where}: idpMetadataFile could not be read.`);
        return null;
      }
    } else if (provider.idpMetadataXml) {
      provider.idpMetadata = provider.idpMetadataXml;
    }
    if (provider.idpMetadata) {
      const locations = [...provider.idpMetadata.matchAll(/\bLocation\s*=\s*["']([^"']*)["']/g)].map((m) => m[1].replaceAll('&amp;', '&'));
      if (locations.some((l) => !isAllowedIdpUrl(l))) {
        warn(`Ignoring ${where}: the IdP metadata has an endpoint that is not https.`);
        return null;
      }
    }
    if (provider.claims?.userId && provider.claims.email && provider.claims.userId.trim().toLowerCase() === provider.claims.email.trim().toLowerCase()) {
      warn(`${where}: claims.userId is the same attribute as claims.email; an address can be re-assigned to another person at the IdP. Use a stable identifier.`);
    } else if (provider.claims?.userId && isMutableUserIdAttribute(provider.claims.userId)) {
      warn(`${where}: claims.userId names an attribute that is usually a mutable name or address (e-mail, UPN, display name, account name); a renamed person would lose their account, a re-assigned one would take over another's. Use an immutable identifier (an object GUID or employee number).`);
    }
    if (provider.allowDeprecatedAlgorithms) {
      warn(`${where}: allowDeprecatedAlgorithms is on; responses signed with SHA-1 are accepted for ALL SAML providers. Ask the IdP for SHA-256.`);
    }
    if (provider.allowIdpInitiated) {
      warn(`${where}: allowIdpInitiated is on; a response that answers no request of this app is accepted (login CSRF). Prefer false.`);
    }
  }
  seen.add(provider.id);
  return provider;
}

function parseRoles(raw: unknown, providerIds: readonly string[], entryCount: number): RolesConfig {
  // Judged by the entries LISTED, or a skipped / disabled provider A would hand its global maps to a guest IdP B.
  const providerCount = Math.max(entryCount, providerIds.length);
  if (raw === undefined) return { state: 'unset' };
  const missing = new Set<string>();
  const expanded = expandEnv(raw, missing);
  if (missing.size > 0) {
    warn(`roles section is unusable (environment variable(s) not set: ${[...missing].join(', ')}); no roles will be granted from claims.`);
    return { state: 'invalid' };
  }
  const parsed = rolesSchema.safeParse(expanded);
  if (!parsed.success) {
    warn(`roles section is invalid (${issueSummary(parsed.error)}); no roles will be granted from claims.`);
    return { state: 'invalid' };
  }
  const toMap = (m: Record<string, RoleMapping>) =>
    new Map(Object.entries(m).filter(([, v]) => v.global));
  const byProvider = new Map<string, ProviderRoleMaps>();
  for (const [id, maps] of Object.entries(parsed.data.byProvider)) {
    if (!providerIds.includes(id)) {
      warn('roles.byProvider names a provider id that is not configured; that entry is unused.');
    }
    byProvider.set(id, { appRoleMap: toMap(maps.appRoleMap), groupRoleMap: toMap(maps.groupRoleMap) });
  }
  const globalMaps = { appRoleMap: toMap(parsed.data.appRoleMap), groupRoleMap: toMap(parsed.data.groupRoleMap) };
  if (providerCount > 1 && (globalMaps.appRoleMap.size > 0 || globalMaps.groupRoleMap.size > 0)) {
    warn('roles.appRoleMap / groupRoleMap apply to a single provider only; with several providers use roles.byProvider.<id>. A provider without its own map grants no roles.');
  }
  return { state: 'ok', ...globalMaps, byProvider, providerCount };
}

function parseCatalogue(raw: unknown): { entries: CatalogueEntry[]; state: CatalogueState } {
  if (raw === undefined) return { entries: [], state: 'absent' };
  const missing = new Set<string>();
  const parsed = catalogueSchema.safeParse(expandEnv(raw, missing));
  if (missing.size > 0 || !parsed.success) {
    warn(`catalogue section is invalid${parsed.success ? '' : ` (${issueSummary(parsed.error)})`}; it is ignored.`);
    return { entries: [], state: 'invalid' };
  }
  const seen = new Set<string>();
  const entries = parsed.data.filter((e) => {
    const key = `${e.kind}\u0000${e.identifier}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { entries, state: 'ok' };
}

function loadFile(path: string): LoadedAuthConfig {
  const json = readJsonFile(path);
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    warn('AUTH_CONFIG_FILE could not be read or is not a JSON object; no providers from it and no roles from claims.');
    return UNUSABLE;
  }
  const top = json as Record<string, unknown>;

  const known = new Set(['providers', 'roles', 'catalogue']);
  const unknownKeys = Object.keys(top).filter((k) => !known.has(k));
  if (unknownKeys.length > 0) {
    warn(`AUTH_CONFIG_FILE has unknown top-level key(s): ${unknownKeys.map((k) => (/^[A-Za-z0-9_-]{1,40}$/.test(k) ? k : '?')).join(', ')}; no roles will be granted from claims.`);
  }

  const providers: FileProvider[] = [];
  const entryCount = Array.isArray(top.providers) ? top.providers.length : 0;
  if (top.providers !== undefined) {
    if (!Array.isArray(top.providers)) {
      warn('AUTH_CONFIG_FILE "providers" must be an array; no providers from it.');
    } else {
      const seen = new Set<string>();
      top.providers.forEach((raw, i) => {
        const p = parseProvider(raw, i, seen);
        if (p) providers.push(p);
      });
    }
  }
  // A misspelt "roles" would otherwise silently mean "no role mapping": fail closed instead.
  const roles: RolesConfig =
    unknownKeys.length > 0
      ? { state: 'invalid' }
      : parseRoles(top.roles, providers.map((p) => p.id), entryCount);
  const catalogue = parseCatalogue(top.catalogue);
  return { configured: true, providers, roles, catalogue: catalogue.entries, catalogueState: catalogue.state };
}

let cache: { path: string; value: LoadedAuthConfig } | null = null;

/** The path in AUTH_CONFIG_FILE, or undefined (blank counts as unset). */
export function authConfigFilePath(): string | undefined {
  return process.env.AUTH_CONFIG_FILE?.trim() || undefined;
}

/** Loads (once per process and path) and validates AUTH_CONFIG_FILE. Never throws. */
export function loadAuthConfig(): LoadedAuthConfig {
  const path = authConfigFilePath();
  if (!path) return NOT_CONFIGURED;
  if (cache?.path === path) return cache.value;
  let value: LoadedAuthConfig;
  try {
    value = loadFile(path);
  } catch {
    warn('AUTH_CONFIG_FILE could not be processed; no providers from it and no roles from claims.');
    value = UNUSABLE;
  }
  cache = { path, value };
  return value;
}

/** Test seam. */
export function resetAuthConfigCache(): void {
  cache = null;
}
