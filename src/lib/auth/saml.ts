// SAML 2.0 login through the better-auth sso plugin, driven by AUTH_CONFIG_FILE: the providers are `defaultSSO`
// entries, so there is no provider table and nothing to register at runtime. For the IdP (BASE = BETTER_AUTH_URL):
// SP metadata (and default entity id) BASE/api/auth/sso/saml2/sp/metadata?providerId=<id>, ACS BASE/api/auth/sso/saml2/sp/acs/<id>.
import type { SSOOptions } from '@better-auth/sso';
import type { SamlFileProvider } from './providers';

type DefaultSso = NonNullable<SSOOptions['defaultSSO']>[number];

const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

/** `<BETTER_AUTH_URL>/api/auth`, the base every better-auth route hangs under; undefined without one. */
export function authBaseUrl(raw = process.env.BETTER_AUTH_URL): string | undefined {
  const base = raw?.trim().replace(/\/+$/, '');
  if (!base) return undefined;
  return base.endsWith('/api/auth') ? base : `${base}/api/auth`;
}

/** Entity id of this app as a service provider, for one provider entry. */
export function spEntityIdFor(p: SamlFileProvider, base = authBaseUrl()): string | undefined {
  if (p.spEntityId) return p.spEntityId;
  return base ? `${base}/sso/saml2/sp/metadata?providerId=${encodeURIComponent(p.id)}` : undefined;
}

/** The role/group attributes (under their own name) and identity extras, so claims-roles reads SAML like OIDC. */
function extraFields(p: SamlFileProvider): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const spec of [p.rolesClaim, p.groupsClaim]) if (spec) fields[spec.name] = spec.name;
  if (p.claims?.upn) fields.upn = p.claims.upn;
  if (p.claims?.preferredUsername) fields.preferred_username = p.claims.preferredUsername;
  return fields;
}

/** The sso plugin's `defaultSSO` entry for one SAML provider. */
export function defaultSsoFor(p: SamlFileProvider, base = authBaseUrl()): DefaultSso | null {
  const entityId = spEntityIdFor(p, base);
  if (!entityId) return null;
  const c = p.claims ?? {};
  const mapping = {
    ...(c.userId ? { id: c.userId } : {}),
    ...(c.email ? { email: c.email } : {}),
    ...(c.emailVerified ? { emailVerified: c.emailVerified } : {}),
    ...(c.name ? { name: c.name } : {}),
    ...(c.firstName ? { firstName: c.firstName } : {}),
    ...(c.lastName ? { lastName: c.lastName } : {}),
    extraFields: extraFields(p),
  };

  // One or several signing certificates (a rollover): samlify accepts a list, the plugin's type says string.
  const list = p.cert === undefined ? [] : [p.cert].flat();
  const certs = list.length > 1 ? list : list[0];
  return {
    // Only for e-mail-domain lookups, which this app never uses; unroutable, so it never matches an address.
    domain: `${p.id}.saml.invalid`,
    providerId: p.id,
    samlConfig: {
      issuer: p.idpEntityId ?? entityId,
      entryPoint: p.entryPoint ?? '',
      cert: list[0] ?? '',
      // Empty: the plugin uses its own ACS route, and RelayState carries the page to land on.
      callbackUrl: '',
      idpMetadata: p.idpMetadata
        ? { metadata: p.idpMetadata }
        : {
            entityID: p.idpEntityId,
            cert: certs as string | undefined,
            singleSignOnService: [{ Binding: REDIRECT_BINDING, Location: p.entryPoint ?? '' }],
          },
      spMetadata: { entityID: entityId, ...(p.signingPrivateKey ? { privateKey: p.signingPrivateKey } : {}) },
      // Fixed: an unsigned response is refused whatever the provider says (saml.flow.test.ts).
      wantAssertionsSigned: true,
      authnRequestsSigned: p.authnRequestsSigned,
      ...(p.signatureAlgorithm ? { signatureAlgorithm: p.signatureAlgorithm } : {}),
      ...(p.digestAlgorithm ? { digestAlgorithm: p.digestAlgorithm } : {}),
      ...(p.identifierFormat ? { identifierFormat: p.identifierFormat } : {}),
      mapping,
    },
  };
}

/** Called for every successful SAML login with the app user and the mapped assertion attributes. */
type SamlLoginHook = (userId: string, providerId: string, userInfo: Record<string, unknown>) => Promise<void>;

/**
 * The sso plugin options, hardened: no runtime provider registration, e-mail-verified never trusted, timestamps
 * required (checked with no tolerance: the host needs NTP), deprecated algorithms rejected, and the callback on
 * EVERY login so that roles follow the IdP. Null when no provider is usable.
 */
export function ssoPluginOptions(
  providers: SamlFileProvider[],
  onLogin: SamlLoginHook,
  base = authBaseUrl(),
): SSOOptions | null {
  const defaultSSO = providers.flatMap((p) => {
    const entry = base ? defaultSsoFor(p, base) : null;
    if (!entry) {
      console.warn('[auth] Ignoring a SAML provider: BETTER_AUTH_URL is not set, so there is no ACS URL / SP entity id.');
      return [];
    }
    return [entry];
  });
  if (defaultSSO.length === 0) return null;

  return {
    defaultSSO,
    providersLimit: 0,
    trustEmailVerified: false,
    provisionUserOnEveryLogin: true,
    provisionUser: async ({ user, userInfo, provider }) => {
      await onLogin(user.id, provider.providerId, userInfo);
    },
    saml: {
      requireTimestamps: true,
      algorithms: { onDeprecated: providers.some((p) => p.allowDeprecatedAlgorithms) ? 'warn' : 'reject' },
    },
  };
}

/** sso plugin paths that manage providers in the database: always disabled. */
export const SSO_DISABLED_PATHS = [
  '/sso/register',
  '/sso/providers',
  '/sso/get-provider',
  '/sso/update-provider',
  '/sso/delete-provider',
  '/sso/request-domain-verification',
  '/sso/verify-domain',
];

/** Route templates (as the hooks see them) that name a provider in `params.providerId` or `query.providerId`. */
const PROVIDER_PATHS = new Set([
  '/sign-in/sso',
  '/sso/saml2/callback/:providerId',
  '/sso/saml2/sp/acs/:providerId',
  '/sso/saml2/sp/slo/:providerId',
  '/sso/saml2/logout/:providerId',
  '/sso/saml2/sp/metadata',
]);

/** True unless an sso route names an unconfigured provider (the plugin would query a table that does not exist). */
export function isKnownSsoRequest(
  ctx: { path?: string; params?: Record<string, unknown> | null; query?: Record<string, unknown> | null; body?: unknown },
  providerIds: readonly string[],
): boolean {
  if (!ctx.path || !PROVIDER_PATHS.has(ctx.path)) return true;
  const fromBody = (ctx.body as { providerId?: unknown } | null | undefined)?.providerId;
  const id = ctx.params?.providerId ?? ctx.query?.providerId ?? fromBody;
  return typeof id === 'string' && providerIds.includes(id);
}
