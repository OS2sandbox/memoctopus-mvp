// A real SAML login against the real better-auth sso plugin, with an in-memory database
// and a signing stand-in IdP (src/test/saml-idp.ts), plus the attacks saml-guard.ts refuses.
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { sso } from '@better-auth/sso';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSamlResponse, generateIdpKeys, opensslAvailable, parseAuthnRequestUrl, type IdpKeys, type ResponseOptions } from '@/test/saml-idp';
import { SSO_DISABLED_PATHS, ssoPluginOptions } from './saml';
import { samlBeforeHook } from './saml-guard';
import type { SamlFileProvider } from './providers';

const BASE = 'http://localhost:3004';
const AUTH = `${BASE}/api/auth`;
const IDP = 'https://idp.example/metadata';
const ACS = `${AUTH}/sso/saml2/sp/acs/kommune`;
const SP_ENTITY = `${AUTH}/sso/saml2/sp/metadata?providerId=kommune`;
const SHA1 = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';

const hasSession = (res: Response) => /session_token=[^;\s]/.test(res.headers.get('set-cookie') ?? '');

describe.skipIf(!opensslAvailable())('SAML login through the sso plugin', () => {
  let keys: IdpKeys;
  let otherKeys: IdpKeys;
  const onLogin = vi.fn();
  let db: Record<string, Array<Record<string, unknown>>>;
  let auth: ReturnType<typeof makeAuth>;

  const provider = (over: Partial<SamlFileProvider> = {}): SamlFileProvider =>
    ({
      type: 'saml', id: 'kommune', label: 'Kommunen', enabled: true,
      entryPoint: 'https://idp.example/sso', idpEntityId: IDP, cert: keys.cert, authnRequestsSigned: false,
      claims: { email: 'mail', name: 'displayName', userId: 'uid', upn: 'upn' },
      rolesClaim: { name: 'roles', format: 'array', separator: ',' },
      groupsClaim: { name: 'groups', format: 'delimited', separator: ';' },
      ...over,
    }) as SamlFileProvider;

  function makeAuth(p: SamlFileProvider = provider()) {
    return betterAuth({
      baseURL: BASE,
      secret: 'x'.repeat(40),
      database: memoryAdapter(db),
      disabledPaths: SSO_DISABLED_PATHS,
      // better-auth switches the origin / CSRF check off under NODE_ENV=test; this test is about it.
      advanced: { disableOriginCheck: false },
      hooks: { before: samlBeforeHook([p], { base: AUTH }) },
      plugins: [sso(ssoPluginOptions([p], onLogin, AUTH)!)],
    });
  }

  beforeAll(() => {
    keys = generateIdpKeys('idp');
    otherKeys = generateIdpKeys('attacker');
  });
  beforeEach(() => {
    onLogin.mockReset().mockResolvedValue(undefined);
    db = { user: [], session: [], account: [], verification: [], ssoProvider: [] };
    auth = makeAuth();
  });

  const post = (path: string, body: unknown) =>
    auth.handler(new Request(`${AUTH}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) }));

  /** SP-initiated: the AuthnRequest the app sends the browser off with. */
  async function startLogin(): Promise<{ id: string; relayState: string | null }> {
    const res = await post('/sign-in/sso', { providerId: 'kommune', callbackURL: '/dashboard' });
    expect(res.status).toBe(200);
    return parseAuthnRequestUrl(((await res.json()) as { url: string }).url);
  }

  /** What the browser does at the end: an auto-submitted form POST from the IdP's origin. */
  const acs = (SAMLResponse: string, RelayState: string | null, cookie?: string) =>
    auth.handler(
      new Request(ACS, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://idp.example', ...(cookie ? { cookie } : {}) },
        body: new URLSearchParams({ SAMLResponse, ...(RelayState ? { RelayState } : {}) }).toString(),
      }),
    );

  const attrs = { uid: 'ola01', mail: 'Ola@Kommune.dk', displayName: 'Ola Olsen', upn: 'ola01@kommune.dk', roles: ['Administrator', 'Logleser'], groups: 'g-borger;g-skole' };
  const { uid: _uid, ...withoutUid } = attrs;
  const response = (over: Partial<ResponseOptions> = {}) =>
    buildSamlResponse({ issuer: IDP, acsUrl: ACS, audience: SP_ENTITY, nameId: 'ola01', attributes: attrs, keys, ...over });
  /** A fresh SP-initiated login answered with `over`; true when it created a session. */
  async function loginWith(over: Partial<ResponseOptions> = {}): Promise<boolean> {
    const req = await startLogin();
    return hasSession(await acs(response({ inResponseTo: req.id, ...over }), req.relayState));
  }

  it('logs a person in, delivers the attributes to the callback, and runs it again on every login', async () => {
    const req = await startLogin();
    const res = await acs(response({ inResponseTo: req.id }), req.relayState);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/dashboard');
    expect(hasSession(res)).toBe(true);
    expect(db.account).toEqual([expect.objectContaining({ providerId: 'kommune', accountId: 'ola01' })]);
    expect(onLogin).toHaveBeenCalledWith(db.user[0].id, 'kommune', expect.objectContaining({
      id: 'ola01', email: 'ola@kommune.dk', name: 'Ola Olsen', upn: 'ola01@kommune.dk', emailVerified: false,
      roles: ['Administrator', 'Logleser'], groups: 'g-borger;g-skole',
    }));
    // The second login brings the NEW roles; a lone value arrives as a bare string.
    expect(await loginWith({ attributes: { ...attrs, roles: ['Logleser'] } })).toBe(true);
    expect(db.user).toHaveLength(1);
    expect(onLogin.mock.calls[1][2].roles).toBe('Logleser');
  });

  it('accepts the cross-site POST of the IdP on the ACS path only', async () => {
    const cookie = 'better-auth.session_token=abc.def';
    expect((await acs(response(), null, cookie)).status).not.toBe(403);
    const signOut = await auth.handler(
      new Request(`${AUTH}/sign-out`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie }, body: '{}' }),
    );
    expect(signOut.status).toBe(403);
  });

  it.each<[string, Partial<ResponseOptions> | (() => Partial<ResponseOptions>)]>([
    ['an unsigned assertion', { sign: 'none' }],
    ['a key the IdP metadata does not carry', () => ({ keys: otherKeys })],
    ['an audience of another service provider', { audience: 'https://other-sp.example/meta' }],
    ['a recipient of another service provider', { acsUrl: 'https://other-sp.example/acs' }],
    ['no Recipient', { recipient: null }],
    ['a request this app never made', { inResponseTo: '_never-issued' }],
    ['an unsolicited response (allowIdpInitiated off)', { inResponseTo: undefined }],
    ['a response signed as a whole without Destination', { sign: 'message', destination: null }],
    ['a wrong Destination', { sign: 'both', destination: 'https://other-sp.example/acs' }],
    ['a DOCTYPE/ENTITY declaration', { prelude: '<!DOCTYPE r [<!ENTITY x "y">]>' }],
    ['a lower-case doctype', { prelude: '<!doctype r>' }],
    ['a NotBefore a few seconds ahead (no clock tolerance)', () => ({ notBefore: new Date(Date.now() + 5_000), notOnOrAfter: new Date(Date.now() + 300_000) })],
    ['an expired assertion', () => ({ notBefore: new Date(Date.now() - 3_700_000), notOnOrAfter: new Date(Date.now() - 3_600_000) })],
    ['a SHA-1 signature', { signatureAlgorithm: SHA1 }],
    ['no userId attribute (the plugin would key the account by the NameID)', { attributes: withoutUid }],
    ['an empty userId attribute', { attributes: { ...attrs, uid: '' } }],
    ['two userId values', { attributes: { ...attrs, uid: ['ola01', 'ola02'] } }],
  ])('refuses %s: no session, no user, no callback', async (_n, over) => {
    expect(await loginWith(typeof over === 'function' ? over() : over)).toBe(false);
    expect(db.user).toHaveLength(0);
    expect(onLogin).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<SamlFileProvider>, Partial<ResponseOptions>]>([
    ['a one-element userId list', {}, { attributes: { ...attrs, uid: ['ola01'] } }],
    ['a message-signed response with its Destination', {}, { sign: 'message' }],
    ['an assertion-signed response without Destination', {}, { sign: 'assertion', destination: null }],
    ['the NameID as key when no userId is configured', { claims: { email: 'mail', name: 'displayName' } }, { attributes: withoutUid }],
    ['SHA-1 with allowDeprecatedAlgorithms', { allowDeprecatedAlgorithms: true }, { signatureAlgorithm: SHA1 }],
    ['an unsolicited response with allowIdpInitiated', { allowIdpInitiated: true }, { inResponseTo: undefined }],
  ])('accepts %s', async (_n, p, over) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    auth = makeAuth(provider(p));
    expect(await loginWith(over)).toBe(true);
  });

  it('refuses an assertion whose roles were edited after it was signed', async () => {
    const req = await startLogin();
    const xml = Buffer.from(response({ inResponseTo: req.id }), 'base64').toString('utf8');
    const tampered = Buffer.from(xml.replace('Logleser', 'Superadmin'), 'utf8').toString('base64');
    expect(hasSession(await acs(tampered, req.relayState))).toBe(false);
    expect(onLogin).not.toHaveBeenCalled();
  });

  it('uses a request id once: neither a replay nor a second response to the same request logs in', async () => {
    const req = await startLogin();
    const first = response({ inResponseTo: req.id, assertionId: '_a1' });
    expect(hasSession(await acs(first, req.relayState))).toBe(true);
    expect(hasSession(await acs(first, req.relayState))).toBe(false);
    expect(hasSession(await acs(response({ inResponseTo: req.id, assertionId: '_a2' }), req.relayState))).toBe(false);
    expect(onLogin).toHaveBeenCalledTimes(1);
  });

  it('counts only the SIGNED assertion-level InResponseTo, and a refusal does not consume the request', async () => {
    const req = await startLogin();
    expect(hasSession(await acs(response({ inResponseTo: req.id, inResponseToLevel: 'response' }), req.relayState))).toBe(false);
    expect(hasSession(await acs(response({ inResponseTo: req.id, inResponseToLevel: 'assertion' }), req.relayState))).toBe(true);
  });

  it('applies the same checks to a JSON-bodied POST', async () => {
    const req = await startLogin();
    const foreign = response({ inResponseTo: req.id, audience: 'https://other-sp.example/meta' });
    const res = await auth.handler(
      new Request(ACS, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://idp.example' }, body: JSON.stringify({ SAMLResponse: foreign, RelayState: req.relayState }) }),
    );
    expect(hasSession(res)).toBe(false);
    expect(onLogin).not.toHaveBeenCalled();
  });

  it('accepts a certificate rollover list: either key verifies, a third does not', async () => {
    auth = makeAuth(provider({ cert: [otherKeys.cert, keys.cert] }));
    expect(await loginWith()).toBe(true);
    expect(await loginWith({ keys: otherKeys, assertionId: '_other' })).toBe(true);
    expect(await loginWith({ keys: generateIdpKeys('third'), assertionId: '_third' })).toBe(false);
  });

  it('trusts IdP metadata only for the signing certificate it carries', async () => {
    const metadata = (cert?: string) =>
      `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP}"><IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
      (cert ? `<KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>${cert.replace(/-----[A-Z ]+-----|\s+/g, '')}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>` : '') +
      `<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso"/></IDPSSODescriptor></EntityDescriptor>`;
    const withMetadata = (xml: string) => provider({ entryPoint: undefined, idpEntityId: undefined, cert: undefined, idpMetadata: xml });
    auth = makeAuth(withMetadata(metadata(keys.cert)));
    expect(await loginWith()).toBe(true);
    auth = makeAuth(withMetadata(metadata()));
    expect(await loginWith({ assertionId: '_nocert' })).toBe(false);
  });

  it('refuses an oversized response without parsing it', async () => {
    const req = await startLogin();
    const huge = Buffer.from('<a>' + 'x'.repeat(300_000) + '</a>').toString('base64');
    expect(hasSession(await acs(huge, req.relayState))).toBe(false);
  });

  it('answers 404 for an unknown provider id and for the provider-management endpoints', async () => {
    expect((await post('/sign-in/sso', { providerId: 'nobody', callbackURL: '/dashboard' })).status).toBe(404);
    const acsUnknown = await auth.handler(
      new Request(`${AUTH}/sso/saml2/sp/acs/nobody`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://idp.example' }, body: new URLSearchParams({ SAMLResponse: response() }).toString() }),
    );
    expect(acsUnknown.status).toBe(404);
    for (const path of SSO_DISABLED_PATHS) expect((await post(path, {})).status, path).toBe(404);
  });

  it('publishes SP metadata with the ACS URL and entity id the IdP must be given', async () => {
    const xml = await (await auth.handler(new Request(`${AUTH}/sso/saml2/sp/metadata?providerId=kommune`))).text();
    expect(xml).toContain(SP_ENTITY.replaceAll('&', '&amp;'));
    expect(xml).toContain(ACS);
  });
});
