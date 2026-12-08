import { describe, it, expect } from 'vitest';
import { methodName, propertyName, typeName } from '../../src/android/naming.js';
import { testLabel } from '../../src/android/tests.js';

describe('android acronym casing (oagen-emitters#207)', () => {
  it('uses the shared acronyms in type and method names', () => {
    expect(typeName('AuthenticationMfaFailed')).toBe('AuthenticationMFAFailed');
    expect(typeName('CorsOriginResponse')).toBe('CORSOriginResponse');
    expect(methodName('create_cors_origin')).toBe('createCORSOrigin');
    expect(propertyName('cors_origins')).toBe('corsOrigins');
  });

  it('reads an acronym as one word in a test label', () => {
    expect(testLabel('createCORSOrigin')).toBe('create cors origin');
    expect(testLabel('listJWTTemplate')).toBe('list jwt template');
    expect(testLabel('listOrganizations')).toBe('list organizations');
    expect(testLabel('createOAuthApplication')).toBe('create oauth application');
    expect(testLabel('completeOAuth2')).toBe('complete oauth2');
    expect(testLabel('`object`')).toBe('object');
  });
});
