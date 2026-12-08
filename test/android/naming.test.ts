import { describe, it, expect } from 'vitest';
import { methodName, propertyName, typeName } from '../../src/android/naming.js';
import { testLabel } from '../../src/android/tests.js';

describe('android acronym casing (oagen-emitters#207)', () => {
  it('preserves two-letter initialisms without uppercasing ordinary words', () => {
    expect(typeName('IOStream')).toBe('IOStream');
    expect(methodName('read_io_stream')).toBe('readIOStream');
    expect(propertyName('io_stream')).toBe('ioStream');
    expect(methodName('get_by_id')).toBe('getById');
    expect(propertyName('is_ok')).toBe('isOk');
  });

  it('writes each acronym as a word, as the Kotlin coding conventions do', () => {
    expect(typeName('AuthenticationMFAFailed')).toBe('AuthenticationMfaFailed');
    expect(typeName('CORSOriginResponse')).toBe('CorsOriginResponse');
    expect(typeName('SSOProfile')).toBe('SsoProfile');
    expect(methodName('create_cors_origin')).toBe('createCorsOrigin');
    expect(propertyName('uses_pkce')).toBe('usesPkce');
  });

  it('reads an acronym as one word in a test label', () => {
    expect(testLabel('createCORSOrigin')).toBe('create cors origin');
    expect(testLabel('createCorsOrigin')).toBe('create cors origin');
    expect(testLabel('listJWTTemplate')).toBe('list jwt template');
    expect(testLabel('listOrganizations')).toBe('list organizations');
    expect(testLabel('createOAuthApplication')).toBe('create oauth application');
    expect(testLabel('completeOAuth2')).toBe('complete oauth2');
    expect(testLabel('`object`')).toBe('object');
  });
});
