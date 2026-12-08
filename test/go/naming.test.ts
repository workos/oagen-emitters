import { describe, it, expect } from 'vitest';
import { className, fieldName, methodName, unexportedName } from '../../src/go/naming.js';

describe('go acronym casing (oagen-emitters#207)', () => {
  it('takes the WorkOS acronyms from the shared set', () => {
    expect(className('AuthenticationMfaFailed')).toBe('AuthenticationMFAFailed');
    expect(className('CorsOriginResponse')).toBe('CORSOriginResponse');
    expect(className('CreateConnectionOidcOptions')).toBe('CreateConnectionOIDCOptions');
    expect(className('WorkosConnect')).toBe('WorkOSConnect');
    expect(methodName('create_cors_origin')).toBe('CreateCORSOrigin');
    expect(className('PkceNotSupportedOAuthErrorBody')).toBe('PKCENotSupportedOAuthErrorBody');
    expect(fieldName('uses_pkce')).toBe('UsesPKCE');
    // `IP` was in the Go table. It is in the shared set now, and the names stay the same.
    expect(fieldName('ip_address')).toBe('IPAddress');
    expect(className('RadarDetectionIpSignUps')).toBe('RadarDetectionIPSignUps');
    expect(unexportedName('IpAddress')).toBe('ipAddress');
  });

  it('keeps the initialisms of the Go convention', () => {
    expect(className('MfaTotpSessionAuthenticateRequest')).toBe('MFATOTPSessionAuthenticateRequest');
    expect(fieldName('workos_api_key_id')).toBe('WorkOSAPIKeyID');
    expect(fieldName('redirect_uris')).toBe('RedirectURIs');
    expect(unexportedName('SsoConnection')).toBe('ssoConnection');
  });

  it('changes an initialism only when it is a full word', () => {
    expect(className('Pkcework')).toBe('Pkcework');
    expect(className('Corsair')).toBe('Corsair');
    expect(className('Apiary')).toBe('Apiary');
    expect(className('Ipsum')).toBe('Ipsum');
  });
});
