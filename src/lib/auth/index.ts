import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { nextCookies } from 'better-auth/next-js';
import { createAuthMiddleware } from 'better-auth/api';
import { genericOAuth } from 'better-auth/plugins';
import { sso } from '@better-auth/sso';
import { db } from '@/lib/db';
import {
  auditAuthFailure,
  auditLogin,
  runLoginHooks,
  runSamlLoginHooks,
  type AuthHookContext,
} from '@/lib/authz/login-hook';
import { accessSource, requireRoleToLogin, roleClaimsMaxSeconds } from '@/lib/authz/config';
import { users, sessions, accounts, verifications } from '@/lib/db/schema';
import {
  authRolesConfig,
  emailPasswordEnabled,
  emailPasswordSignUpDisabled,
  microsoftConfig,
  microsoftGraphScopes,
  microsoftSingleTenant,
  oidcProviders,
  samlProviders,
  warnDeprecatedAuthEnv,
} from './providers';
import { authIpHeaders } from './ip-headers';
import { entraUserInfoOverrides } from './entra-user-info';
import { entraSocialConfig, genericOAuthConfigFor } from './oidc-config';
import { SSO_DISABLED_PATHS, ssoPluginOptions } from './saml';
import { samlBeforeHook } from './saml-guard';

// Resolved in ./providers so the sign-in page renders exactly what is
// registered here.
const microsoft = microsoftConfig();
const oidc = oidcProviders();
const graphScopes = microsoftGraphScopes();
const samlConfigured = samlProviders();
const ssoOptions = ssoPluginOptions(samlConfigured, runSamlLoginHooks);
// Only the providers the plugin actually got (one without a usable SP entity id is skipped there).
const samlList = samlConfigured.filter((p) => ssoOptions?.defaultSSO?.some((d) => d.providerId === p.id));
const ipAddressHeaders = authIpHeaders();

warnDeprecatedAuthEnv();

// Start-up warnings about risky combinations, once and content-free.
function warnRiskyConfig(): void {
  let mode: ReturnType<typeof accessSource>;
  try {
    mode = accessSource();
  } catch {
    // Reported (503) by the request guards; startup stays alive.
    return;
  }
  if (mode === 'local' && process.env.NODE_ENV === 'production') {
    console.warn(
      '[auth] ACCESS_SOURCE=local in production: the in-app role admin and the first-administrator bootstrap are active. ' +
        'Municipal installations should use claims or rollekatalog (local mode is for development and demos).',
    );
  }
  const roles = authRolesConfig();
  if (mode !== 'claims' && roles.state !== 'unset') {
    console.warn(`[auth] The config file has a "roles" section but ACCESS_SOURCE is not claims: it is ignored.`);
  }
  if (mode !== 'claims') return;
  if (roles.state !== 'ok') {
    console.warn(
      `[auth] ACCESS_SOURCE=claims but the config file has ${roles.state === 'unset' ? 'no' : 'an invalid'} "roles" section: nobody will get a role from claims.`,
    );
  }
  if (!requireRoleToLogin()) {
    console.warn('[auth] ACCESS_SOURCE=claims with REQUIRE_ROLE_TO_LOGIN=false: a person the IdP maps to no role still gets the baseline role.');
  }
}
warnRiskyConfig();

// In claims mode a login's roles are a snapshot that expires (ROLE_CLAIMS_MAX_SECONDS): the session ends with it
// and is never extended, so the next sign-in refreshes the roles.
function claimsSession(): { session: { expiresIn: number; updateAge: number; disableSessionRefresh: true } } | Record<string, never> {
  try {
    if (accessSource() !== 'claims') return {};
  } catch {
    return {};
  }
  const seconds = roleClaimsMaxSeconds();
  return { session: { expiresIn: seconds, updateAge: seconds, disableSessionRefresh: true } };
}

// Microsoft Entra: the hardened config of ./oidc-config.ts plus the Teams/Graph needs.
//
// overrideUserInfoOnSignIn keeps the stored name and email in step with Entra on every sign-in (better-auth
// otherwise writes them once, so a user who moved mailbox kept showing the old address). Only for one named
// tenant, whose admin controls the `email` claim; a multi-tenant authority's claim is not vouched for. The claims
// are vetted first (entra-user-info.ts, applied inside entraSocialConfig's getUserInfo): an email another user
// holds is not taken over (UNIQUE(users.email) would lock this user out), a verified user is not downgraded.
//
// The Graph scopes are requested only with TEAMS_GRAPH_ENABLED (two need tenant-admin consent; without it the
// whole sign-in fails), with User.Read and offline_access for the refresh token getAccessToken() trades in;
// scrubAccountTokens keeps the Microsoft tokens in that case only. Older tokens lack the scopes:
// hasGraphScopes() (teams/graph-client.ts) detects that and the UI asks for a new sign-in.
function microsoftSocial(m: NonNullable<typeof microsoft>) {
  const singleTenant = microsoftSingleTenant();
  const base = entraSocialConfig(m, singleTenant ? entraUserInfoOverrides : undefined);
  return {
    ...base,
    ...(singleTenant && { overrideUserInfoOnSignIn: true }),
    ...(graphScopes.length > 0 && {
      scope: [...new Set([...base.scope, 'User.Read', 'offline_access', ...graphScopes])],
    }),
  };
}

// ─── Real better-auth instance ────────────────────────────────────────────────
// Each user gets a stable `user.id`, which the rest of the app uses as the
// per-user PostgreSQL schema key (see ensureUserSchema / queryUserSchema).

// better-auth validates the request Origin against trustedOrigins whenever a
// cookie is present (i.e. every browser request). It auto-trusts the baseURL
// origin only, which breaks the moment the dev server runs on a different port.
// In development trust ANY localhost / 127.0.0.1 port (wildcard patterns) so a
// fresh test setup works on whatever port `next dev -p <port>` happens to use,
// without INVALID_ORIGIN. Extra origins can be added via BETTER_AUTH_TRUSTED_ORIGINS.
const devTrustedOrigins =
  process.env.NODE_ENV === 'production'
    ? []
    : ['http://localhost:*', 'http://127.0.0.1:*'];

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: [
    ...(process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ...devTrustedOrigins,
  ],
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      user: users,
      session: sessions,
      account: accounts,
      verification: verifications,
    },
  }),
  emailAndPassword: {
    enabled: emailPasswordEnabled(),
    ...(emailPasswordSignUpDisabled() ? { disableSignUp: true } : {}),
  },
  ...claimsSession(),
  // Always closed: the account-link endpoints write provider tokens onto an account without a session, so
  // scrubAccountTokens never runs (and add accounts the claims hook could mistake for the person's own); and the
  // sso plugin's provider-management endpoints (providers come from AUTH_CONFIG_FILE only).
  disabledPaths: ['/link-social', '/oauth2/link', '/unlink-account', ...(ssoOptions ? SSO_DISABLED_PATHS : [])],
  ...(ipAddressHeaders ? { advanced: { ipAddress: { ipAddressHeaders } } } : {}),
  // Identity capture / bootstrap / directory link, then the login audit, after the session row is committed. Both
  // never throw (bounded wait), so they cannot block a login. No session.cookieCache: roles are resolved live.
  databaseHooks: {
    session: {
      create: {
        after: async (session, ctx) => {
          await runLoginHooks(session.userId, ctx as AuthHookContext | null);
          await auditLogin(session, ctx as AuthHookContext | null);
        },
      },
    },
  },
  // Failed sign-ins have no session; `after` reports them and never changes the response. With SAML, `before`
  // answers unknown provider ids with 404 and runs saml-guard.ts.
  hooks: {
    ...(ssoOptions
      ? {
          before: samlBeforeHook(samlList, {
            // Refused before better-auth's `after` hooks see it: report it as a failed login here.
            onRefused: (ctx) => {
              const c = ctx as AuthHookContext & { request?: { headers?: unknown } | null };
              return auditAuthFailure({
                path: c.path,
                params: c.params,
                headers: c.headers ?? c.request?.headers,
                context: { returned: { statusCode: 400 } },
              });
            },
          }),
        }
      : {}),
    after: createAuthMiddleware(async (ctx) => {
      await auditAuthFailure(ctx as unknown as AuthHookContext);
    }),
  },
  socialProviders: microsoft ? { microsoft: microsoftSocial(microsoft) } : {},
  // OAuth access and refresh tokens are encrypted at rest with BETTER_AUTH_SECRET. Once
  // Teams is enabled the refresh token gives about 90 days of offline access to meeting
  // transcripts and recordings, so a database dump or backup must not hand it out. Rows
  // written before this stay readable: better-auth returns a token that does not look
  // encrypted unchanged and encrypts it the next time the account is written (a sign-in
  // or a token refresh). Rotating BETTER_AUTH_SECRET makes the stored tokens undecryptable;
  // the affected users then sign in again.
  account: { encryptOAuthTokens: true },
  // No `account.accountLinking` override on purpose. Adding providers to
  // `trustedProviders` would drop better-auth's requirement that the *incoming*
  // IdP asserted email_verified (see dist/oauth2/link-account.mjs) — an attacker
  // who can self-register an unverified account at any configured IdP under a
  // victim's address could then link into that victim's account. Here user.id is
  // the per-user PostgreSQL schema key, so that is a data breach. The defaults
  // require both sides to be verified; leave them alone.
  // So an SSO login for an existing (unverified) password account is REFUSED (account_not_linked), not merged,
  // and the first-admin bootstrap (authz/bootstrap.ts) goes by provider, not emailVerified.
  plugins: [
    ...(oidc.length > 0 ? [genericOAuth({ config: oidc.map(genericOAuthConfigFor) })] : []),
    ...(ssoOptions ? [sso(ssoOptions)] : []),
    // nextCookies must be last so it can set cookies on the response.
    nextCookies(),
  ],
});

export type Auth = typeof auth;
