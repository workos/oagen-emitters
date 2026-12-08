import { describe, it, expect } from 'vitest';
import { className, methodName, propertyName } from '../../src/kotlin/naming.js';

describe('kotlin acronym casing (oagen-emitters#207)', () => {
  it('preserves two-letter initialisms without uppercasing ordinary words', () => {
    expect(className('IOStream')).toBe('IOStream');
    expect(methodName('read_io_stream')).toBe('readIOStream');
    expect(propertyName('io_stream')).toBe('ioStream');
    expect(methodName('get_by_id')).toBe('getById');
    expect(propertyName('is_ok')).toBe('isOk');
  });

  it('writes each acronym as a word, as the Kotlin coding conventions do', () => {
    // workos-kotlin had `AuthenticationMFAFailed` beside `CorsOriginResponse`.
    expect(className('AuthenticationMfaFailed')).toBe('AuthenticationMfaFailed');
    expect(className('CorsOriginResponse')).toBe('CorsOriginResponse');
    expect(className('CreateConnectionOIDCOptions')).toBe('CreateConnectionOidcOptions');
    expect(className('SSOConnection')).toBe('SsoConnection');
    expect(className('PkceNotSupportedOAuthErrorBody')).toBe('PkceNotSupportedOAuthErrorBody');
  });

  it('uses the same style for a method and a property as for a type', () => {
    expect(methodName('create_cors_origin')).toBe('createCorsOrigin');
    expect(methodName('updateJWTTemplate')).toBe('updateJwtTemplate');
    expect(propertyName('cors_origins')).toBe('corsOrigins');
    expect(propertyName('uses_pkce')).toBe('usesPkce');
  });

  it('keeps the one spelling of a brand and of a compound', () => {
    expect(className('WorkosConnect')).toBe('WorkOSConnect');
    expect(className('OauthCredentials')).toBe('OAuthCredentials');
    expect(methodName('create_m2m_application')).toBe('createM2MApplication');
  });
});
