import { describe, it, expect } from 'vitest';
import { className, fieldName, localName, methodName } from '../../src/dotnet/naming.js';

describe('dotnet acronym casing (oagen-emitters#207)', () => {
  it('writes each acronym as a word, as the .NET conventions do', () => {
    expect(className('SSOCreateProtocolOptionsOIDC')).toBe('SsoCreateProtocolOptionsOidc');
    expect(className('MfaTotpSessionAuthenticateRequest')).toBe('MfaTotpSessionAuthenticateRequest');
    expect(methodName('list_cors_origins')).toBe('ListCorsOrigins');
    expect(fieldName('cors_origins')).toBe('CorsOrigins');
    expect(fieldName('uses_pkce')).toBe('UsesPkce');
  });

  it('keeps the one spelling of a brand and of a compound', () => {
    expect(fieldName('workos_api_key_id')).toBe('WorkOSApiKeyId');
    expect(className('M2MApplication')).toBe('M2MApplication');
    expect(className('OauthCredentials')).toBe('OAuthCredentials');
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
