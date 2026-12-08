import { describe, it, expect } from 'vitest';
import { typeName } from '../../src/rust/naming.js';

describe('rust acronym casing (oagen-emitters#207)', () => {
  it('writes each acronym as a word, as the Rust API Guidelines do', () => {
    expect(typeName('IOStream')).toBe('IoStream');
    expect(typeName('SSOProfile')).toBe('SsoProfile');
    expect(typeName('AuthenticationMfaFailed')).toBe('AuthenticationMfaFailed');
    expect(typeName('CORSOriginResponse')).toBe('CorsOriginResponse');
    expect(typeName('SAMLSessionRevoked')).toBe('SamlSessionRevoked');
    expect(typeName('PkceNotSupportedOAuthErrorBody')).toBe('PkceNotSupportedOAuthErrorBody');
  });

  it('keeps the one spelling of a brand and of a compound', () => {
    expect(typeName('WorkosConnect')).toBe('WorkOSConnect');
    expect(typeName('M2MApplication')).toBe('M2MApplication');
  });
});
