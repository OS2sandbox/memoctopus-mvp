// Turns a resolved OIDC provider (./providers.ts) into a better-auth genericOAuth config, and builds the hardened
// Entra provider. Pure, or takes `fetch` as a seam. Nothing the IdP sends is logged.
import type { GenericOAuthConfig } from 'better-auth/plugins';
import { claimSubset, readClaim } from '@/lib/authz/claims-roles';
import { stashLoginClaims } from '@/lib/authz/claims-stash';
import { decodeJwtPayload } from '@/lib/authz/identity';
import { claimsModeConfigured, type IdpPrompt } from './config-file';
import { providerClaimSpecs, singleTenantId, type OidcProviderConfig } from './providers';

type Profile = Record<string, unknown>;

const FETCH_TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 1_000_000;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const looksLikeEmail = (v: string | undefined): v is string => !!v && /^[^\s@]+@[^\s@]+$/.test(v);

/** `claims.*` first, then the names IdPs actually use. A bare username is not an e-mail address and is skipped. */
function pickEmail(profile: Profile, p: OidcProviderConfig): { email: string; fromEmailClaim: boolean } | undefined {
  const configured = p.claims.email;
  const candidates: Array<[string, boolean]> = [
    ...(configured ? ([[configured, configured === 'email']] as Array<[string, boolean]>) : []),
    ['email', true],
    ['mail', false],
    ['upn', false],
    ['preferred_username', false],
  ];
  for (const [name, isEmailClaim] of candidates) {
    const v = str(readClaim(profile, name));
    if (looksLikeEmail(v)) return { email: v.toLowerCase(), fromEmailClaim: isEmailClaim };
  }
  return undefined;
}

function pickName(profile: Profile, p: OidcProviderConfig, email: string | undefined): string | undefined {
  const configured = p.claims.name ? str(readClaim(profile, p.claims.name)) : undefined;
  const given = str(profile.given_name);
  const family = str(profile.family_name);
  return (
    configured ??
    str(profile.name) ??
    ([given, family].filter(Boolean).join(' ') || undefined) ??
    str(profile.preferred_username) ??
    email
  );
}

/** The value of the configured `claims.userId` (a non-empty string or number), or undefined when none is configured or it is absent. */
function configuredUserId(profile: Profile, p: OidcProviderConfig): string | undefined {
  if (!p.claims.userId) return undefined;
  const raw = readClaim(profile, p.claims.userId);
  return (typeof raw === 'string' || typeof raw === 'number') && String(raw).trim() !== '' ? String(raw).trim() : undefined;
}

/**
 * better-auth's `mapProfileToUser`: identity fields from the configured claim names with the usual fallbacks, and
 * as a side effect the hand-over of this login's role/group claims to the login hook (authz/claims-stash.ts).
 * `emailVerified` (better-auth links accounts on it) comes only from a configured `claims.emailVerified` (true or
 * "true", as AD FS sends it), and never for an address taken from a fallback claim.
 */
export function mapOidcProfile(p: OidcProviderConfig, profile: Profile): { id?: string; email?: string; name?: string; emailVerified?: boolean } {
  const picked = pickEmail(profile, p);
  const out: { id?: string; email?: string; name?: string; emailVerified?: boolean } = {};
  if (picked) out.email = picked.email;
  const name = pickName(profile, p, picked?.email);
  if (name) out.name = name;

  const accountId = configuredUserId(profile, p);
  if (accountId) out.id = accountId;

  if (p.claims.emailVerified) {
    const v = readClaim(profile, p.claims.emailVerified);
    out.emailVerified = (v === true || v === 'true') && (picked?.fromEmailClaim ?? false);
  } else if (picked && !picked.fromEmailClaim) {
    out.emailVerified = false;
  }

  // Keyed the way better-auth keys the account; only in claims mode (nothing else takes the entry).
  if (claimsModeConfigured() && (p.rolesClaim || p.groupsClaim)) {
    const stashId = out.id ?? str(profile.id) ?? str(profile.sub);
    if (stashId) stashLoginClaims(p.providerId, stashId, claimSubset(profile, p));
  }
  return out;
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

async function fetchJson(fetchFn: FetchLike, url: string, headers: Record<string, string>): Promise<Profile | null> {
  try {
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > MAX_JSON_BYTES) return null;
    const json: unknown = JSON.parse(text);
    return json && typeof json === 'object' && !Array.isArray(json) ? (json as Profile) : null;
  } catch {
    return null;
  }
}

interface Discovered {
  userinfo?: string;
  issuer?: string;
}

/** A discovery document's userinfo endpoint and issuer, per provider, for the life of the process. */
const discovered = new Map<string, Discovered>();

async function discover(p: OidcProviderConfig, fetchFn: FetchLike): Promise<Discovered> {
  if (!p.discoveryUrl) return {};
  const hit = discovered.get(p.providerId);
  if (hit) return hit;
  const doc = await fetchJson(fetchFn, p.discoveryUrl, { Accept: 'application/json' });
  if (!doc) return {};
  const found: Discovered = { userinfo: str(doc.userinfo_endpoint), issuer: str(doc.issuer) };
  discovered.set(p.providerId, found);
  return found;
}

async function userInfoUrlOf(p: OidcProviderConfig, fetchFn: FetchLike): Promise<string | undefined> {
  return p.userInfoUrl ?? (await discover(p, fetchFn)).userinfo;
}

/** The issuer the id token must name: the configured one, else the discovery document's. undefined = unknowable. */
async function expectedIssuerOf(p: OidcProviderConfig, fetchFn: FetchLike): Promise<string | undefined> {
  return p.issuer ?? (await discover(p, fetchFn)).issuer;
}

const CLOCK_TOLERANCE_S = 60;

/**
 * OIDC Core 3.1.3.7 for an id token straight from the token endpoint (no signature check needed): `aud` contains
 * our client id, `iss` is the expected issuer, not expired. The result is a short code, never a value.
 */
export function checkIdTokenClaims(
  claims: Profile,
  clientId: string,
  expectedIssuer: string | undefined,
  now = Date.now(),
): 'ok' | 'aud' | 'iss' | 'exp' {
  const aud = claims.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.some((a) => typeof a === 'string' && a === clientId)) return 'aud';
  if (expectedIssuer !== undefined && claims.iss !== expectedIssuer) return 'iss';
  if (typeof claims.exp === 'number' && claims.exp * 1000 < now - CLOCK_TOLERANCE_S * 1000) return 'exp';
  return 'ok';
}

/**
 * The profile of a login: the checked id token, merged with the userinfo answer for whatever it lacks (role and
 * group claims, the e-mail fallbacks and the userId claim often live only there; better-auth's default never asks).
 * The id token wins on a clash, a userinfo answer for another `sub` is discarded (OIDC Core 5.3.2), and a failing
 * endpoint leaves the claims absent, which grants nothing.
 */
export async function loadOidcProfile(
  p: OidcProviderConfig,
  tokens: { idToken?: string; accessToken?: string },
  fetchFn: FetchLike = fetch as unknown as FetchLike,
): Promise<Profile | null> {
  const fromToken = tokens.idToken ? decodeJwtPayload(tokens.idToken) : null;
  if (tokens.idToken && !fromToken) {
    console.warn(`[auth] login refused: undecodable id token from provider ${p.providerId}`);
    return null;
  }
  if (fromToken) {
    // With a discoveryUrl or issuer configured the issuer MUST be knowable (a failed discovery refuses the login).
    const expected = await expectedIssuerOf(p, fetchFn);
    const knowable = !!(p.issuer || p.discoveryUrl);
    const verdict = knowable && expected === undefined ? 'iss' : checkIdTokenClaims(fromToken, p.clientId, expected);
    if (verdict !== 'ok') {
      console.warn(`[auth] login refused: id token ${verdict} check failed for provider ${p.providerId}`);
      return null;
    }
  }
  const wanted = [p.rolesClaim, p.groupsClaim].flatMap((s) => (s ? [s.name] : []));
  const missingClaim = wanted.some((name) => !fromToken || readClaim(fromToken, name) === undefined);
  const needsEmail = !fromToken || !pickEmail(fromToken, p);
  const missingId = !!p.claims.userId && (!fromToken || !configuredUserId(fromToken, p));

  let merged: Profile = { ...(fromToken ?? {}) };
  if ((missingClaim || needsEmail || missingId) && tokens.accessToken) {
    const url = await userInfoUrlOf(p, fetchFn);
    const info = url ? await fetchJson(fetchFn, url, { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' }) : null;
    const sameSubject = !fromToken?.sub || info?.sub === fromToken.sub;
    if (info && sameSubject) merged = { ...info, ...merged };
  }

  const sub = str(merged.sub);
  if (!sub) return null;
  // Without an address better-auth would log the WHOLE profile (role claims included) while refusing: refuse here.
  if (!pickEmail(merged, p)) {
    console.warn(`[auth] login refused: no e-mail address in the profile from provider ${p.providerId}`);
    return null;
  }
  // Falling back to `sub` would split one person across two accounts: refuse instead.
  if (p.claims.userId && !configuredUserId(merged, p)) {
    console.warn(`[auth] login refused: userId claim missing in the profile from provider ${p.providerId}`);
    return null;
  }
  return { ...merged, id: sub, emailVerified: merged.email_verified === true, image: merged.picture };
}

/** Test seam. */
export function resetOidcDiscoveryCache(): void {
  discovered.clear();
}

export function genericOAuthConfigFor(p: OidcProviderConfig): GenericOAuthConfig {
  return {
    providerId: p.providerId,
    clientId: p.clientId,
    clientSecret: p.clientSecret,
    ...(p.discoveryUrl ? { discoveryUrl: p.discoveryUrl } : {}),
    ...(p.issuer ? { issuer: p.issuer } : {}),
    ...(p.authorizationUrl ? { authorizationUrl: p.authorizationUrl } : {}),
    ...(p.tokenUrl ? { tokenUrl: p.tokenUrl } : {}),
    ...(p.userInfoUrl ? { userInfoUrl: p.userInfoUrl } : {}),
    scopes: p.scopes,
    pkce: p.pkce,
    ...(p.prompt ? { prompt: p.prompt } : {}),
    ...(p.maxAge !== undefined ? { authorizationUrlParams: { max_age: String(p.maxAge) } } : {}),
    mapProfileToUser: (profile) => mapOidcProfile(p, profile as Profile),
    getUserInfo: async (tokens) => {
      const profile = await loadOidcProfile(p, { idToken: tokens.idToken, accessToken: tokens.accessToken });
      return profile as never;
    },
  };
}

export interface EntraProviderConfig {
  clientId: string;
  clientSecret: string;
  tenantId: string;
  scopes?: string[];
  prompt?: IdpPrompt;
}

const ENTRA_AUTHORITY = 'https://login.microsoftonline.com';

/** Our audience, and with ONE tenant (a GUID) that tenant's `tid` and issuer (a multi-tenant issuer varies, unchecked). */
export function checkEntraIdToken(claims: Profile, m: Pick<EntraProviderConfig, 'clientId' | 'tenantId'>, now = Date.now()): 'ok' | 'aud' | 'iss' | 'tid' | 'exp' {
  const singleTenant = singleTenantId(m.tenantId) ?? undefined;
  const base = checkIdTokenClaims(claims, m.clientId, singleTenant ? `${ENTRA_AUTHORITY}/${singleTenant}/v2.0` : undefined, now);
  if (base !== 'ok') return base;
  if (singleTenant && !(typeof claims.tid === 'string' && claims.tid.trim().toLowerCase() === singleTenant)) return 'tid';
  return 'ok';
}

/**
 * The better-auth `socialProviders.microsoft` options, hardened: explicit scopes without offline_access or User.Read;
 * `getUserInfo` checks audience, issuer and tenant (a failure refuses the login), hands the role/group claims to the
 * login hook and never touches Graph; a client-posted id token is refused (`disableIdTokenSignIn`). `overrides`
 * (with overrideUserInfoOnSignIn, auth/index.ts) vets email and emailVerified here, because better-auth calls
 * `mapProfileToUser` only inside the default getUserInfo this replaces.
 */
export function entraSocialConfig(
  m: EntraProviderConfig,
  overrides?: (profile: { sub: string; email?: string }) => Promise<{ email?: string; emailVerified?: boolean }>,
) {
  const extra = (m.scopes ?? []).filter((s) => s !== 'offline_access');
  return {
    clientId: m.clientId,
    clientSecret: m.clientSecret,
    tenantId: m.tenantId,
    disableDefaultScope: true,
    scope: [...new Set(['openid', 'profile', 'email', ...extra])],
    ...(m.prompt ? { prompt: m.prompt } : {}),
    disableProfilePhoto: true,
    // Else POST /sign-in/social would take a caller-supplied id token and skip state, PKCE and the claims hand-off.
    disableIdTokenSignIn: true,
    getUserInfo: async (token: { idToken?: string }) => {
      const claims = token.idToken ? decodeJwtPayload(token.idToken) : null;
      if (!claims || typeof claims.sub !== 'string' || claims.sub === '') return null;
      const verdict = checkEntraIdToken(claims, m);
      if (verdict !== 'ok') {
        console.warn(`[auth] login refused: Microsoft id token ${verdict} check failed`);
        return null;
      }
      if (claimsModeConfigured()) {
        const specs = providerClaimSpecs('microsoft');
        stashLoginClaims('microsoft', claims.sub, {
          ...(specs ? claimSubset(claims, specs) : {}),
          ...(typeof claims.tid === 'string' ? { tid: claims.tid } : {}),
        });
      }
      const email = str(claims.email);
      const user: { id: string; name: string | undefined; email: string | undefined; image: undefined; emailVerified: boolean } = {
        id: claims.sub,
        name: str(claims.name),
        email: email?.toLowerCase(),
        image: undefined,
        emailVerified: claims.email_verified === true,
      };
      if (overrides) Object.assign(user, await overrides({ sub: claims.sub, email: user.email }));
      return { user, data: claims };
    },
  };
}
