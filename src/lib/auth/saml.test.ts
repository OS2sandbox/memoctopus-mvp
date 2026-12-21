// The plugin wiring (options, unknown providers, the guard) is exercised end to end in saml.flow.test.ts.
import { expect, it } from 'vitest';
import { authBaseUrl, defaultSsoFor } from './saml';
import type { SamlFileProvider } from './providers';

it('defaultSsoFor builds the plugin entry: signed assertions, an unroutable domain, the claim mapping and the extra attributes', () => {
  const base = authBaseUrl('https://referat.kommune.dk/');
  const p = {
    type: 'saml', id: 'kommune', entryPoint: 'https://idp.example/sso', idpEntityId: 'https://idp.example/metadata', cert: ['MIIC1', 'MIIC2'],
    claims: { userId: 'uid', email: 'mail', name: 'cn', emailVerified: 'mv', firstName: 'gn', lastName: 'sn', upn: 'userPrincipalName', preferredUsername: 'sAMAccountName' },
    rolesClaim: { name: 'role', format: 'array', separator: ',' },
    groupsClaim: { name: 'memberOf', format: 'delimited', separator: ';' },
  } as SamlFileProvider;
  expect(defaultSsoFor(p, base)).toMatchObject({
    domain: 'kommune.saml.invalid',
    samlConfig: {
      cert: 'MIIC1',
      wantAssertionsSigned: true,
      idpMetadata: { entityID: 'https://idp.example/metadata', cert: ['MIIC1', 'MIIC2'] },
      spMetadata: { entityID: 'https://referat.kommune.dk/api/auth/sso/saml2/sp/metadata?providerId=kommune' },
      mapping: {
        id: 'uid', email: 'mail', emailVerified: 'mv', name: 'cn', firstName: 'gn', lastName: 'sn',
        extraFields: { role: 'role', memberOf: 'memberOf', upn: 'userPrincipalName', preferred_username: 'sAMAccountName' },
      },
    },
  });
  expect(defaultSsoFor({ ...p, idpMetadata: '<EntityDescriptor/>' }, base)!.samlConfig?.idpMetadata).toEqual({ metadata: '<EntityDescriptor/>' });
  expect(defaultSsoFor(p, undefined)).toBeNull();
});
