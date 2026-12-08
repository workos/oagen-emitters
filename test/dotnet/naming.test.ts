import { describe, it, expect } from 'vitest';
import { className, fieldName, localName, methodName } from '../../src/dotnet/naming.js';

describe('dotnet acronym casing (oagen-emitters#207)', () => {
  it('uses the shared acronyms in type, method and property names', () => {
    expect(className('SsoCreateProtocolOptionsOidc')).toBe('SSOCreateProtocolOptionsOIDC');
    expect(className('MfaTotpSessionAuthenticateRequest')).toBe('MFATotpSessionAuthenticateRequest');
    expect(methodName('list_cors_origins')).toBe('ListCORSOrigins');
    expect(fieldName('cors_origins')).toBe('CORSOrigins');
    expect(fieldName('workos_api_key_id')).toBe('WorkOSApiKeyId');
  });

  it('writes a local name that starts with an acronym fully in lowercase', () => {
    // `is SSOCreateProtocolOptionsOIDC oIDC` and `... sAML` were the result
    // when only the first letter changed to lowercase.
    expect(localName('oidc')).toBe('oidc');
    expect(localName('saml')).toBe('saml');
    expect(localName('mfa_factor')).toBe('mfaFactor');
    expect(localName('organization_id')).toBe('organizationId');
  });
});
