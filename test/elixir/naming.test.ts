import { describe, it, expect } from 'vitest';
import type { EmitterContext } from '@workos/oagen';
import { fileName, moduleName, nsPascal } from '../../src/elixir/naming.js';

const ctxFor = (namespacePascal: string) => ({ namespace: 'workos', namespacePascal }) as EmitterContext;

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
