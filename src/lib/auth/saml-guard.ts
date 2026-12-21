// Checks on a SAML response that the better-auth sso plugin (1.6.11) does not make, run as a `before` hook on
// the ACS routes so a refusal happens before any user or session exists (it only ever REFUSES; the plugin still
// decides): the signed Audience must be our SP entity id and the Recipient (required) / Destination our ACS URL,
// both derived from BETTER_AUTH_URL, never the request; InResponseTo must answer an AuthnRequest this app issued
// (the plugin reads `extract.inResponseTo`, which samlify never produces), from the SIGNED assertion unless
// allowIdpInitiated; the claims.userId attribute must be present; no DOCTYPE / ENTITY; an allow-listed signature
// algorithm. Pinned to @better-auth/sso 1.6.11 + samlify 2.13 (the stored-request key below is the plugin's):
// a plugin upgrade must re-run saml.flow.test.ts.
import '@better-auth/sso';
import { createAuthMiddleware } from 'better-auth/api';
import * as samlifyNs from 'samlify';
import samlifyDefault from 'samlify';
import type { SamlFileProvider } from './providers';
import { authBaseUrl, defaultSsoFor, isKnownSsoRequest, spEntityIdFor } from './saml';

type Samlify = typeof samlifyNs;
const saml: Samlify = typeof samlifyNs.IdentityProvider === 'function' ? samlifyNs : (samlifyDefault as unknown as Samlify);

/** The plugin's own default cap on a SAML response; checked here first so our parse is never fed more. */
const MAX_RESPONSE_LENGTH = 262_144;

/** The plugin's key for an AuthnRequest id it issued (value: JSON { id, providerId, expiresAt }). */
const AUTHN_REQUEST_KEY_PREFIX = 'saml-authn-request:';

interface VerificationStore {
  find(identifier: string): Promise<{ value: string } | null | undefined>;
  remove(identifier: string): Promise<unknown>;
}

type GuardResult = { ok: true } | { ok: false; code: 'unparsable' | 'audience' | 'recipient' | 'destination' | 'unknown_request' | 'unsolicited' | 'algorithm' | 'identity' };

// The plugin checks the algorithm only from the redirect binding's SigAlg, which a POST response never has, so it
// is read from the signed XML here: an allow-list, plus SHA-1 for a provider with allowDeprecatedAlgorithms.
const NS_MORE = 'http://www.w3.org/2001/04/xmldsig-more#';
const NS_ENC = 'http://www.w3.org/2001/04/xmlenc#';
const SECURE_SIGNATURE_ALGORITHMS = new Set(
  ['rsa-sha256', 'rsa-sha384', 'rsa-sha512', 'ecdsa-sha256', 'ecdsa-sha384', 'ecdsa-sha512'].map((a) => NS_MORE + a),
);
const SECURE_DIGEST_ALGORITHMS = new Set([`${NS_ENC}sha256`, `${NS_MORE}sha384`, `${NS_ENC}sha512`]);
const DEPRECATED_ALGORITHMS = new Set([
  'http://www.w3.org/2000/09/xmldsig#rsa-sha1',
  'http://www.w3.org/2000/09/xmldsig#dsa-sha1',
  'http://www.w3.org/2000/09/xmldsig#sha1',
]);

/** A DTD has no place in a SAML response: it is how XXE and entity-expansion attacks are made. */
const DTD_RE = /<!\s*(DOCTYPE|ENTITY)/i;

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : []);

/** The IdP / SP as samlify sees them, built the way the plugin builds them. */
function entities(p: SamlFileProvider, acsUrl: string, spEntityId: string, base: string) {
  const cfg = defaultSsoFor(p, base)?.samlConfig;
  const idpData = cfg?.idpMetadata;
  const idp = idpData?.metadata
    ? saml.IdentityProvider({ metadata: idpData.metadata })
    : saml.IdentityProvider({
        entityID: idpData?.entityID ?? cfg?.issuer,
        singleSignOnService: idpData?.singleSignOnService,
        signingCert: idpData?.cert ?? cfg?.cert,
      });
  const sp = saml.ServiceProvider({
    entityID: spEntityId,
    assertionConsumerService: [{ Binding: 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST', Location: acsUrl }],
    wantMessageSigned: true,
  });
  return { idp, sp };
}

/** The signature and digest algorithm URIs of the signatures on the Response and on its Assertion. */
function signatureAlgorithmsOf(samlContent: string): { signature: string[]; digest: string[] } {
  const at = (root: string[]) => [
    { key: `${root.join('/')}#sig`, localPath: [...root, 'Signature', 'SignedInfo', 'SignatureMethod'], attributes: ['Algorithm'] },
    { key: `${root.join('/')}#dig`, localPath: [...root, 'Signature', 'SignedInfo', 'Reference', 'DigestMethod'], attributes: ['Algorithm'] },
  ];
  const out = saml.Extractor.extract(samlContent, [...at(['Response']), ...at(['Response', 'Assertion'])]) as Record<string, unknown>;
  const collect = (suffix: string) =>
    Object.entries(out)
      .filter(([k]) => k.endsWith(suffix))
      .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
      .flatMap((v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v) : []))
      .filter((v): v is string => typeof v === 'string');
  return { signature: collect('#sig'), digest: collect('#dig') };
}

async function checkSamlResponseBinding(opts: {
  provider: SamlFileProvider;
  samlResponse: string;
  /** `<BETTER_AUTH_URL>/api/auth`. */
  base: string;
  allowIdpInitiated?: boolean;
  store: VerificationStore;
}): Promise<GuardResult> {
  const { provider, store } = opts;
  const acsUrl = `${opts.base}/sso/saml2/sp/acs/${provider.id}`;
  const spEntityId = spEntityIdFor(provider, opts.base);
  if (!spEntityId || opts.samlResponse.length > MAX_RESPONSE_LENGTH) return { ok: false, code: 'unparsable' };
  try {
    if (DTD_RE.test(Buffer.from(opts.samlResponse.replace(/\s+/g, ''), 'base64').toString('utf8'))) return { ok: false, code: 'unparsable' };
  } catch {
    return { ok: false, code: 'unparsable' };
  }

  let extract: Record<string, unknown>;
  let samlContent: string;
  try {
    const { idp, sp } = entities(provider, acsUrl, spEntityId, opts.base);
    const parsed = await sp.parseLoginResponse(idp, 'post', {
      body: { SAMLResponse: opts.samlResponse.replace(/\s+/g, '') },
    });
    extract = parsed.extract as Record<string, unknown>;
    samlContent = parsed.samlContent as string;
  } catch {
    return { ok: false, code: 'unparsable' };
  }

  if (!asList(extract.audience).includes(spEntityId)) return { ok: false, code: 'audience' };

  // The plugin keys the account by `attributes[claims.userId] || NameID`: without the attribute it would create a
  // second identity for the person. Refuse it, as OIDC does.
  const userIdAttr = provider.claims?.userId;
  if (userIdAttr) {
    const value = (extract.attributes as Record<string, unknown> | undefined)?.[userIdAttr];
    const single = Array.isArray(value) && value.length === 1 ? value[0] : value;
    if (typeof single !== 'string' || single.trim() === '') return { ok: false, code: 'identity' };
  }

  const algorithms = signatureAlgorithmsOf(samlContent);
  const deprecatedOk = provider.allowDeprecatedAlgorithms === true;
  const acceptable = (set: Set<string>, found: string[]) =>
    found.every((a) => set.has(a) || (deprecatedOk && DEPRECATED_ALGORITHMS.has(a)));
  if (
    algorithms.signature.length === 0 ||
    algorithms.digest.length === 0 ||
    !acceptable(SECURE_SIGNATURE_ALGORITHMS, algorithms.signature) ||
    !acceptable(SECURE_DIGEST_ALGORITHMS, algorithms.digest)
  ) {
    return { ok: false, code: 'algorithm' };
  }

  // The bearer confirmation INSIDE the signed assertion (the plugin refuses more than one assertion).
  const extracted = saml.Extractor.extract(samlContent, [
    {
      key: 'confirmation',
      localPath: ['Response', 'Assertion', 'Subject', 'SubjectConfirmation', 'SubjectConfirmationData'],
      attributes: ['Recipient', 'InResponseTo'],
    },
    { key: 'responseSignature', localPath: ['Response', 'Signature', 'SignedInfo', 'Reference'], attributes: ['URI'] },
  ]);
  const confirmation = extracted.confirmation as unknown;
  if (Array.isArray(confirmation)) return { ok: false, code: 'unparsable' };
  const signed = (confirmation && typeof confirmation === 'object' ? confirmation : {}) as {
    recipient?: unknown;
    inResponseTo?: unknown;
  };
  // The Recipient is mandatory: a bearer assertion that does not say where it may be delivered can be replayed anywhere.
  if (signed.recipient !== acsUrl) return { ok: false, code: 'recipient' };

  const response = (extract.response ?? {}) as { destination?: unknown; inResponseTo?: unknown };
  if (typeof response.destination === 'string') {
    if (response.destination !== acsUrl) return { ok: false, code: 'destination' };
  } else if (extracted.responseSignature) {
    // A response signed as a whole must name its Destination (SAML profiles 4.1.4.5).
    return { ok: false, code: 'destination' };
  }

  // The Response-level value is not covered by an assertion-only signature, hence the cross-check.
  const text = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
  const fromAssertion = text(signed.inResponseTo);
  const fromResponse = text(response.inResponseTo);
  if (fromAssertion && fromResponse && fromAssertion !== fromResponse) return { ok: false, code: 'unknown_request' };
  const allowIdpInitiated = opts.allowIdpInitiated === true;
  const inResponseTo = allowIdpInitiated ? (fromAssertion ?? fromResponse) : fromAssertion;
  if (inResponseTo === null) {
    return allowIdpInitiated ? { ok: true } : { ok: false, code: 'unsolicited' };
  }

  // It must answer an open request this app issued for THIS provider; consumed either way, so it answers once.
  const key = `${AUTHN_REQUEST_KEY_PREFIX}${inResponseTo}`;
  const stored = await store.find(key);
  await store.remove(key);
  if (!stored) return { ok: false, code: 'unknown_request' };
  try {
    const record = JSON.parse(stored.value) as { providerId?: unknown; expiresAt?: unknown };
    if (record.providerId !== provider.id || typeof record.expiresAt !== 'number' || record.expiresAt < Date.now()) {
      return { ok: false, code: 'unknown_request' };
    }
  } catch {
    return { ok: false, code: 'unknown_request' };
  }
  return { ok: true };
}

/** Route templates of the two endpoints that complete a SAML login. */
const ACS_PATHS = new Set(['/sso/saml2/sp/acs/:providerId', '/sso/saml2/callback/:providerId']);

interface HookContext {
  path?: string;
  method?: string;
  params?: Record<string, unknown> | null;
  body?: unknown;
  context: {
    internalAdapter: {
      findVerificationValue(identifier: string): Promise<{ value: string } | null | undefined>;
      deleteVerificationByIdentifier(identifier: string): Promise<unknown>;
    };
  };
}

/** The verdict on a SAML response POST to an ACS route of a configured provider; null for any other request. */
async function guardAcsRequest(
  ctx: HookContext,
  providers: readonly SamlFileProvider[],
  baseOverride?: string,
): Promise<GuardResult | null> {
  if (!ctx.path || !ACS_PATHS.has(ctx.path)) return null;
  const samlResponse = (ctx.body as { SAMLResponse?: unknown } | null | undefined)?.SAMLResponse;
  if (typeof samlResponse !== 'string') return null; // the plugin answers a bodiless GET / POST itself
  const providerId = ctx.params?.providerId;
  const provider = providers.find((p) => p.id === providerId);
  if (!provider) return null;

  // From BETTER_AUTH_URL, not ctx.context.baseURL (which may follow the request's Host).
  const base = baseOverride ?? authBaseUrl();
  if (!base) return { ok: false, code: 'unparsable' };

  const adapter = ctx.context.internalAdapter;
  return checkSamlResponseBinding({
    provider,
    samlResponse,
    base,
    allowIdpInitiated: provider.allowIdpInitiated === true,
    store: {
      find: (identifier) => adapter.findVerificationValue(identifier),
      remove: (identifier) => adapter.deleteVerificationByIdentifier(identifier),
    },
  });
}

/** The better-auth `before` hook with SAML providers: unknown provider ids are a 404, responses are checked first. */
export function samlBeforeHook(
  providers: readonly SamlFileProvider[],
  options: {
    /** Awaited before a refusal is answered: a request refused here never reaches the `after` (audit) hooks. */
    onRefused?: (ctx: unknown) => Promise<void>;
    /** Test seam: `<BETTER_AUTH_URL>/api/auth`, default authBaseUrl(). */
    base?: string;
  } = {},
) {
  const ids = providers.map((p) => p.id);
  return createAuthMiddleware(async (ctx) => {
    if (!isKnownSsoRequest(ctx as never, ids)) throw ctx.error('NOT_FOUND', { message: 'Unknown provider' });
    const verdict = await guardAcsRequest(ctx as never, providers, options.base);
    // Fail closed also for 'unparsable': if our own parse of the response failed, so would the plugin's.
    if (verdict && !verdict.ok) {
      await options.onRefused?.(ctx);
      throw ctx.redirect(`${options.base ?? authBaseUrl() ?? ctx.context.baseURL}/error?error=invalid_saml_response`);
    }
  });
}
