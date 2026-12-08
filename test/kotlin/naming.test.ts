import { describe, it, expect } from 'vitest';
import { className, methodName, propertyName } from '../../src/kotlin/naming.js';

describe('kotlin acronym casing (oagen-emitters#207)', () => {
  it('writes MFA and CORS the same way', () => {
    // workos-kotlin had `AuthenticationMFAFailed` beside `CorsOriginResponse`.
    expect(className('AuthenticationMfaFailed')).toBe('AuthenticationMFAFailed');
    expect(className('CorsOriginResponse')).toBe('CORSOriginResponse');
    expect(className('CreateConnectionOidcOptions')).toBe('CreateConnectionOIDCOptions');
    expect(className('SsoConnection')).toBe('SSOConnection');
  });

  it('uses the same acronyms for a method as for a type', () => {
    expect(methodName('create_cors_origin')).toBe('createCORSOrigin');
    expect(methodName('list_cors_origins')).toBe('listCORSOrigins');
    expect(propertyName('cors_origins')).toBe('corsOrigins');
  });

  it('writes PKCE in a property the same way as in a type', () => {
    // The Kotlin list changed type names only. `usesPkce` was beside
    // `PKCENotSupportedOAuthErrorBody`.
    expect(className('PkceNotSupportedOAuthErrorBody')).toBe('PKCENotSupportedOAuthErrorBody');
    expect(propertyName('uses_pkce')).toBe('usesPKCE');
  });
});
