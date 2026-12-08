import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACRONYM_SET } from '@workos/oagen';
import { SDK_ACRONYMS, toCamelCase, toPascalCase } from '../../src/shared/naming-utils.js';
import {
  typeName as androidTypeName,
  methodName as androidMethodName,
  propertyName as androidPropertyName,
} from '../../src/android/naming.js';
import {
  className as dotnetClassName,
  methodName as dotnetMethodName,
  fieldName as dotnetFieldName,
} from '../../src/dotnet/naming.js';
import { moduleName as elixirModuleName } from '../../src/elixir/naming.js';
import { className as goClassName, methodName as goMethodName, fieldName as goFieldName } from '../../src/go/naming.js';
import {
  typeName as iosTypeName,
  methodName as iosMethodName,
  propertyName as iosPropertyName,
} from '../../src/ios/naming.js';
import {
  className as kotlinClassName,
  methodName as kotlinMethodName,
  propertyName as kotlinPropertyName,
} from '../../src/kotlin/naming.js';
import {
  className as nodeClassName,
  methodName as nodeMethodName,
  fieldName as nodeFieldName,
} from '../../src/node/naming.js';
import {
  className as phpClassName,
  methodName as phpMethodName,
  fieldName as phpFieldName,
} from '../../src/php/naming.js';
import { className as pythonClassName } from '../../src/python/naming.js';
import { className as rubyClassName } from '../../src/ruby/naming.js';
import { typeName as rustTypeName } from '../../src/rust/naming.js';

// oagen-emitters#207: acronym casing came from three sources, and the SDKs
// gave different names to one schema. These tests keep one source.

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const SHARED_CASING = 'shared/naming-utils.ts';

/** IR name -> the type name that every SDK must write. No Go initialism in these names. */
const TYPE_NAMES: [irName: string, sdkName: string][] = [
  ['AuthenticationMfaFailed', 'AuthenticationMFAFailed'],
  ['AuthenticationMfaSucceededData', 'AuthenticationMFASucceededData'],
  ['MfaChallengeErrorBody', 'MFAChallengeErrorBody'],
  ['CorsOriginResponse', 'CORSOriginResponse'],
  ['CreateCorsOrigin', 'CreateCORSOrigin'],
  ['UserManagementCorsOrigins', 'UserManagementCORSOrigins'],
  ['CreateConnectionOidcOptions', 'CreateConnectionOIDCOptions'],
  ['RbacPolicy', 'RBACPolicy'],
  ['PkceNotSupportedOAuthErrorBody', 'PKCENotSupportedOAuthErrorBody'],
  ['WorkosConnect', 'WorkOSConnect'],
  // The set of oagen applies as before.
  ['SsoProfile', 'SSOProfile'],
  ['SamlSessionRevoked', 'SAMLSessionRevoked'],
  ['OauthCredentials', 'OAuthCredentials'],
  // No acronym.
  ['OrganizationMembership', 'OrganizationMembership'],
];

const TYPE_NAME_BY_EMITTER: Record<string, (name: string) => string> = {
  android: androidTypeName,
  dotnet: dotnetClassName,
  elixir: elixirModuleName,
  go: goClassName,
  ios: iosTypeName,
  kotlin: kotlinClassName,
  node: nodeClassName,
  php: phpClassName,
  python: pythonClassName,
  ruby: rubyClassName,
  rust: rustTypeName,
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('shared toPascalCase', () => {
  it('writes each SDK acronym in capitals', () => {
    expect(toPascalCase('authentication_mfa_failed')).toBe('AuthenticationMFAFailed');
    expect(toPascalCase('cors_origin_response')).toBe('CORSOriginResponse');
    expect(toPascalCase('create_connection_oidc_options')).toBe('CreateConnectionOIDCOptions');
    expect(toPascalCase('rbac')).toBe('RBAC');
    expect(toPascalCase('pkce_not_supported')).toBe('PKCENotSupported');
  });

  it('keeps the acronyms of oagen', () => {
    for (const acronym of ACRONYM_SET) {
      expect(toPascalCase(`get_${acronym.toLowerCase()}_profile`)).toBe(`Get${acronym}Profile`);
    }
    expect(toPascalCase('oauth_token')).toBe('OAuthToken');
  });

  it('writes the brand as WorkOS', () => {
    expect(toPascalCase('workos')).toBe('WorkOS');
    expect(toPascalCase('workos_connect')).toBe('WorkOSConnect');
    expect(toPascalCase('WorkosApiKey')).toBe('WorkOSApiKey');
    expect(toPascalCase('external_workos_id')).toBe('ExternalWorkOSId');
  });

  it('changes a full word only', () => {
    expect(toPascalCase('corsair')).toBe('Corsair');
    expect(toPascalCase('Mfactor')).toBe('Mfactor');
    expect(toPascalCase('Workosaurus')).toBe('Workosaurus');
    expect(toPascalCase('network_os')).toBe('NetworkOs');
  });

  it('is idempotent on its own output', () => {
    for (const [irName, sdkName] of TYPE_NAMES) {
      expect(toPascalCase(toPascalCase(irName))).toBe(sdkName);
    }
  });
});

describe('shared toCamelCase', () => {
  it('writes an acronym in capitals after the first word', () => {
    expect(toCamelCase('create_cors_origin')).toBe('createCORSOrigin');
    expect(toCamelCase('enroll_mfa_factor')).toBe('enrollMFAFactor');
    expect(toCamelCase('uses_pkce')).toBe('usesPKCE');
    expect(toCamelCase('get_workos_connect')).toBe('getWorkOSConnect');
  });

  it('writes the first word in lowercase', () => {
    expect(toCamelCase('mfa_factor')).toBe('mfaFactor');
    expect(toCamelCase('cors_origins')).toBe('corsOrigins');
    expect(toCamelCase('workos_api_key_id')).toBe('workosApiKeyId');
    expect(toCamelCase('WorkOSConnect')).toBe('workosConnect');
  });

  it('is idempotent on its own output', () => {
    for (const name of ['create_cors_origin', 'get_workos_connect', 'oidc_options_required', 'mfa_factor']) {
      expect(toCamelCase(toCamelCase(name))).toBe(toCamelCase(name));
    }
  });
});

describe.each(Object.entries(TYPE_NAME_BY_EMITTER))('%s type names', (_emitter, typeName) => {
  it.each(TYPE_NAMES)('%s is %s', (irName, sdkName) => {
    expect(typeName(irName)).toBe(sdkName);
  });
});

describe('method names', () => {
  it('uses the shared acronyms in each camelCase SDK', () => {
    for (const methodName of [androidMethodName, iosMethodName, kotlinMethodName, nodeMethodName, phpMethodName]) {
      expect(methodName('create_cors_origin')).toBe('createCORSOrigin');
      expect(methodName('listCorsOrigins')).toBe('listCORSOrigins');
    }
  });

  it('uses the shared acronyms in each PascalCase SDK', () => {
    for (const methodName of [dotnetMethodName, goMethodName]) {
      expect(methodName('create_cors_origin')).toBe('CreateCORSOrigin');
    }
  });
});

describe('field names', () => {
  it('uses the shared acronyms in each camelCase SDK', () => {
    for (const fieldName of [androidPropertyName, iosPropertyName, kotlinPropertyName, nodeFieldName, phpFieldName]) {
      expect(fieldName('uses_pkce')).toBe('usesPKCE');
      expect(fieldName('cors_origins')).toBe('corsOrigins');
    }
  });

  it('uses the shared acronyms in each PascalCase SDK', () => {
    for (const fieldName of [dotnetFieldName, goFieldName]) {
      expect(fieldName('uses_pkce')).toBe('UsesPKCE');
      expect(fieldName('pkce_enabled')).toBe('PKCEEnabled');
    }
  });
});

describe('one source for acronym casing', () => {
  const files = sourceFiles(SRC).filter((file) => relative(SRC, file) !== SHARED_CASING);

  it('does not import toPascalCase or toCamelCase from @workos/oagen in an emitter', () => {
    const direct = /import\s*\{[^}]*\b(toPascalCase|toCamelCase)\b[^}]*\}\s*from\s*'@workos\/oagen'/;
    const offenders = files.filter((file) => direct.test(readFileSync(file, 'utf8'))).map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('does not keep a second table for a shared acronym in an emitter', () => {
    const shared = [...ACRONYM_SET, ...SDK_ACRONYMS, 'WORKOS', 'OAUTH'];
    const titled = shared.map((a) => a.charAt(0) + a.slice(1).toLowerCase()).join('|');
    // A replacement pair such as `[/Mfa/g, 'MFA']`, or a list such as `['SSO', 'PKCE', 'MFA']`.
    const replacementPair = new RegExp(`\\[\\s*/(${titled})[^/\\n]*/[a-z]*\\s*,`);
    // A list where each entry is an acronym in capitals. A pair such as
    // `['pkce', 'PKCE']` (a Zeitwerk inflection in the Ruby emitter) is not such a list.
    const entry = `['"][A-Z0-9]{2,}['"]`;
    const acronymList = new RegExp(
      `=\\s*\\[\\s*(?:${entry}\\s*,\\s*)*['"](${[...SDK_ACRONYMS].join('|')})['"]\\s*(?:,\\s*${entry}\\s*)*,?\\s*\\]`,
    );
    const offenders = files
      .filter((file) => {
        const text = readFileSync(file, 'utf8');
        return replacementPair.test(text) || acronymList.test(text);
      })
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
