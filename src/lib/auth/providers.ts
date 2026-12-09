// Single source of truth for which login methods are enabled. Read by BOTH the
// better-auth instance (src/lib/auth/index.ts, to register providers) and the
// sign-in page (src/app/(marketing)/page.tsx, to render buttons), so the two can
// never disagree — they used to be gated independently, the server on credential
// presence and the UI on a separate NEXT_PUBLIC_*_ENABLED build-time flag.
//
// Everything here is read at REQUEST time, not build time. That is the point:
// an operator edits .env and restarts the container, no image rebuild. Only
// NEXT_PUBLIC_* values are inlined into the browser bundle by Next, and this
// module deliberately uses none — the sign-in page passes the result down as a
// prop instead. (It also indexes process.env dynamically, which Next cannot
// inline at all, so importing it as a *value* from a client component would
// silently yield undefined. Import the AuthProvider type with `import type`.)
//
// The providers come from AUTH_CONFIG_FILE (./config-file.ts) or, without one, from the legacy OIDC_* /
// MICROSOFT_* / AUTHENTIK_* variables synthesised into the same shapes; a configured file replaces them.
//
// Server-only: must not import @/lib/db (it opens a pg.Pool at module scope).
import {
  PROVIDER_ID_RE,
  RESERVED_PROVIDER_IDS,
  authConfigFilePath,
  claimsModeConfigured,
  isGuid,
  loadAuthConfig,
  type CatalogueEntry,
  type CatalogueState,
  type ClaimListSpec,
  type ClaimMapping,
  type IdpPrompt,
  type RolesConfig,
  type SamlFileProvider,
} from './config-file';
import type { EntraProviderConfig } from './oidc-config';
import { authBaseUrl } from './saml';

export type { CatalogueEntry, CatalogueState, ClaimListSpec, RolesConfig, SamlFileProvider };

import { z } from 'zod';
import { artifactMode, deleteRecordingEnabled } from '../teams/artifact-mode';

/** Crosses the server→client boundary as a prop — must carry no secrets. */
export type AuthProvider =
  | { kind: 'social'; id: 'microsoft'; label: string }
  | { kind: 'oauth2'; id: string; label: string }
  | { kind: 'sso'; id: string; label: string }; // SAML: signIn.sso({ providerId })

/** A fully resolved generic OIDC provider (from the config file or the legacy variables). */
export interface OidcProviderConfig {
  providerId: string;
  providerName: string;
  clientId: string;
  clientSecret: string;
  discoveryUrl?: string;
  issuer?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  scopes: string[];
  pkce: boolean;
  prompt?: IdpPrompt;
  maxAge?: number;
  claims: ClaimMapping;
  rolesClaim?: ClaimListSpec;
  groupsClaim?: ClaimListSpec;
}

/** Which claims carry roles/groups for a login method; absent entries mean "not configured". */
interface ProviderClaimSpecs {
  claims: ClaimMapping;
  rolesClaim?: ClaimListSpec;
  groupsClaim?: ClaimListSpec;
}

interface OidcConfig {
  providerId: string;
  providerName: string;
  clientId: string;
  clientSecret: string;
  discoveryUrl: string;
  pkce: boolean;
}

const DEFAULT_PROVIDER_ID = 'oidc';
const DEFAULT_PROVIDER_LABEL = 'SSO';
const LEGACY_PROVIDER_ID = 'authentik';

// Pre-generic-OIDC names. One registry so the resolvers below and the startup
// warning can never drift apart. Not all of these are still honoured — see
// microsoftConfig() — but every one of them is worth warning about.
export const DEPRECATED_FLAGS = {
  EMAIL_PASSWORD_ENABLED: 'NEXT_PUBLIC_EMAIL_PASSWORD_ENABLED',
  MICROSOFT_ENABLED: 'NEXT_PUBLIC_MICROSOFT_ENABLED',
  OIDC_ENABLED: 'NEXT_PUBLIC_AUTHENTIK_ENABLED',
} as const;

const DEPRECATED_CREDENTIALS = [
  'AUTHENTIK_CLIENT_ID',
  'AUTHENTIK_CLIENT_SECRET',
  'AUTHENTIK_DISCOVERY_URL',
];

// providerId ends up in the callback path (<baseURL>/api/auth/oauth2/callback/
// <providerId>) and in the accounts.provider_id column, so it must be a safe URL
// path segment: PROVIDER_ID_RE and RESERVED_PROVIDER_IDS in ./config-file.

// `||` not `??`: docker-compose passes unset variables through as `${VAR:-}`,
// which arrives as an empty string rather than undefined (same hazard documented
// in src/lib/ai/diarization.ts).
function env(key: string): string | undefined {
  return process.env[key]?.trim() || undefined;
}

/** Resolves from the first *defined* name, so a canonical name beats its alias. */
function flag(name: string, alias?: string): boolean {
  for (const key of [name, alias]) {
    const value = key && env(key);
    if (value !== undefined) return value.toLowerCase() !== 'false';
  }
  return true;
}

function titleCase(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function credentials(prefix: 'OIDC' | 'AUTHENTIK') {
  const clientId = env(`${prefix}_CLIENT_ID`);
  const clientSecret = env(`${prefix}_CLIENT_SECRET`);
  const discoveryUrl = env(`${prefix}_DISCOVERY_URL`);
  return clientId && clientSecret && discoveryUrl ? { clientId, clientSecret, discoveryUrl } : null;
}

// ─── Microsoft Graph scopes ───────────────────────────────────────────────────
// Delegated Graph access rides on the login token, so the scopes have to be
// requested at sign-in time. Kept here (env-free, dependency-free) rather than in
// src/lib/teams/graph-client.ts because auth/index.ts needs them, and graph-client
// imports auth — the constant would close the cycle.

/** Delegated scopes the Teams/Graph integration is built on. */
export const GRAPH_DELEGATED_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'OnlineMeetings.ReadWrite',
  'OnlineMeetingTranscript.Read.All',
  'OnlineMeetingRecording.Read.All',
  'Files.ReadWrite',
] as const;

// better-auth's microsoft provider always asks for these (see
// node_modules/@better-auth/core/dist/social-providers/microsoft-entra-id.mjs),
// including offline_access — which is what gets us a refresh token — and appends
// `options.scope` to them. Listing them again would only duplicate them in the
// authorize URL.
const MICROSOFT_BUILTIN_SCOPES: readonly string[] = [
  'openid',
  'profile',
  'email',
  'User.Read',
  'offline_access',
];

const RECORDING_SCOPE = 'OnlineMeetingRecording.Read.All';

// Graph has no "delete this recording" call, so removing it from the organizer's
// OneDrive afterwards (src/lib/teams/recording-cleanup.ts) goes through the drive
// API, and its narrowest delegated permission is the user's own files, read/write.
export const FILES_SCOPE = 'Files.ReadWrite';

/**
 * Whether the Teams/Graph integration is on. Opt-in and OFF by default: the
 * transcript and recording scopes are `*.Read.All`, which need tenant-admin
 * consent, and Entra refuses the whole authorize request ("Need admin approval")
 * when a tenant has not granted it. Requesting them at sign-in would then lock
 * out every Microsoft user, for every feature, not just Teams.
 *
 * Only an explicit "true" turns it on — deliberately not flag(), which treats
 * anything but "false" as on. That is right for a kill switch and wrong here: a
 * stray "1" or "yes" must not be able to break sign-in for the whole tenant.
 * Read at request time like the rest of this file; the better-auth instance
 * captures it once at startup, so changing it needs a restart.
 */
export function teamsGraphEnabled(): boolean {
  return env('TEAMS_GRAPH_ENABLED')?.toLowerCase() === 'true';
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Outlook add-in: a button in Outlook's meeting form that arms the meeting
 * through the same Graph integration. Opt-in like TEAMS_GRAPH_ENABLED (only an
 * explicit "true"), and only ever on together with it, since everything after
 * the button is the Graph pipeline.
 *
 * Returns what the add-in signs in against, or null when it is off. The tenant
 * must be a real tenant id: the add-in's tokens are accepted from that tenant
 * alone, so `common` or `organizations` would mean any Microsoft tenant.
 *
 * Two ways to sign in (src/lib/outlook/addin-auth.ts has the checks):
 *  - `api` (default): on the dashboard's own app registration, an access token
 *    for its exposed API `api://<client id>/access_as_user`.
 *  - `id`: with OUTLOOK_ADDIN_CLIENT_ID set to another app registration in the
 *    same tenant, typically the one the Microsoft 365 admin center creates when
 *    the add-in is deployed. The add-in sends that app's ID token, and the user
 *    is found by their Entra object id. Needs no exposed API on either app, only
 *    the add-in's redirect URIs on that one.
 * A malformed OUTLOOK_ADDIN_CLIENT_ID switches the add-in off rather than
 * quietly falling back to the other mode.
 *
 * When the flag is set but the rest is not, the add-in stays off and the only
 * symptom is a 404 on its manifest, so the reason is logged, once per process.
 */
interface OutlookAddinConfig {
  /** The app registration the add-in signs in with. */
  clientId: string;
  tenantId: string;
  token: 'api' | 'id';
}

export function outlookAddinConfig(): OutlookAddinConfig | null {
  if (env('OUTLOOK_ADDIN_ENABLED')?.toLowerCase() !== 'true') return null;
  const graph = graphInOneTenant("the add-in's tokens are checked against that one tenant id");
  if ('off' in graph) return outlookAddinOff(graph.off);
  if (!GUID_RE.test(graph.clientId)) {
    return outlookAddinOff("MICROSOFT_CLIENT_ID must be the app registration's client id, a GUID");
  }
  const { tenantId } = graph;
  const dashboardClient = graph.clientId.toLowerCase();

  const addinClient = env('OUTLOOK_ADDIN_CLIENT_ID')?.toLowerCase();
  if (!addinClient || addinClient === dashboardClient) {
    return { clientId: dashboardClient, tenantId, token: 'api' };
  }
  if (!GUID_RE.test(addinClient)) {
    return outlookAddinOff(`OUTLOOK_ADDIN_CLIENT_ID must be an app registration's client id, a GUID, not "${addinClient}"`);
  }
  return { clientId: addinClient, tenantId, token: 'id' };
}

let outlookAddinOffLogged = false;

function outlookAddinOff(reason: string): null {
  if (!outlookAddinOffLogged) {
    outlookAddinOffLogged = true;
    console.warn(`[outlook] OUTLOOK_ADDIN_ENABLED=true, but the add-in stays off: ${reason}. See public/docs/setup-outlook-addin.md.`);
  }
  return null;
}

/**
 * The invite mailbox: a shared mailbox (TEAMS_INVITE_MAILBOX, e.g.
 * os2taletiltekst@syddjurs.dk) that people invite to a Teams meeting to have it
 * switched on. The app reads its calendar with an app-only Graph token and arms
 * each meeting with the organizer's own delegated grant, so it needs everything
 * the Graph integration needs, and a tenant id: app-only tokens are issued by
 * one named tenant, never by `common`.
 *
 * Returns the mailbox lower-cased, or null when it is off. When the variable is
 * set but the rest is not, invitations to the mailbox silently do nothing, so
 * the reason is logged, once per process.
 */
export function teamsInviteConfig(): { mailbox: string } | null {
  const value = env('TEAMS_INVITE_MAILBOX');
  if (!value) return null;
  const graph = graphInOneTenant('app-only Graph tokens are issued by that one tenant');
  if ('off' in graph) return teamsInviteOff(graph.off);
  if (!z.string().email().safeParse(value).success) {
    return teamsInviteOff(`TEAMS_INVITE_MAILBOX must be the mailbox's e-mail address, not "${value}"`);
  }
  return { mailbox: value.toLowerCase() };
}

let teamsInviteOffLogged = false;

function teamsInviteOff(reason: string): null {
  if (!teamsInviteOffLogged) {
    teamsInviteOffLogged = true;
    console.warn(
      `[invite] TEAMS_INVITE_MAILBOX is set, but the invite mailbox stays off: ${reason}. See public/docs/setup-outlook-addin.md.`,
    );
  }
  return null;
}

/**
 * What the features built on the Graph integration in one named tenant (the
 * Outlook add-in, the invite mailbox) both require: Graph on, Microsoft sign-in
 * configured, and MICROSOFT_TENANT_ID a tenant id. `tenantUse` says why the
 * feature needs that one tenant. The tenant id comes back lower-cased.
 */
function graphInOneTenant(tenantUse: string): { clientId: string; tenantId: string } | { off: string } {
  if (!teamsGraphEnabled()) return { off: 'it needs TEAMS_GRAPH_ENABLED=true' };
  const microsoft = microsoftConfig();
  if (!microsoft) {
    return {
      off: 'it needs Microsoft sign-in (MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET set, MICROSOFT_ENABLED not "false")',
    };
  }
  if (!GUID_RE.test(microsoft.tenantId)) {
    return { off: `MICROSOFT_TENANT_ID must be the tenant id, a GUID, not "${microsoft.tenantId}": ${tenantUse}` };
  }
  return { clientId: microsoft.clientId, tenantId: microsoft.tenantId.toLowerCase() };
}

/**
 * Delegated scopes the Teams integration needs in the current configuration:
 * empty while it is off; otherwise the full list, minus the recording scope in
 * transcript-only mode — the widest grant there is (video of every meeting the
 * user can reach), so it is never asked for when no recording is ever fetched.
 * The files scope follows the same rule: asked for only while recordings are
 * deleted from OneDrive after transcription (TEAMS_DELETE_RECORDING).
 */
export function teamsGraphScopes(): string[] {
  if (!teamsGraphEnabled()) return [];
  return GRAPH_DELEGATED_SCOPES.filter((s) => {
    if (s === RECORDING_SCOPE) return artifactMode() !== 'transcript-only';
    if (s === FILES_SCOPE) return deleteRecordingEnabled();
    return true;
  });
}

/** The Graph scopes to pass as `scope` on the microsoft social provider. */
export function microsoftGraphScopes(): string[] {
  return teamsGraphScopes().filter((s) => !MICROSOFT_BUILTIN_SCOPES.includes(s));
}

/** E-mail/password sign-in; hard-wired OFF in claims mode (a password account holds no claims roles). */
export function emailPasswordEnabled(): boolean {
  if (claimsModeConfigured()) return false;
  return flag('EMAIL_PASSWORD_ENABLED', DEPRECATED_FLAGS.EMAIL_PASSWORD_ENABLED);
}

/** Claims mode never lets people register a password account (and email/password is off there altogether). */
export function emailPasswordSignUpDisabled(): boolean {
  return claimsModeConfigured();
}

/**
 * Microsoft Entra ID, enabled whenever credentials are present. MICROSOFT_ENABLED
 * is a kill switch, not an opt-in — requiring both credentials and a flag is what
 * let the server and the UI disagree.
 *
 * NEXT_PUBLIC_MICROSOFT_ENABLED is deliberately NOT honoured as an alias here:
 * the old .env examples shipped it as "false" by default, so an operator who
 * configures Microsoft for the first time after upgrading would silently get
 * nothing. warnDeprecatedAuthEnv() flags it instead.
 */
export function microsoftConfig(): EntraProviderConfig | null {
  const file = loadAuthConfig();
  if (file.configured) {
    const entra = file.providers.find((p) => p.type === 'entra');
    return entra?.type === 'entra'
      ? {
          clientId: entra.clientId,
          clientSecret: entra.clientSecret,
          tenantId: entra.tenantId,
          ...(entra.scopes ? { scopes: entra.scopes } : {}),
          ...(entra.prompt ? { prompt: entra.prompt } : {}),
        }
      : null;
  }

  const clientId = env('MICROSOFT_CLIENT_ID');
  const clientSecret = env('MICROSOFT_CLIENT_SECRET');
  if (!clientId || !clientSecret) return null;
  if (!flag('MICROSOFT_ENABLED')) return null;

  // Claims mode: a multi-tenant authority would let any tenant's people (and self-assigned roles) in.
  const tenantId = env('MICROSOFT_TENANT_ID') || 'common';
  if (claimsModeConfigured() && !isGuid(tenantId)) {
    console.warn('[auth] Ignoring Microsoft login: ACCESS_SOURCE=claims needs MICROSOFT_TENANT_ID to be one tenant id (a GUID), not common / organizations / consumers.');
    return null;
  }
  return { clientId, clientSecret, tenantId };
}

/** The Entra tenant id as configured (file or MICROSOFT_TENANT_ID), enabled or not; undefined when none. */
export function microsoftTenantId(): string | undefined {
  const file = loadAuthConfig();
  if (file.configured) {
    const entra = file.providers.find((p) => p.type === 'entra');
    return entra?.type === 'entra' ? entra.tenantId : undefined;
  }
  return env('MICROSOFT_TENANT_ID');
}

// The multi-tenant authorities: any tenant's users may sign in, so nothing they assert
// about themselves is vouched for by *our* tenant.
// A deliberate setting outside claims mode, so singleTenantId does not warn about them.
const MULTI_TENANT_AUTHORITIES = ['common', 'organizations', 'consumers'];

let tenantNotGuidWarned = false;

/**
 * The one rule for "a single Entra tenant": the tenant (default: as configured) as a lower-cased GUID, else null.
 * A token's `tid` is always the GUID, so a tenant domain name counts as not pinned (one content-free warning).
 */
export function singleTenantId(tenantId: string | undefined = microsoftTenantId()): string | null {
  const tenant = (tenantId ?? '').trim().toLowerCase();
  if (isGuid(tenant)) return tenant;
  if (tenant && !MULTI_TENANT_AUTHORITIES.includes(tenant) && !tenantNotGuidWarned) {
    tenantNotGuidWarned = true;
    console.warn(
      '[auth] Microsoft tenant is not a tenant id (code microsoft_tenant_not_guid): it counts as multi-tenant; set MICROSOFT_TENANT_ID to your tenant GUID',
    );
  }
  return null;
}

/** Microsoft login is on with one tenant (singleTenantId): only then does its admin control the `email` claim. */
export function microsoftSingleTenant(): boolean {
  return !!microsoftConfig() && singleTenantId() !== null;
}

/**
 * The generic OIDC provider of the LEGACY variables — Keycloak, Authentik, or any
 * compliant IdP (oidcProviders() falls back to it without AUTH_CONFIG_FILE).
 *
 * Credential sets are all-or-nothing and never mixed: the OIDC_* triple wins,
 * and the deprecated AUTHENTIK_* triple is used only when OIDC_* is incomplete.
 * On that legacy path the provider id defaults to "authentik" so the redirect URI
 * already registered in the IdP, and the existing accounts rows, keep working.
 */
export function oidcConfig(): OidcConfig | null {
  const primary = credentials('OIDC');
  const legacy = !primary;
  const creds = primary ?? credentials('AUTHENTIK');
  if (!creds) return null;

  // NEXT_PUBLIC_AUTHENTIK_ENABLED only applies when the legacy credentials are
  // actually in use, so a stale "false" left in a migrated .env cannot silently
  // disable a freshly configured Keycloak.
  if (!flag('OIDC_ENABLED', legacy ? DEPRECATED_FLAGS.OIDC_ENABLED : undefined)) return null;

  // Lower-cased first: "Keycloak" is a natural thing to type, and the id is
  // case-insensitive as far as we are concerned.
  const providerId =
    env('OIDC_PROVIDER_ID')?.toLowerCase() ?? (legacy ? LEGACY_PROVIDER_ID : DEFAULT_PROVIDER_ID);

  // Disable OIDC rather than throwing: oidcConfig() runs at module scope in
  // auth/index.ts and per request on the sign-in page, so throwing would 500
  // every route including email/password login — a typo would lock everyone out.
  if (!PROVIDER_ID_RE.test(providerId) || RESERVED_PROVIDER_IDS.includes(providerId)) {
    console.error(
      `[auth] Ignoring OIDC config: OIDC_PROVIDER_ID "${providerId}" must match ` +
        `${PROVIDER_ID_RE} and must not be one of ${RESERVED_PROVIDER_IDS.join(', ')}. ` +
        'It is used as a URL path segment in the OAuth callback.',
    );
    return null;
  }

  return {
    ...creds,
    providerId,
    providerName: env('OIDC_PROVIDER_NAME') ?? defaultProviderLabel(providerId),
    // better-auth defaults pkce to false; we default it on, since both Keycloak
    // and Authentik support it and servers that don't simply ignore the params.
    pkce: flag('OIDC_PKCE'),
  };
}

function defaultProviderLabel(providerId: string): string {
  return providerId === DEFAULT_PROVIDER_ID ? DEFAULT_PROVIDER_LABEL : titleCase(providerId);
}

/** Every enabled OIDC provider: the config file's, or the one the legacy variables describe. */
export function oidcProviders(): OidcProviderConfig[] {
  const file = loadAuthConfig();
  if (file.configured) {
    return file.providers.flatMap((p): OidcProviderConfig[] => {
      if (p.type !== 'oidc') return [];
      const { type: _type, id, label, enabled: _enabled, claims, ...rest } = p;
      return [{ ...rest, providerId: id, providerName: label ?? defaultProviderLabel(id), claims: claims ?? {} }];
    });
  }
  const legacy = oidcConfig();
  return legacy
    ? [{ ...legacy, scopes: ['openid', 'profile', 'email'], claims: {} }]
    : [];
}

/** Every enabled SAML provider from the config file (there is no legacy variable form). */
export function samlProviders(): SamlFileProvider[] {
  return loadAuthConfig().providers.flatMap((p) => (p.type === 'saml' ? [p] : []));
}

/** Claim mapping and role/group claim names for one login method; null for an unknown id or legacy variables. */
export function providerClaimSpecs(providerId: string): ProviderClaimSpecs | null {
  const p = loadAuthConfig().providers.find((x) => x.id === providerId);
  if (!p) return null;
  return {
    claims: p.type === 'entra' ? {} : (p.claims ?? {}),
    rolesClaim: p.rolesClaim,
    groupsClaim: p.groupsClaim,
  };
}

/** The `roles` section (claim value -> app role). 'invalid' means grant nothing; 'unset' means no mapping. */
export function authRolesConfig(): RolesConfig {
  return loadAuthConfig().roles;
}

/** The `catalogue` section: role/group values that may be stored for a user (and targeted by prompts). */
export function authConfigCatalogue(): CatalogueEntry[] {
  return loadAuthConfig().catalogue;
}

/** 'absent' (no section / no file), 'invalid' (there is one but it is unusable: never act on it) or 'ok'. */
export function authConfigCatalogueState(): CatalogueState {
  return loadAuthConfig().catalogueState;
}

export function enabledAuthProviders(): AuthProvider[] {
  const providers: AuthProvider[] = [];

  const microsoft = microsoftConfig();
  if (microsoft) {
    const label = loadAuthConfig().providers.find((p) => p.type === 'entra')?.label;
    providers.push({ kind: 'social', id: 'microsoft', label: label ?? 'Microsoft' });
  }

  for (const oidc of oidcProviders()) {
    providers.push({ kind: 'oauth2', id: oidc.providerId, label: oidc.providerName });
  }

  // Without BETTER_AUTH_URL the SAML plugin skips every provider (no ACS URL): no button that leads to a 404.
  for (const saml of authBaseUrl() ? samlProviders() : []) {
    providers.push({ kind: 'sso', id: saml.id, label: saml.label ?? defaultProviderLabel(saml.id) });
  }

  return providers;
}

/** Called once at startup from auth/index.ts. */
export function warnDeprecatedAuthEnv(): void {
  if (authConfigFilePath()) {
    const ignored = [
      'OIDC_CLIENT_ID',
      'OIDC_CLIENT_SECRET',
      'OIDC_DISCOVERY_URL',
      'MICROSOFT_CLIENT_ID',
      'MICROSOFT_CLIENT_SECRET',
      ...DEPRECATED_CREDENTIALS,
    ].filter((name) => env(name) !== undefined);
    if (ignored.length > 0) {
      console.warn(`[auth] AUTH_CONFIG_FILE is set, so these variables are ignored: ${ignored.join(', ')}.`);
    }
    return;
  }
  const inUse = [...Object.values(DEPRECATED_FLAGS), ...DEPRECATED_CREDENTIALS].filter(
    (name) => env(name) !== undefined,
  );
  if (inUse.length === 0) return;

  console.warn(
    `[auth] Deprecated env vars in use: ${inUse.join(', ')}. ` +
      'Use OIDC_CLIENT_ID / OIDC_CLIENT_SECRET / OIDC_DISCOVERY_URL / OIDC_ENABLED, ' +
      'MICROSOFT_ENABLED and EMAIL_PASSWORD_ENABLED instead. ' +
      'Set OIDC_PROVIDER_ID=authentik to keep your existing callback URL and accounts.',
  );
}
