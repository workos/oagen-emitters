import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACRONYM_SET } from '@workos/oagen';
import {
  ACRONYM_STYLE,
  SDK_ACRONYMS,
  casingFor,
  toCamelCase,
  toPascalCase,
  withBrandSpelling,
  type SdkLanguage,
} from '../../src/shared/naming-utils.js';
import * as android from '../../src/android/naming.js';
import * as dotnet from '../../src/dotnet/naming.js';
import * as elixir from '../../src/elixir/naming.js';
import * as go from '../../src/go/naming.js';
import * as ios from '../../src/ios/naming.js';
import * as kotlin from '../../src/kotlin/naming.js';
import * as node from '../../src/node/naming.js';
import * as php from '../../src/php/naming.js';
import * as python from '../../src/python/naming.js';
import * as ruby from '../../src/ruby/naming.js';
import * as rust from '../../src/rust/naming.js';

// oagen-emitters#207: acronym casing came from three sources, and the SDKs
// gave different names to one schema. Now there is one list of acronyms and
// one style for each language. These tests keep that design.

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const SHARED_CASING = 'shared/naming-utils.ts';
const LANGUAGES = Object.keys(ACRONYM_STYLE) as SdkLanguage[];

/**
 * IR name -> the type name in each style. No Go initialism in these names.
 * The `two-letter` style gives the `title` name, unless a fourth entry gives its own name.
 */
const TYPE_NAMES: [irName: string, capitals: string, title: string, twoLetter?: string][] = [
  ['AuthenticationMfaFailed', 'AuthenticationMFAFailed', 'AuthenticationMfaFailed'],
  ['MfaChallengeErrorBody', 'MFAChallengeErrorBody', 'MfaChallengeErrorBody'],
  ['CorsOriginResponse', 'CORSOriginResponse', 'CorsOriginResponse'],
  ['UserManagementCorsOrigins', 'UserManagementCORSOrigins', 'UserManagementCorsOrigins'],
  ['CreateConnectionOidcOptions', 'CreateConnectionOIDCOptions', 'CreateConnectionOidcOptions'],
  ['RbacPolicy', 'RBACPolicy', 'RbacPolicy'],
  ['PkceNotSupportedOAuthErrorBody', 'PKCENotSupportedOAuthErrorBody', 'PkceNotSupportedOAuthErrorBody'],
  // The IR writes the acronyms of oagen in capitals.
  ['SSOProfile', 'SSOProfile', 'SsoProfile'],
  ['SAMLSessionRevoked', 'SAMLSessionRevoked', 'SamlSessionRevoked'],
  ['JWTTemplate', 'JWTTemplate', 'JwtTemplate'],
  // An acronym of two letters is in capitals in the `two-letter` style also.
  ['RadarDetectionIpSignUps', 'RadarDetectionIPSignUps', 'RadarDetectionIpSignUps', 'RadarDetectionIPSignUps'],
  // A brand or a compound has one spelling in each style.
  ['WorkosConnect', 'WorkOSConnect', 'WorkOSConnect'],
  ['OauthCredentials', 'OAuthCredentials', 'OAuthCredentials'],
  ['M2MApplication', 'M2MApplication', 'M2MApplication'],
  // No acronym.
  ['OrganizationMembership', 'OrganizationMembership', 'OrganizationMembership'],
  // A word that is also a property of each JavaScript object.
  ['Constructor', 'Constructor', 'Constructor'],
];

const TYPE_NAME: Record<SdkLanguage, (name: string) => string> = {
  android: android.typeName,
  dotnet: dotnet.className,
  elixir: elixir.moduleName,
  go: go.className,
  ios: ios.typeName,
  kotlin: kotlin.className,
  node: node.className,
  php: php.className,
  python: python.className,
  ruby: ruby.className,
  rust: rust.typeName,
};

/** The emitters that write a method or a field in camelCase or PascalCase. The others use snake_case. */
const MEMBER_NAMES: Partial<Record<SdkLanguage, { method: (n: string) => string; field: (n: string) => string }>> = {
  android: { method: android.methodName, field: android.propertyName },
  dotnet: { method: dotnet.methodName, field: dotnet.fieldName },
  go: { method: go.methodName, field: go.fieldName },
  ios: { method: ios.methodName, field: ios.propertyName },
  kotlin: { method: kotlin.methodName, field: kotlin.propertyName },
  node: { method: node.methodName, field: node.fieldName },
  php: { method: php.methodName, field: php.fieldName },
};
const PASCAL_MEMBERS: SdkLanguage[] = ['dotnet', 'go'];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('capitals style', () => {
  it('writes each SDK acronym in capitals', () => {
    expect(toPascalCase('authentication_mfa_failed')).toBe('AuthenticationMFAFailed');
    expect(toPascalCase('cors_origin_response')).toBe('CORSOriginResponse');
    expect(toPascalCase('create_connection_oidc_options')).toBe('CreateConnectionOIDCOptions');
    expect(toPascalCase('rbac')).toBe('RBAC');
    expect(toPascalCase('pkce_not_supported')).toBe('PKCENotSupported');
    expect(toPascalCase('ip_address')).toBe('IPAddress');
    expect(toPascalCase('RISKY_IP')).toBe('RiskyIP');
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
    expect(toPascalCase('WorkOSJWT')).toBe('WorkOSJWT');
    expect(toCamelCase('createWorkOSSSO')).toBe('createWorkOSSSO');
  });

  it('changes a full word only', () => {
    expect(toPascalCase('corsair')).toBe('Corsair');
    expect(toPascalCase('Mfactor')).toBe('Mfactor');
    expect(toPascalCase('Workosaurus')).toBe('Workosaurus');
    expect(toPascalCase('network_os')).toBe('NetworkOs');
    expect(toPascalCase('ipsum')).toBe('Ipsum');
    expect(toPascalCase('zip_code')).toBe('ZipCode');
  });

  it('writes an acronym in capitals after the first word of a camelCase name', () => {
    expect(toCamelCase('create_cors_origin')).toBe('createCORSOrigin');
    expect(toCamelCase('enroll_mfa_factor')).toBe('enrollMFAFactor');
    expect(toCamelCase('uses_pkce')).toBe('usesPKCE');
    expect(toCamelCase('get_workos_connect')).toBe('getWorkOSConnect');
    expect(toCamelCase('risky_ip')).toBe('riskyIP');
  });

  it('writes the first word of a camelCase name in lowercase', () => {
    expect(toCamelCase('ip_address')).toBe('ipAddress');
    expect(toCamelCase('mfa_factor')).toBe('mfaFactor');
    expect(toCamelCase('cors_origins')).toBe('corsOrigins');
    expect(toCamelCase('workos_api_key_id')).toBe('workosApiKeyId');
    expect(toCamelCase('WorkOSConnect')).toBe('workosConnect');
  });

  it('is idempotent on its own output', () => {
    for (const [irName, capitals] of TYPE_NAMES) {
      expect(toPascalCase(toPascalCase(irName))).toBe(capitals);
    }
    for (const name of ['create_cors_origin', 'get_workos_connect', 'oidc_options_required', 'mfa_factor']) {
      expect(toCamelCase(toCamelCase(name))).toBe(toCamelCase(name));
    }
  });
});

describe('title style', () => {
  // Rust is the one SDK with the `title` style. Kotlin has the `two-letter` style.
  const title = casingFor('rust');

  it('writes each acronym as a word', () => {
    expect(title.toPascalCase('authentication_mfa_failed')).toBe('AuthenticationMfaFailed');
    expect(title.toPascalCase('SSOProfile')).toBe('SsoProfile');
    expect(title.toPascalCase('SAMLSessionRevoked')).toBe('SamlSessionRevoked');
    expect(title.toPascalCase('CreateConnectionOIDCOptions')).toBe('CreateConnectionOidcOptions');
    for (const acronym of [...ACRONYM_SET, ...SDK_ACRONYMS].filter((a) => a !== 'M2M')) {
      const word = acronym.charAt(0) + acronym.slice(1).toLowerCase();
      expect(title.toPascalCase(`Get${acronym}Profile`)).toBe(`Get${word}Profile`);
    }
  });

  it('keeps the one spelling of a brand and of a compound', () => {
    expect(title.toPascalCase('workos_connect')).toBe('WorkOSConnect');
    expect(title.toPascalCase('WorkOSJWT')).toBe('WorkOSJwt');
    expect(title.toCamelCase('createWorkOSSSO')).toBe('createWorkOSSso');
    expect(title.toPascalCase('oauth_token')).toBe('OAuthToken');
    expect(title.toPascalCase('M2MApplication')).toBe('M2MApplication');
    expect(title.toCamelCase('create_m2m_application')).toBe('createM2MApplication');
  });

  it('writes a camelCase name with each later word in title case', () => {
    expect(title.toCamelCase('create_cors_origin')).toBe('createCorsOrigin');
    expect(title.toCamelCase('updateJWTTemplate')).toBe('updateJwtTemplate');
    expect(title.toCamelCase('uses_pkce')).toBe('usesPkce');
    expect(title.toCamelCase('SSOProfile')).toBe('ssoProfile');
    expect(title.toCamelCase('workos_api_key_id')).toBe('workosApiKeyId');
  });

  it('is idempotent on its own output', () => {
    for (const [irName, , titled] of TYPE_NAMES) {
      expect(title.toPascalCase(title.toPascalCase(irName))).toBe(titled);
    }
  });

  it('reads a property name of Object.prototype as a plain word', () => {
    // A lookup in an object literal returns `Object` for `constructor`, and
    // the name became `function Object() { [native code] }`.
    expect(title.toPascalCase('Constructor')).toBe('Constructor');
    expect(title.toCamelCase('get_constructor')).toBe('getConstructor');
    for (const name of Object.getOwnPropertyNames(Object.prototype)) {
      expect(title.toPascalCase(name)).toBe(toPascalCase(name));
      expect(title.toCamelCase(name)).toBe(toCamelCase(name));
    }
  });

  it('gives the same result as the capitals style for a name without an acronym', () => {
    for (const name of ['organization_membership', 'listUsers', 'OAuth2Token', 'page_2_size', 'user_id']) {
      expect(title.toPascalCase(name)).toBe(toPascalCase(name));
      expect(title.toCamelCase(name)).toBe(toCamelCase(name));
    }
  });
});

describe('withBrandSpelling', () => {
  it('changes the brand only, and keeps the other capitals of the name', () => {
    expect(withBrandSpelling('Workos')).toBe('WorkOS');
    expect(withBrandSpelling('WorkosSdk')).toBe('WorkOSSdk');
    expect(withBrandSpelling('WorkOS')).toBe('WorkOS');
    expect(withBrandSpelling('AcmeAPI')).toBe('AcmeAPI');
    expect(withBrandSpelling('Workosaurus')).toBe('Workosaurus');
  });
});

describe('two-letter initialisms', () => {
  it.each(['android', 'dotnet', 'kotlin'] as const)('%s keeps recognized short initialisms in capitals', (language) => {
    const casing = casingFor(language);
    for (const initialism of ['IO', 'UI', 'IP', 'OS']) {
      for (const word of [initialism, initialism.toLowerCase(), initialism[0] + initialism[1].toLowerCase()]) {
        expect(casing.toPascalCase(`${word}_value`)).toBe(`${initialism}Value`);
        expect(casing.toCamelCase(`get_${word}_value`)).toBe(`get${initialism}Value`);
        expect(casing.toCamelCase(`${word}_value`)).toBe(`${initialism.toLowerCase()}Value`);
      }
      expect(casing.toPascalCase(casing.toPascalCase(`${initialism}_value`))).toBe(`${initialism}Value`);
      expect(casing.toCamelCase(casing.toCamelCase(`get_${initialism}_value`))).toBe(`get${initialism}Value`);
    }
    for (const name of ['get_by_id', 'go_to_ui', 'is_ok', 'ioctl', 'ios_version']) {
      const expected = name === 'go_to_ui' ? 'GoToUI' : toPascalCase(name);
      expect(casing.toPascalCase(name)).toBe(expected);
    }
  });

  it('keeps Rust short initialisms in title case', () => {
    expect(casingFor('rust').toPascalCase('IOStream')).toBe('IoStream');
    expect(casingFor('rust').toCamelCase('read_io_stream')).toBe('readIoStream');
    expect(casingFor('rust').toPascalCase('ip_address')).toBe('IpAddress');
  });
});

describe('the style of each language', () => {
  it('has an entry for each emitter directory', () => {
    const emitters = readdirSync(SRC, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(SRC, entry.name, 'naming.ts')))
      .map((entry) => entry.name)
      .sort();
    expect(emitters).toEqual([...LANGUAGES].sort());
  });

  it('gives the two Kotlin SDKs the same style', () => {
    expect(ACRONYM_STYLE.android).toBe(ACRONYM_STYLE.kotlin);
  });

  describe.each(LANGUAGES)('%s type names', (language) => {
    it.each(TYPE_NAMES)('%s', (irName, capitals, title, twoLetter) => {
      const expected = { capitals, title, 'two-letter': twoLetter ?? title }[ACRONYM_STYLE[language]];
      expect(TYPE_NAME[language](irName)).toBe(expected);
    });
  });

  it.each(Object.entries(MEMBER_NAMES))('%s method and field names', (language, names) => {
    const titleStyle = ACRONYM_STYLE[language as SdkLanguage] !== 'capitals';
    const pascal = PASCAL_MEMBERS.includes(language as SdkLanguage);
    const method = titleStyle ? 'createCorsOrigin' : 'createCORSOrigin';
    const field = titleStyle ? 'usesPkce' : 'usesPKCE';
    const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
    expect(names.method('create_cors_origin')).toBe(pascal ? upperFirst(method) : method);
    expect(names.field('uses_pkce')).toBe(pascal ? upperFirst(field) : field);
    // No SDK in this table has the `title` style, thus `IP` is in capitals in each one.
    expect(names.field('risky_ip')).toBe(pascal ? 'RiskyIP' : 'riskyIP');
  });
});

describe('one source for acronym casing', () => {
  const files = sourceFiles(SRC).filter((file) => relative(SRC, file) !== SHARED_CASING);
  const read = (file: string) => readFileSync(file, 'utf8');
  const casingImport = (from: string) =>
    new RegExp(`import\\s*\\{[^}]*\\b(toPascalCase|toCamelCase)\\b[^}]*\\}\\s*from\\s*'${from}'`);

  it('does not import toPascalCase or toCamelCase from @workos/oagen', () => {
    const direct = casingImport('@workos/oagen');
    expect(files.filter((file) => direct.test(read(file))).map((f) => relative(SRC, f))).toEqual([]);
  });

  it('gives each emitter file the casing of its language, not the shared capitals functions', () => {
    const shared = casingImport('(?:\\.\\./)+shared/naming-utils\\.js');
    const offenders = files
      .filter((file) => LANGUAGES.includes(relative(SRC, file).split('/')[0] as SdkLanguage))
      .filter((file) => shared.test(read(file)))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it.each(LANGUAGES)('binds the casing of %s one time, in its naming.ts', (language) => {
    const calls = sourceFiles(join(SRC, language)).flatMap((file) =>
      [...read(file).matchAll(/casingFor\(([^)]*)\)/g)].map((m) => `${relative(SRC, file)}: ${m[1]}`),
    );
    expect(calls).toEqual([`${language}/naming.ts: '${language}'`]);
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
      .filter((file) => replacementPair.test(read(file)) || acronymList.test(read(file)))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
