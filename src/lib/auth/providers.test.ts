import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetAuthConfigCache } from './config-file';
import {
  authRolesConfig,
  emailPasswordEnabled,
  emailPasswordSignUpDisabled,
  enabledAuthProviders,
  microsoftConfig,
  microsoftGraphScopes,
  microsoftSingleTenant,
  microsoftTenantId,
  oidcConfig,
  oidcProviders,
  providerClaimSpecs,
  samlProviders,
  teamsGraphEnabled,
  warnDeprecatedAuthEnv,
} from './providers';

const ENV = process.env;

const OIDC = {
  OIDC_CLIENT_ID: 'oidc-id',
  OIDC_CLIENT_SECRET: 'oidc-secret',
  OIDC_DISCOVERY_URL: 'https://idp.example/.well-known/openid-configuration',
};

const AUTHENTIK = {
  AUTHENTIK_CLIENT_ID: 'ak-id',
  AUTHENTIK_CLIENT_SECRET: 'ak-secret',
  AUTHENTIK_DISCOVERY_URL: 'https://authentik.example/application/o/app/.well-known/openid-configuration',
};

const MICROSOFT = {
  MICROSOFT_CLIENT_ID: 'ms-id',
  MICROSOFT_CLIENT_SECRET: 'ms-secret',
};

beforeEach(() => {
  // Start every case from an env with none of the auth vars set, so a real
  // ambient .env can't leak in and make assertions pass for the wrong reason.
  const clean = { ...ENV } as Record<string, string | undefined>;
  for (const key of Object.keys(clean)) {
    if (/^(OIDC_|AUTHENTIK_|MICROSOFT_|EMAIL_PASSWORD_|TEAMS_|NEXT_PUBLIC_|AUTH_CONFIG_FILE|ACCESS_SOURCE|BETTER_AUTH_URL)/.test(key)) delete clean[key];
  }
  process.env = clean as NodeJS.ProcessEnv;
  resetAuthConfigCache();
});

afterEach(() => {
  process.env = ENV;
  vi.restoreAllMocks();
});

describe('claims mode is not open', () => {
  beforeEach(() => {
    process.env.ACCESS_SOURCE = 'claims';
  });

  it('email/password is hard-wired OFF and sign-up closed in claims mode only, whatever EMAIL_PASSWORD_ENABLED says', () => {
    process.env.NEXT_PUBLIC_EMAIL_PASSWORD_ENABLED = 'true';
    for (const v of ['', 'true', 'TRUE ']) {
      process.env.EMAIL_PASSWORD_ENABLED = v;
      expect([emailPasswordEnabled(), emailPasswordSignUpDisabled()], v).toEqual([false, true]);
    }
    process.env.ACCESS_SOURCE = 'rollekatalog';
    expect([emailPasswordEnabled(), emailPasswordSignUpDisabled()]).toEqual([true, false]);
  });

  it('the legacy Microsoft variables need a single-tenant GUID in claims mode (no common default)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(process.env, MICROSOFT);
    expect(microsoftConfig()).toBeNull();
    process.env.MICROSOFT_TENANT_ID = '11111111-2222-3333-4444-555555555555';
    expect(microsoftConfig()?.tenantId).toBe('11111111-2222-3333-4444-555555555555');
    process.env.ACCESS_SOURCE = 'local';
    delete process.env.MICROSOFT_TENANT_ID;
    expect(microsoftConfig()?.tenantId).toBe('common');
  });
});

describe('emailPasswordEnabled', () => {
  it('is on by default', () => {
    expect(emailPasswordEnabled()).toBe(true);
  });

  it('is off only when explicitly "false"', () => {
    process.env.EMAIL_PASSWORD_ENABLED = 'false';
    expect(emailPasswordEnabled()).toBe(false);
  });

  it('treats any other value as on', () => {
    process.env.EMAIL_PASSWORD_ENABLED = '0';
    expect(emailPasswordEnabled()).toBe(true);
  });

  it('honours the deprecated NEXT_PUBLIC_ alias', () => {
    process.env.NEXT_PUBLIC_EMAIL_PASSWORD_ENABLED = 'false';
    expect(emailPasswordEnabled()).toBe(false);
  });

  it('prefers the canonical name over the deprecated alias', () => {
    process.env.EMAIL_PASSWORD_ENABLED = 'true';
    process.env.NEXT_PUBLIC_EMAIL_PASSWORD_ENABLED = 'false';
    expect(emailPasswordEnabled()).toBe(true);
  });
});

describe('teamsGraphEnabled', () => {
  // Opt-in, unlike the kill switches above: turning it on makes every Microsoft
  // sign-in request tenant-admin-consent scopes, so only an explicit "true" counts.
  it('is off by default', () => {
    expect(teamsGraphEnabled()).toBe(false);
  });

  it('is off when blank, as docker-compose passes an unset variable', () => {
    process.env.TEAMS_GRAPH_ENABLED = '  ';
    expect(teamsGraphEnabled()).toBe(false);
  });

  it('is on for "true", whitespace and case included', () => {
    process.env.TEAMS_GRAPH_ENABLED = ' True ';
    expect(teamsGraphEnabled()).toBe(true);
  });

  it.each(['false', '0', '1', 'yes', 'ture'])('is off for %j', (value) => {
    process.env.TEAMS_GRAPH_ENABLED = value;
    expect(teamsGraphEnabled()).toBe(false);
  });
});

describe('microsoftGraphScopes', () => {
  it('requests nothing beyond better-auth\'s defaults while the flag is off', () => {
    expect(microsoftGraphScopes()).toEqual([]);
  });

  it('requests the Graph scopes when the flag is on', () => {
    process.env.TEAMS_GRAPH_ENABLED = 'true';
    expect(microsoftGraphScopes()).toEqual([
      'OnlineMeetings.ReadWrite',
      'OnlineMeetingTranscript.Read.All',
      'OnlineMeetingRecording.Read.All',
      'Files.ReadWrite',
    ]);
  });

  it('leaves out the recording scope in transcript-only mode', () => {
    process.env.TEAMS_GRAPH_ENABLED = 'true';
    process.env.TEAMS_ARTIFACT_MODE = 'transcript-only';
    expect(microsoftGraphScopes()).toEqual([
      'OnlineMeetings.ReadWrite',
      'OnlineMeetingTranscript.Read.All',
    ]);
  });

  it('leaves out the files scope when recordings are not deleted from OneDrive', () => {
    process.env.TEAMS_GRAPH_ENABLED = 'true';
    process.env.TEAMS_DELETE_RECORDING = ' False ';
    expect(microsoftGraphScopes()).toEqual([
      'OnlineMeetings.ReadWrite',
      'OnlineMeetingTranscript.Read.All',
      'OnlineMeetingRecording.Read.All',
    ]);
  });

  it('keeps the files scope for anything but an explicit "false"', () => {
    process.env.TEAMS_GRAPH_ENABLED = 'true';
    process.env.TEAMS_DELETE_RECORDING = '';
    expect(microsoftGraphScopes()).toContain('Files.ReadWrite');
  });

  it('keeps the recording scope for an unknown artifact mode', () => {
    process.env.TEAMS_GRAPH_ENABLED = 'true';
    process.env.TEAMS_ARTIFACT_MODE = 'nonsense';
    expect(microsoftGraphScopes()).toContain('OnlineMeetingRecording.Read.All');
  });

  it('ignores the artifact mode while the flag is off', () => {
    process.env.TEAMS_ARTIFACT_MODE = 'prefer-recording';
    expect(microsoftGraphScopes()).toEqual([]);
  });
});

describe('microsoftConfig', () => {
  it('is null without credentials', () => {
    expect(microsoftConfig()).toBeNull();
  });

  it('enables on credential presence alone, defaulting the tenant to "common"', () => {
    Object.assign(process.env, MICROSOFT);
    expect(microsoftConfig()).toEqual({
      clientId: 'ms-id',
      clientSecret: 'ms-secret',
      tenantId: 'common',
    });
  });

  it('uses MICROSOFT_TENANT_ID when set', () => {
    Object.assign(process.env, MICROSOFT, { MICROSOFT_TENANT_ID: 'tenant-1' });
    expect(microsoftConfig()?.tenantId).toBe('tenant-1');
  });

  it('is null when half-configured', () => {
    process.env.MICROSOFT_CLIENT_ID = 'ms-id';
    expect(microsoftConfig()).toBeNull();
  });

  it('is disabled by the MICROSOFT_ENABLED kill switch', () => {
    Object.assign(process.env, MICROSOFT, { MICROSOFT_ENABLED: 'false' });
    expect(microsoftConfig()).toBeNull();
  });

  it('ignores a stale NEXT_PUBLIC_MICROSOFT_ENABLED=false', () => {
    // The old .env examples shipped that line as a default, so honouring it
    // would silently break a first-time Microsoft setup after upgrading.
    Object.assign(process.env, MICROSOFT, { NEXT_PUBLIC_MICROSOFT_ENABLED: 'false' });
    expect(microsoftConfig()).not.toBeNull();
  });
});

describe('oidcConfig — OIDC_* path', () => {
  it('is null when nothing is configured', () => {
    expect(oidcConfig()).toBeNull();
  });

  it('resolves a full OIDC_* triple with generic defaults', () => {
    Object.assign(process.env, OIDC);
    expect(oidcConfig()).toEqual({
      providerId: 'oidc',
      providerName: 'SSO',
      clientId: 'oidc-id',
      clientSecret: 'oidc-secret',
      discoveryUrl: OIDC.OIDC_DISCOVERY_URL,
      pkce: true,
    });
  });

  it('title-cases the provider id into a default label', () => {
    Object.assign(process.env, OIDC, { OIDC_PROVIDER_ID: 'keycloak' });
    expect(oidcConfig()).toMatchObject({ providerId: 'keycloak', providerName: 'Keycloak' });
  });

  it('lets OIDC_PROVIDER_NAME override the derived label', () => {
    Object.assign(process.env, OIDC, {
      OIDC_PROVIDER_ID: 'keycloak',
      OIDC_PROVIDER_NAME: 'Hjørring Kommune Login',
    });
    expect(oidcConfig()?.providerName).toBe('Hjørring Kommune Login');
  });

  it('defaults PKCE on and allows opting out', () => {
    Object.assign(process.env, OIDC, { OIDC_PKCE: 'false' });
    expect(oidcConfig()?.pkce).toBe(false);
  });

  it('is disabled by the OIDC_ENABLED kill switch', () => {
    Object.assign(process.env, OIDC, { OIDC_ENABLED: 'false' });
    expect(oidcConfig()).toBeNull();
  });

  it('treats empty strings as unset (docker-compose passes ${VAR:-})', () => {
    Object.assign(process.env, OIDC, { OIDC_CLIENT_SECRET: '   ' });
    expect(oidcConfig()).toBeNull();
  });

  it('lower-cases the provider id rather than rejecting it', () => {
    Object.assign(process.env, OIDC, { OIDC_PROVIDER_ID: 'Keycloak' });
    expect(oidcConfig()).toMatchObject({ providerId: 'keycloak' });
  });

  it('disables OIDC — rather than throwing — on an unusable provider id', () => {
    spyOnWarn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.assign(process.env, OIDC, { OIDC_PROVIDER_ID: 'foo/bar' });

    // Throwing here would 500 every route, including email/password login.
    expect(oidcConfig()).toBeNull();
    expect(error).toHaveBeenCalled();
  });

  it('refuses to reuse a built-in social provider id', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.assign(process.env, OIDC, { OIDC_PROVIDER_ID: 'microsoft' });
    expect(oidcConfig()).toBeNull();
    expect(error).toHaveBeenCalled();
  });
});

describe('oidcConfig — deprecated AUTHENTIK_* fallback', () => {
  it('falls back to the legacy triple, pinning the provider id to "authentik"', () => {
    Object.assign(process.env, AUTHENTIK);
    expect(oidcConfig()).toEqual({
      providerId: 'authentik',
      providerName: 'Authentik',
      clientId: 'ak-id',
      clientSecret: 'ak-secret',
      discoveryUrl: AUTHENTIK.AUTHENTIK_DISCOVERY_URL,
      pkce: true,
    });
  });

  it('never mixes credential sets — a partial OIDC_* triple falls back wholesale', () => {
    Object.assign(process.env, AUTHENTIK, {
      OIDC_CLIENT_ID: 'oidc-id',
      OIDC_CLIENT_SECRET: 'oidc-secret',
      // no OIDC_DISCOVERY_URL
    });
    expect(oidcConfig()).toMatchObject({ clientId: 'ak-id', clientSecret: 'ak-secret' });
  });

  it('prefers a complete OIDC_* triple over the legacy one', () => {
    Object.assign(process.env, AUTHENTIK, OIDC);
    expect(oidcConfig()).toMatchObject({ clientId: 'oidc-id', providerId: 'oidc' });
  });

  it('lets an explicit OIDC_PROVIDER_ID win on the legacy path', () => {
    Object.assign(process.env, AUTHENTIK, { OIDC_PROVIDER_ID: 'keycloak' });
    expect(oidcConfig()).toMatchObject({ providerId: 'keycloak', providerName: 'Keycloak' });
  });

  it('honours NEXT_PUBLIC_AUTHENTIK_ENABLED as a kill switch on the legacy path', () => {
    Object.assign(process.env, AUTHENTIK, { NEXT_PUBLIC_AUTHENTIK_ENABLED: 'false' });
    expect(oidcConfig()).toBeNull();
  });

  it('ignores a stale NEXT_PUBLIC_AUTHENTIK_ENABLED once OIDC_* is configured', () => {
    Object.assign(process.env, OIDC, { NEXT_PUBLIC_AUTHENTIK_ENABLED: 'false' });
    expect(oidcConfig()).not.toBeNull();
  });
});

describe('enabledAuthProviders', () => {
  it('is empty when nothing is configured', () => {
    expect(enabledAuthProviders()).toEqual([]);
  });

  it('lists Microsoft before the OIDC provider', () => {
    Object.assign(process.env, MICROSOFT, OIDC, { OIDC_PROVIDER_NAME: 'Keycloak' });
    expect(enabledAuthProviders()).toEqual([
      { kind: 'social', id: 'microsoft', label: 'Microsoft' },
      { kind: 'oauth2', id: 'oidc', label: 'Keycloak' },
    ]);
  });

  it('never leaks client secrets — the result is sent to the browser', () => {
    Object.assign(process.env, MICROSOFT, OIDC);
    const serialized = JSON.stringify(enabledAuthProviders());
    expect(serialized).not.toContain('oidc-secret');
    expect(serialized).not.toContain('ms-secret');
  });
});

const spyOnWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

describe('warnDeprecatedAuthEnv', () => {
  let warn: ReturnType<typeof spyOnWarn>;

  beforeEach(() => {
    warn = spyOnWarn();
  });

  it('stays silent when only canonical vars are set', () => {
    Object.assign(process.env, OIDC, MICROSOFT);
    warnDeprecatedAuthEnv();
    expect(warn).not.toHaveBeenCalled();
  });

  it('names the deprecated vars in use', () => {
    Object.assign(process.env, AUTHENTIK, { NEXT_PUBLIC_MICROSOFT_ENABLED: 'false' });
    warnDeprecatedAuthEnv();
    expect(warn.mock.calls[0][0]).toContain('AUTHENTIK_CLIENT_ID');
    expect(warn.mock.calls[0][0]).toContain('NEXT_PUBLIC_MICROSOFT_ENABLED');
  });
});

describe('microsoftSingleTenant', () => {
  const GUID = '11111111-2222-3333-4444-555555555555';

  it('is true for one named tenant', () => {
    process.env = { ...process.env, ...MICROSOFT, MICROSOFT_TENANT_ID: GUID } as NodeJS.ProcessEnv;
    expect(microsoftSingleTenant()).toBe(true);
  });

  it.each(['', 'common', 'organizations', 'consumers', 'COMMON'])('is false for %j', (tenant) => {
    process.env = { ...process.env, ...MICROSOFT, MICROSOFT_TENANT_ID: tenant } as NodeJS.ProcessEnv;
    expect(microsoftSingleTenant()).toBe(false);
  });

  it('is false when Microsoft login is not configured at all', () => {
    process.env = { ...process.env, MICROSOFT_TENANT_ID: GUID } as NodeJS.ProcessEnv;
    expect(microsoftSingleTenant()).toBe(false);
  });
});

describe('singleTenantId', () => {
  const GUID = '11111111-2222-3333-4444-555555555555';
  const fresh = async () => {
    vi.resetModules();
    return import('./providers');
  };

  it('is the trimmed, lower-cased GUID; null for anything else, silently for blank and the multi-tenant authorities', async () => {
    const { singleTenantId } = await fresh();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.MICROSOFT_TENANT_ID = ` ${GUID.toUpperCase()} `;
    expect(singleTenantId()).toBe(GUID);
    for (const alias of ['', 'common', 'ORGANIZATIONS', 'consumers']) expect(singleTenantId(alias), alias).toBeNull();
    delete process.env.MICROSOFT_TENANT_ID;
    expect(singleTenantId()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    for (const tenant of ['kommune.onmicrosoft.com', 'tenant-1']) expect(singleTenantId(tenant), tenant).toBeNull();
    expect(warn).toHaveBeenCalledOnce(); // once per process, content-free
    expect(JSON.stringify(warn.mock.calls)).toContain('microsoft_tenant_not_guid');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/kommune|tenant-1/);
  });
});

describe('providers from AUTH_CONFIG_FILE', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'providers-'));
    process.env.BETTER_AUTH_URL = 'https://referat.example';
    spyOnWarn();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    resetAuthConfigCache();
  });
  function config(content: unknown) {
    const file = path.join(dir, 'auth.json');
    writeFileSync(file, JSON.stringify(content));
    process.env.AUTH_CONFIG_FILE = file;
    resetAuthConfigCache();
  }
  const FKA = { type: 'oidc', id: 'fka', label: 'FKA Log ind', clientId: 'a', clientSecret: 'b', discoveryUrl: 'https://fka.example/.well-known/openid-configuration' };
  const HJORRING = { type: 'oidc', id: 'authentik', clientId: 'c', clientSecret: 'd', discoveryUrl: 'https://ak.example/o/app/.well-known/openid-configuration', scopes: ['openid', 'groups'], pkce: false };
  const TENANT = '11111111-2222-3333-4444-555555555555';
  const ENTRA = { type: 'entra', clientId: 'e', clientSecret: 'f', tenantId: TENANT };
  const SAML = { type: 'saml', id: 'os2faktor', label: 'OS2faktor', entryPoint: 'https://idp.example/sso', idpEntityId: 'https://idp.example', cert: 'MIIC' };

  it('lists Entra, the OIDC providers, then SAML, with their labels and no secret; SAML only with BETTER_AUTH_URL', () => {
    config({ providers: [FKA, HJORRING, SAML, { ...ENTRA, label: 'Entra' }], roles: { appRoleMap: { admin: 'admin' } } });
    expect(enabledAuthProviders()).toEqual([
      { kind: 'social', id: 'microsoft', label: 'Entra' },
      { kind: 'oauth2', id: 'fka', label: 'FKA Log ind' },
      { kind: 'oauth2', id: 'authentik', label: 'Authentik' },
      { kind: 'sso', id: 'os2faktor', label: 'OS2faktor' },
    ]);
    expect(JSON.stringify(enabledAuthProviders())).not.toMatch(/"[bdf]"|MIIC/);
    expect(oidcProviders()[1]).toMatchObject({ providerId: 'authentik', scopes: ['openid', 'groups'], pkce: false, claims: {} });
    expect(samlProviders().map((p) => p.id)).toEqual(['os2faktor']);
    expect(authRolesConfig().state).toBe('ok');
    delete process.env.BETTER_AUTH_URL;
    expect(enabledAuthProviders().map((p) => p.id)).toEqual(['microsoft', 'fka', 'authentik']);
  });

  it('a configured file REPLACES the legacy variables, even a broken file, and says so naming the variables only', () => {
    const warn = spyOnWarn();
    Object.assign(process.env, OIDC, MICROSOFT);
    config({ providers: [SAML] });
    expect(enabledAuthProviders().map((p) => p.id)).toEqual(['os2faktor']);
    warnDeprecatedAuthEnv();
    expect(warn.mock.calls.flat().join(' ')).toMatch(/AUTH_CONFIG_FILE is set.*OIDC_CLIENT_ID/);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('oidc-secret');
    process.env.AUTH_CONFIG_FILE = path.join(dir, 'does-not-exist.json');
    expect(enabledAuthProviders()).toEqual([]);
    expect(microsoftConfig()).toBeNull();
  });

  it('exposes the claim names per provider for the login hook; none for the legacy variables', () => {
    config({ providers: [{ ...FKA, claims: { email: 'mail' }, rolesClaim: 'roles' }, { ...ENTRA, rolesClaim: 'roles' }] });
    expect(providerClaimSpecs('fka')).toEqual({ claims: { email: 'mail' }, rolesClaim: { name: 'roles', format: 'array', separator: ',' }, groupsClaim: undefined });
    expect(providerClaimSpecs('microsoft')).toMatchObject({ claims: {} });
    expect(providerClaimSpecs('nobody')).toBeNull();
    delete process.env.AUTH_CONFIG_FILE;
    Object.assign(process.env, OIDC);
    expect(providerClaimSpecs('oidc')).toBeNull();
    expect(oidcProviders()).toEqual([expect.objectContaining({ providerId: 'oidc', scopes: ['openid', 'profile', 'email'] })]);
  });

  it('takes Entra (tenant, scopes, prompt) from the file, else MICROSOFT_TENANT_ID', () => {
    process.env.MICROSOFT_TENANT_ID = 'env-tenant';
    expect(microsoftTenantId()).toBe('env-tenant');
    config({ providers: [{ ...ENTRA, scopes: ['GroupMember.Read.All'], prompt: 'login' }] });
    expect(microsoftTenantId()).toBe(TENANT);
    expect(microsoftConfig()).toEqual({ clientId: 'e', clientSecret: 'f', tenantId: TENANT, scopes: ['GroupMember.Read.All'], prompt: 'login' });
    config({ providers: [FKA] });
    expect(microsoftTenantId()).toBeUndefined();
  });
});
