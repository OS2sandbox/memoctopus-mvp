// A tiny SAML 2.0 identity provider for tests and the dev simulation: it signs assertions with a
// throwaway key (made with the `openssl` binary) and lets a test shape or break the response. Not for production.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
// samlify's own signing helper keeps the stand-in byte-compatible with what the sso plugin validates.
import * as saml from 'samlify';

/** PEM certificate and private key. */
export interface IdpKeys {
  cert: string;
  key: string;
}

/** True when `openssl` can be run (the stand-in cannot make keys without it). */
export function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function generateIdpKeys(commonName = 'test-idp'): IdpKeys {
  const dir = mkdtempSync(path.join(tmpdir(), 'saml-idp-'));
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-subj', `/CN=${commonName}`,
        '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')],
      { stdio: 'ignore' },
    );
    return {
      cert: readFileSync(path.join(dir, 'cert.pem'), 'utf8'),
      key: readFileSync(path.join(dir, 'key.pem'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export interface ParsedAuthnRequest {
  id: string;
  acsUrl: string | null;
  spEntityId: string | null;
  relayState: string | null;
}

/** Reads the HTTP-Redirect AuthnRequest out of the URL the SP sent the browser to. */
export function parseAuthnRequestUrl(redirectUrl: string): ParsedAuthnRequest {
  const url = new URL(redirectUrl);
  const encoded = url.searchParams.get('SAMLRequest');
  if (!encoded) throw new Error('no SAMLRequest in the redirect URL');
  const xml = inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8');
  const attr = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(xml)?.[1] ?? null;
  return {
    id: attr('ID') ?? '',
    acsUrl: attr('AssertionConsumerServiceURL'),
    spEntityId: /<saml:Issuer[^>]*>([^<]*)<\/saml:Issuer>/.exec(xml)?.[1] ?? null,
    relayState: url.searchParams.get('RelayState'),
  };
}

/**
 * `issuer` is the IdP entity id, `audience` the SP's; `acsUrl` is also the default Destination and Recipient (`null`
 * leaves either out). Leave `inResponseTo` out for an unsolicited response; `inResponseToLevel` puts it on both
 * (default), only the Response, or only the assertion. Signs the assertion with RSA-SHA256 by default, valid from
 * a minute ago for 5 minutes. `prelude` is put in front of the root element (e.g. a DOCTYPE) after signing.
 */
export interface ResponseOptions {
  issuer: string;
  acsUrl: string;
  audience: string;
  nameId: string;
  attributes?: Record<string, string | string[]>;
  inResponseTo?: string;
  sign?: 'assertion' | 'message' | 'both' | 'none';
  keys: IdpKeys;
  notBefore?: Date;
  notOnOrAfter?: Date;
  assertionId?: string;
  inResponseToLevel?: 'both' | 'response' | 'assertion';
  recipient?: string | null;
  destination?: string | null;
  signatureAlgorithm?: string;
  prelude?: string;
}

/** A base64 SAMLResponse (HTTP-POST binding) for the options. */
export function buildSamlResponse(o: ResponseOptions): string {
  const now = new Date();
  const notBefore = (o.notBefore ?? new Date(now.getTime() - 60_000)).toISOString();
  const notOnOrAfter = (o.notOnOrAfter ?? new Date(now.getTime() + 5 * 60_000)).toISOString();
  const rand = () => `_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;

  const attribute = ([name, value]: [string, string | string[]]) =>
    `<saml:Attribute Name="${xmlEscape(name)}" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:basic">` +
    [value].flat().map((v) => `<saml:AttributeValue xsi:type="xs:string">${xmlEscape(v)}</saml:AttributeValue>`).join('') +
    '</saml:Attribute>';
  const attributes = Object.entries(o.attributes ?? {});
  const attributeStatement = attributes.length > 0 ? `<saml:AttributeStatement>${attributes.map(attribute).join('')}</saml:AttributeStatement>` : '';

  const inResponseTo = o.inResponseTo ? ` InResponseTo="${xmlEscape(o.inResponseTo)}"` : '';
  const raw = saml.SamlLib.replaceTagsByValue(
    saml.SamlLib.defaultLoginResponseTemplate.context.replaceAll(' InResponseTo="{InResponseTo}"', inResponseTo),
    {
      ID: rand(),
      AssertionID: o.assertionId ?? rand(),
      Destination: o.destination === undefined ? o.acsUrl : (o.destination ?? ''),
      Audience: o.audience,
      SubjectRecipient: o.recipient === undefined ? o.acsUrl : (o.recipient ?? ''),
      Issuer: o.issuer,
      IssueInstant: now.toISOString(),
      StatusCode: 'urn:oasis:names:tc:SAML:2.0:status:Success',
      ConditionsNotBefore: notBefore,
      ConditionsNotOnOrAfter: notOnOrAfter,
      SubjectConfirmationDataNotOnOrAfter: notOnOrAfter,
      NameIDFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
      NameID: o.nameId, // samlify (>= 2.13) escapes tag values itself
      AuthnStatement: '',
      AttributeStatement: '',
      InResponseTo: o.inResponseTo ?? '',
    },
  );

  // Added after the tag replacement: samlify 2.13 escapes tag VALUES (the fix for an XML injection
  // through attribute values), so markup must not travel through it.
  let withAttributes = raw.replace('</saml:Conditions>', `</saml:Conditions>${attributeStatement}`);

  if (o.inResponseTo && o.inResponseToLevel === 'response') {
    withAttributes = withAttributes.replace(/(<saml:SubjectConfirmationData[^>]*?) InResponseTo="[^"]*"/, '$1');
  }
  if (o.inResponseTo && o.inResponseToLevel === 'assertion') {
    withAttributes = withAttributes.replace(/(<samlp:Response[^>]*?) InResponseTo="[^"]*"/, '$1');
  }
  if (o.recipient === null) withAttributes = withAttributes.replace(/ Recipient=""/, '');
  if (o.destination === null) withAttributes = withAttributes.replace(/ Destination=""/, '');

  const sign = o.sign ?? 'assertion';
  const common = {
    privateKey: o.keys.key,
    // samlify wants the bare base64 body of the certificate, not the PEM armour.
    signingCert: o.keys.cert.replace(/-----[A-Z ]+-----|\s+/g, ''),
    signatureAlgorithm: o.signatureAlgorithm ?? 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    isBase64Output: false,
  };
  let xml = withAttributes;
  if (sign === 'assertion' || sign === 'both') {
    xml = saml.SamlLib.constructSAMLSignature({
      ...common,
      rawSamlMessage: xml,
      referenceTagXPath: "/*[local-name(.)='Response']/*[local-name(.)='Assertion']",
      signatureConfig: {
        prefix: 'ds',
        location: { reference: "/*[local-name(.)='Response']/*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' },
      },
    });
  }
  if (sign === 'message' || sign === 'both') {
    xml = saml.SamlLib.constructSAMLSignature({
      ...common,
      rawSamlMessage: xml,
      isMessageSigned: true,
      signatureConfig: {
        prefix: 'ds',
        location: { reference: "/*[local-name(.)='Response']/*[local-name(.)='Issuer']", action: 'after' },
      },
    });
  }
  if (o.prelude) xml = xml.startsWith('<?xml') ? xml.replace(/^(<\?xml[^>]*\?>)/, `$1${o.prelude}`) : `${o.prelude}${xml}`;
  return Buffer.from(xml, 'utf8').toString('base64');
}
