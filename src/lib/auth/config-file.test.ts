import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { roleMapsFor } from '@/lib/authz/claims-roles';
import { authConfigFilePath, loadAuthConfig, resetAuthConfigCache } from './config-file';

let dir: string;
let warn: ReturnType<typeof vi.spyOn>;

function writeConfig(content: unknown, name = 'auth.json'): string {
  const file = path.join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  vi.stubEnv('AUTH_CONFIG_FILE', file);
  resetAuthConfigCache();
  return file;
}
const warned = () => JSON.stringify(warn.mock.calls);
const ids = (content: unknown) => {
  writeConfig(content);
  return loadAuthConfig().providers.map((p) => p.id);
};
const rolesOf = (content: unknown) => {
  writeConfig(content);
  return loadAuthConfig().roles;
};

const TENANT = '11111111-2222-3333-4444-555555555555';
const OIDC = { type: 'oidc', id: 'fka', label: 'FKA', clientId: 'cid', clientSecret: 'csecret', discoveryUrl: 'https://idp.example/.well-known/openid-configuration' };
const SAML = { type: 'saml', id: 'kommune', entryPoint: 'https://idp.example/sso', idpEntityId: 'https://idp.example', cert: 'MIIC' };
const ENTRA = { type: 'entra', clientId: 'a', clientSecret: 'top-secret-b', tenantId: TENANT };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'auth-config-'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubEnv('AUTH_CONFIG_FILE', '');
  resetAuthConfigCache();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetAuthConfigCache();
});

describe('providers', () => {
  it('is not configured without the variable (blank counts as unset)', () => {
    vi.stubEnv('AUTH_CONFIG_FILE', '   ');
    expect(authConfigFilePath()).toBeUndefined();
    expect(loadAuthConfig()).toMatchObject({ configured: false, providers: [], roles: { state: 'unset' }, catalogueState: 'absent' });
  });

  it('loads providers with defaults, a lower-cased id, and ${ENV} expanded without echoing the secret', () => {
    vi.stubEnv('FKA_SECRET', 'from-the-environment');
    writeConfig({ providers: [{ ...OIDC, id: 'Keycloak', clientSecret: '${FKA_SECRET}' }] });
    expect(loadAuthConfig().providers).toEqual([
      expect.objectContaining({ type: 'oidc', id: 'keycloak', scopes: ['openid', 'profile', 'email'], pkce: true, clientSecret: 'from-the-environment' }),
    ]);
    expect(warned()).not.toContain('from-the-environment');
  });

  it('skips a provider that references an unset or blank variable, naming only the variable', () => {
    vi.stubEnv('BLANK_ONE', '  ');
    expect(ids({ providers: [{ ...OIDC, clientSecret: '${NOT_SET_ANYWHERE}' }, { ...OIDC, id: 'b', clientSecret: '${BLANK_ONE}' }, { ...OIDC, id: 'other' }] })).toEqual(['other']);
    expect(warned()).toContain('NOT_SET_ANYWHERE');
  });

  it('fail-soft per provider: an invalid one is skipped with a content-free warning, the others stay', () => {
    expect(ids({
      providers: [
        { ...OIDC, id: 'Bad Id!' }, { ...OIDC, id: 'noendpoints', discoveryUrl: undefined },
        { type: 'oidc', id: 'typo', clientId: 'x', clientSecret: 'topsecret-value', discoveryUrl: 'https://x.example/d', rolesClam: 'roles' },
        { type: 'ldap', id: 'x' }, OIDC, { ...OIDC, label: 'duplicate id' }, { ...OIDC, id: 'off', enabled: false },
        { type: 'oidc', id: 'ep', clientId: 'a', clientSecret: 'b', authorizationUrl: 'https://i/auth', tokenUrl: 'https://i/token' },
        { ...OIDC, id: 'p', prompt: 'login', maxAge: 0 }, { ...OIDC, id: 'bad1', prompt: 'none' }, { ...OIDC, id: 'bad2', maxAge: -1 },
        { ...OIDC, id: 'lists', rolesClaim: 'roles', groupsClaim: { name: 'memberOf', format: 'delimited', separator: ';' } },
        { ...OIDC, id: 'badlist', rolesClaim: { name: 'r', format: 'csv' } },
      ],
    })).toEqual(['fka', 'ep', 'p', 'lists']);
    const out = warned();
    expect(out).toContain('providers[0]');
    expect(out).toContain('providers[2]');
    expect(out).not.toContain('topsecret-value');
    expect(out).not.toContain('Bad Id!');
    expect(loadAuthConfig().providers[3]).toMatchObject({
      rolesClaim: { name: 'roles', format: 'array', separator: ',' },
      groupsClaim: { name: 'memberOf', format: 'delimited', separator: ';' },
    });
  });

  it.each(['credential', 'password', 'unknown', 'microsoft'])('refuses the reserved provider id %s', (id) => {
    expect(ids({ providers: [{ ...OIDC, id }, { ...SAML, id }] })).toEqual([]);
  });

  it.each(['email', 'mail', 'upn', 'preferred_username', 'name', 'email_verified', ' UPN '])(
    'refuses an oidc provider whose claims.userId is the mutable attribute %j',
    (userId) => expect(ids({ providers: [{ ...OIDC, claims: { userId } }, { ...OIDC, id: 'ok', claims: { userId: 'oid' } }] })).toEqual(['ok']),
  );

  it('entra is the built-in "microsoft" provider with ONE tenant GUID (lower-cased)', () => {
    writeConfig({ providers: [{ ...ENTRA, tenantId: TENANT.toUpperCase() }, ENTRA] });
    expect(loadAuthConfig().providers).toEqual([expect.objectContaining({ type: 'entra', id: 'microsoft', tenantId: TENANT })]);
  });

  it.each([['missing', undefined], ['common', 'common'], ['organizations', 'organizations'], ['consumers', 'consumers'], ['a name', 'contoso.onmicrosoft.com']])(
    'skips an entra provider whose tenant is %s, with a content-free warning',
    (_n, tenantId) => {
      expect(ids({ providers: [{ ...ENTRA, tenantId }, { ...OIDC, id: 'other' }] })).toEqual(['other']);
      expect(warned()).toContain('providers[0]');
      expect(warned()).not.toContain('top-secret-b');
    },
  );

  it('reads the file once per process: a later edit needs a restart', () => {
    const file = writeConfig({ providers: [OIDC] });
    expect(loadAuthConfig().providers).toHaveLength(1);
    writeFileSync(file, JSON.stringify({ providers: [] }));
    expect(loadAuthConfig().providers).toHaveLength(1);
    resetAuthConfigCache();
    expect(loadAuthConfig().providers).toHaveLength(0);
  });
});

describe('saml providers', () => {
  it('needs metadata or entryPoint + entity id + cert, one cert or a rollover list, and a key for signed requests; strict by default', () => {
    expect(ids({
      providers: [
        SAML, { type: 'saml', id: 'half', entryPoint: 'https://idp.example/sso' },
        { ...SAML, id: 'list', cert: ['MIIC1', 'MIIC2'] }, { ...SAML, id: 'num', cert: 7 }, { ...SAML, id: 'signed', authnRequestsSigned: true },
        // wantAssertionsSigned is gone (unsigned is always refused) and there is no `audience` option (spEntityId is the knob).
        { ...SAML, id: 'want', wantAssertionsSigned: false }, { ...SAML, id: 'aud', audience: 'urn:x' }, { ...SAML, id: 'sp', spEntityId: 'urn:x' },
        { ...SAML, id: 'weak', allowIdpInitiated: true, allowDeprecatedAlgorithms: true },
      ],
    })).toEqual(['kommune', 'list', 'sp', 'weak']);
    expect(loadAuthConfig().providers[0]).toMatchObject({ allowIdpInitiated: false, allowDeprecatedAlgorithms: false, authnRequestsSigned: false });
    expect(warned()).toContain('allowIdpInitiated is on');
    expect(warned()).toContain('allowDeprecatedAlgorithms is on');
  });

  it.each([
    ['Mail', 'claims.userId is the same attribute as claims.email'],
    ['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'usually a mutable name or address'],
    ['urn:oid:0.9.2342.19200300.100.1.3:mail', 'usually a mutable name or address'],
    ['http://schemas.microsoft.com/identity/claims/objectidentifier', null],
  ])('warns (never skips) when the SAML userId attribute %s is mutable', (userId, message) => {
    expect(ids({ providers: [{ ...SAML, claims: { userId, email: 'mail' } }] })).toEqual(['kommune']);
    expect(warned()).toMatch(message ?? /^(?!.*claims\.userId)/);
  });

  it('reads the metadata file once; skips the provider when it is unreadable or has an http endpoint', () => {
    const file = (name: string, location: string) => {
      writeFileSync(path.join(dir, name), `<EntityDescriptor><SingleSignOnService Binding="x" Location="${location}"/></EntityDescriptor>`);
      return path.join(dir, name);
    };
    const good = file('good.xml', 'https://idp.example/sso?a=1&amp;b=2');
    expect(ids({
      providers: [
        { type: 'saml', id: 'bad', idpMetadataFile: file('bad.xml', 'http://idp.example/sso') }, { type: 'saml', id: 'good', idpMetadataFile: good },
        { type: 'saml', id: 'gone', idpMetadataFile: path.join(dir, 'missing.xml') }, { type: 'saml', id: 'inline', idpMetadataXml: '<EntityDescriptor/>' },
      ],
    })).toEqual(['good', 'inline']);
    expect(loadAuthConfig().providers[1]).toMatchObject({ idpMetadata: '<EntityDescriptor/>' });
  });
});

describe('IdP URL hygiene', () => {
  it('refuses every non-https IdP URL, except http on a loopback host outside production', () => {
    expect(ids({
      providers: [
        { ...OIDC, id: 'plain', discoveryUrl: 'http://idp.example/d' }, { ...OIDC, id: 'issuer', issuer: 'http://idp.example' },
        { ...OIDC, id: 'ftp', discoveryUrl: 'ftp://idp.example/d' }, { ...OIDC, id: 'ui', userInfoUrl: 'http://i/ui' },
        { ...OIDC, id: 'ep', discoveryUrl: undefined, authorizationUrl: 'https://i/a', tokenUrl: 'http://i/t' },
        { ...SAML, id: 'saml-http', entryPoint: 'http://idp.example/sso' },
        { ...OIDC, id: 'local', discoveryUrl: 'http://localhost:8080/d' }, { ...OIDC, id: 'loop', discoveryUrl: 'http://127.0.0.1:8080/d' },
      ],
    })).toEqual(['local', 'loop']);
  });

  it('in production loopback http is refused too, and an oidc/saml (not entra) provider needs BETTER_AUTH_URL to be an https URL', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('BETTER_AUTH_URL', 'https://referat.kommune.dk');
    expect(ids({ providers: [{ ...OIDC, id: 'local', discoveryUrl: 'http://localhost:8080/d' }, OIDC] })).toEqual(['fka']);
    for (const base of ['', 'http://referat.kommune.dk', 'not a url', 'https://referat.kommune.dk/?x=1']) {
      vi.stubEnv('BETTER_AUTH_URL', base);
      expect(ids({ providers: [OIDC, SAML, ENTRA] }), base).toEqual(['microsoft']);
    }
    expect(warned()).toContain('BETTER_AUTH_URL');
  });
});

describe('ACCESS_SOURCE=claims', () => {
  beforeEach(() => vi.stubEnv('ACCESS_SOURCE', 'claims'));

  it.each([
    'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration',
    'https://login.microsoftonline.com/organizations/v2.0/.well-known/openid-configuration',
    'https://login.microsoftonline.com/consumers/v2.0/.well-known/openid-configuration',
    'https://login.microsoftonline.com/Common/',
  ])('refuses an oidc provider on a multi-tenant authority: %s', (discoveryUrl) => {
    const issuer = { ...OIDC, id: 'issuer', discoveryUrl: undefined, issuer: 'https://login.microsoftonline.com/organizations/v2.0', authorizationUrl: 'https://a/a', tokenUrl: 'https://a/t' };
    expect(ids({ providers: [{ ...OIDC, discoveryUrl }, issuer] })).toEqual([]);
    expect(warned()).toContain('multi-tenant authority');
  });

  it('accepts the tenant-specific authority (any authority outside claims mode), and refuses explicit endpoints without a discoveryUrl or issuer', () => {
    vi.stubEnv('ACCESS_SOURCE', 'local');
    expect(ids({ providers: [{ ...OIDC, discoveryUrl: 'https://login.microsoftonline.com/common/v2.0/.well-known/openid-configuration' }] })).toEqual(['fka']);
    vi.stubEnv('ACCESS_SOURCE', 'claims');
    const ep = { type: 'oidc', clientId: 'a', clientSecret: 'b', authorizationUrl: 'https://i/auth', tokenUrl: 'https://i/token' };
    expect(ids({
      providers: [{ ...OIDC, discoveryUrl: `https://login.microsoftonline.com/${TENANT}/v2.0/.well-known/openid-configuration` }, { ...ep, id: 'ep' }, { ...ep, id: 'ep2', issuer: 'https://i' }],
    })).toEqual(['fka', 'ep2']);
  });

});

describe('roles (fail CLOSED)', () => {
  it('maps claim values to roles; global:false disables an entry; an absent section is "unset"', () => {
    const roles = rolesOf({ providers: [OIDC], roles: { appRoleMap: { admin: 'admin', su: { role: 'bygger' }, off: { role: 'admin', global: false } }, groupRoleMap: { 'g-1': 'bruger' } } });
    if (roles.state !== 'ok') throw new Error('expected ok');
    expect([...roles.appRoleMap]).toEqual([['admin', { role: 'admin', global: true }], ['su', { role: 'bygger', global: true }]]);
    expect([...roles.groupRoleMap.keys()]).toEqual(['g-1']);
    expect(rolesOf({ providers: [OIDC] })).toEqual({ state: 'unset' });
  });

  it.each([
    ['an unknown role key', { appRoleMap: { x: 'tt-god' } }],
    ['a misspelt section key', { appRolMap: { x: 'admin' } }],
    ['a map that is not an object', { appRoleMap: ['admin'] }],
    ['an entry with extra keys', { appRoleMap: { x: { role: 'admin', scope: 'u' } } }],
    ['a bad byProvider id', { byProvider: { 'Bad Id!': { appRoleMap: {} } } }],
    ['a bad byProvider entry', { byProvider: { fka: { appRoleMap: { a: 'tt-god' } } } }],
    ['a value that references an unset variable', { appRoleMap: { admin: '${NOT_SET_ANYWHERE}' } }],
  ])('is invalid for %s: nobody gets a role, the providers still work', (_name, roles) => {
    expect(rolesOf({ providers: [OIDC], roles })).toEqual({ state: 'invalid' });
    expect(loadAuthConfig().providers).toHaveLength(1);
  });

  it.each([
    ['an unknown top-level key (a misspelt "roles" must not mean "no mapping")', { providers: [OIDC], rolez: {}, roles: { appRoleMap: { a: 'admin' } } }],
    ['a non-JSON file', '{ not json'],
    ['a top-level array', '[]'],
  ])('is invalid for %s', (_n, content) => {
    expect(rolesOf(content)).toEqual({ state: 'invalid' });
  });

  it('is invalid, with no providers, for a missing file', () => {
    vi.stubEnv('AUTH_CONFIG_FILE', path.join(dir, 'nope.json'));
    expect(loadAuthConfig()).toMatchObject({ configured: true, providers: [], roles: { state: 'invalid' }, catalogueState: 'invalid' });
  });

  it('never logs a claim value (a role map key), and never expands one', () => {
    rolesOf({ providers: [OIDC], roles: { appRoleMap: { 'Referat-Secret-Role': 'superadmin' }, byProvider: { fka: { groupRoleMap: { 'G-Hemmelig': 'nope' } } } } });
    expect(warned()).toContain('appRoleMap');
    expect(warned()).not.toMatch(/Referat-Secret-Role|G-Hemmelig/);
    const roles = rolesOf({ roles: { appRoleMap: { '${NOT_SET_ANYWHERE}': 'admin' } } });
    expect(roles.state === 'ok' && [...roles.appRoleMap.keys()]).toEqual(['${NOT_SET_ANYWHERE}']);
  });

  it('byProvider carries the maps per provider; one for an unknown provider is kept but unused (warned)', () => {
    const roles = rolesOf({
      providers: [OIDC, { ...OIDC, id: 'b' }],
      roles: { appRoleMap: { g: 'bruger' }, byProvider: { fka: { appRoleMap: { admin: 'admin' }, groupRoleMap: { x: 'admin' } }, nobody: { appRoleMap: { a: 'bruger' } } } },
    });
    if (roles.state !== 'ok') throw new Error('expected ok');
    expect(roles.providerCount).toBe(2);
    expect([...roles.byProvider.get('fka')!.groupRoleMap.keys()]).toEqual(['x']);
    expect(roles.byProvider.has('b')).toBe(false);
    expect(warned()).toContain('not configured');
    expect(warned()).toContain('apply to a single provider only');
  });

  it('the global maps follow the entries LISTED: a skipped or disabled provider does not hand them to the other one', () => {
    for (const other of [{ type: 'oidc', id: 'a' }, { ...OIDC, id: 'a', enabled: false }]) {
      const roles = rolesOf({ providers: [other, { ...OIDC, id: 'b' }], roles: { appRoleMap: { admin: 'admin' } } });
      expect(loadAuthConfig().providers.map((p) => p.id)).toEqual(['b']);
      if (roles.state !== 'ok') throw new Error('expected ok');
      expect(roleMapsFor(roles, 'b')).toBeNull();
    }
    const single = rolesOf({ providers: [OIDC], roles: { appRoleMap: { admin: 'admin' } } });
    if (single.state !== 'ok') throw new Error('expected ok');
    expect([...(roleMapsFor(single, 'fka')?.appRoleMap.keys() ?? [])]).toEqual(['admin']);
  });
});

describe('catalogue', () => {
  it('keeps valid entries (first duplicate wins) with their providers list', () => {
    writeConfig({
      catalogue: [
        { kind: 'role', identifier: 'r1', name: 'Rolle 1', providers: ['a', 'B'] },
        { kind: 'role', identifier: 'r1', name: 'dup' },
        { kind: 'group', identifier: 'r1', name: 'Same id, other kind' },
      ],
    });
    expect(loadAuthConfig()).toMatchObject({
      catalogueState: 'ok',
      catalogue: [{ kind: 'role', identifier: 'r1', name: 'Rolle 1', providers: ['a', 'b'] }, { kind: 'group', identifier: 'r1', name: 'Same id, other kind' }],
    });
  });

  it.each([
    ['absent', { providers: [OIDC] }],
    ['ok', { catalogue: [] }],
    ['invalid', { catalogue: [{ kind: 'role', identifier: '${NOT_SET_ANYWHERE}', name: 'R' }] }],
    ['invalid', { catalogue: [{ kind: 'role', identifier: 'r', name: 'R', providers: [] }] }],
    ['invalid', '{ not json'],
  ])('reports its state as %s', (state, content) => {
    writeConfig(content);
    expect(loadAuthConfig().catalogueState).toBe(state);
  });

  it('an invalid catalogue is dropped as a whole, without touching roles or providers', () => {
    writeConfig({ providers: [OIDC], roles: { appRoleMap: { a: 'admin' } }, catalogue: [{ kind: 'team', identifier: 'x', name: 'y' }] });
    expect(loadAuthConfig()).toMatchObject({ catalogue: [], catalogueState: 'invalid', roles: { state: 'ok' }, providers: [expect.anything()] });
  });
});
