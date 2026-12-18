import { describe, it, expect } from 'vitest';
import type { EmitterContext } from '@workos/oagen';
import { fieldName, fileName, moduleName, nsPascal, paramKey, varName } from '../../src/elixir/naming.js';

const ctxFor = (namespacePascal: string) => ({ namespace: 'workos', namespacePascal }) as EmitterContext;

describe('elixir request params keys', () => {
  it('keeps a reserved word, because the runtime sends the key as it is', () => {
    expect(paramKey('after')).toBe('after');
    expect(paramKey('end')).toBe('end');
    expect(paramKey('organization_id')).toBe('organization_id');
  });

  it('keeps the casing of the wire name', () => {
    expect(paramKey('organizationId')).toBe('organizationId');
  });

  it('quotes a name that is not a plain atom', () => {
    expect(paramKey('filter[name]')).toBe('"filter[name]"');
    expect(paramKey('x-request-id')).toBe('"x-request-id"');
    expect(paramKey('Limit')).toBe('"Limit"');
  });

  it('leaves the reserved-word guard on variables', () => {
    expect(varName('after')).toBe('after_');
  });
});

describe('elixir struct field names', () => {
  it('keeps a reserved word, because a field is an atom, a keyword key or a name after a dot', () => {
    expect(fieldName('after')).toBe('after');
    expect(fieldName('end')).toBe('end');
    expect(fieldName('use')).toBe('use');
  });

  it('changes the name to snake_case', () => {
    expect(fieldName('organizationId')).toBe('organization_id');
  });
});

describe('elixir acronym casing (oagen-emitters#207)', () => {
  it('takes the acronyms from the shared set', () => {
    expect(moduleName('AuthenticationMfaFailed')).toBe('AuthenticationMFAFailed');
    expect(moduleName('CorsOriginResponse')).toBe('CORSOriginResponse');
    expect(moduleName('CreateConnectionOidcOptions')).toBe('CreateConnectionOIDCOptions');
    expect(fileName('CorsOriginResponse')).toBe('cors_origin_response');
  });

  it('writes the root module as WorkOS for a lowercase namespace', () => {
    expect(nsPascal(ctxFor('workos'))).toBe('WorkOS');
    expect(nsPascal(ctxFor('acme'))).toBe('Acme');
  });

  it('keeps the casing of a namespace that has capitals', () => {
    expect(nsPascal(ctxFor('WorkOS'))).toBe('WorkOS');
    expect(nsPascal(ctxFor('AcmeAPI'))).toBe('AcmeAPI');
  });

  it('gives the brand its spelling in a namespace that has capitals', () => {
    // The runtime modules are under `WorkOS`. `Workos.Client` does not exist.
    expect(nsPascal(ctxFor('Workos'))).toBe('WorkOS');
  });
});
