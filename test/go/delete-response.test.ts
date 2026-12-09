import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Operation, Model } from '@workos/oagen';
import { defaultSdkBehavior, planOperation } from '@workos/oagen';
import { generateResources } from '../../src/go/resources.js';
import { generateTests } from '../../src/go/tests.js';

// A DELETE operation can declare a response body. `DELETE /vault/v1/keys/{id}`
// returns the date on which the key material is destroyed. The method must
// return that model, as the method of a GET does. A DELETE operation with no
// response body keeps the method that returns only an error.

const models: Model[] = [
  {
    name: 'DeleteVaultKeyResponse',
    fields: [
      { name: 'scheduled_deletion', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
      { name: 'success', type: { kind: 'primitive', type: 'boolean' }, required: true },
    ],
  },
];

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    name: 'deleteKey',
    httpMethod: 'delete',
    path: '/vault/v1/keys/{id}',
    pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
    queryParams: [],
    headerParams: [],
    requestBody: undefined,
    response: { kind: 'model', name: 'DeleteVaultKeyResponse' },
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

const deleteWithResponse = makeOp({});
const deleteWithoutResponse = makeOp({
  name: 'deleteObject',
  path: '/vault/v1/objects/{id}',
  response: { kind: 'primitive', type: 'unknown' },
});
const getWithResponse = makeOp({ name: 'getKeyDeletion', httpMethod: 'get', path: '/vault/v1/keys/{id}/deletion' });

function build(operations: Operation[]): { spec: ApiSpec; ctx: EmitterContext; services: Service[] } {
  const services: Service[] = [{ name: 'Vault', operations }];
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return { spec, services, ctx: { namespace: 'workos', namespacePascal: 'WorkOS', spec } };
}

/** The source of one generated Go function, from its signature to its closing brace. */
function goFunc(content: string, signatureStart: string): string {
  const start = content.indexOf(signatureStart);
  if (start === -1) throw new Error(`no function starts with ${signatureStart}`);
  const end = content.indexOf('\n}\n', start);
  return content.slice(start, end === -1 ? undefined : end + 2);
}

function resource(operations: Operation[]): string {
  const { services, ctx } = build(operations);
  return generateResources(services, ctx).find((f) => f.path === 'vault.go')!.content;
}

function tests(operations: Operation[]): string {
  const { spec, ctx } = build(operations);
  return generateTests(spec, ctx).find((f) => f.path === 'vault_test.go')!.content;
}

describe('go: a DELETE operation that declares a response body', () => {
  it('has a response model in its plan', () => {
    expect(planOperation(deleteWithResponse)).toMatchObject({
      isDelete: true,
      isModelResponse: true,
      responseModelName: 'DeleteVaultKeyResponse',
    });
    expect(planOperation(deleteWithoutResponse)).toMatchObject({
      isDelete: true,
      isModelResponse: false,
      responseModelName: null,
    });
  });

  it('returns the response model', () => {
    const content = resource([deleteWithResponse]);
    expect(goFunc(content, 'func (s *VaultService) DeleteKey(')).toBe(
      [
        'func (s *VaultService) DeleteKey(ctx context.Context, id string, opts ...RequestOption) (*DeleteVaultKeyResponse, error) {',
        '\tvar result DeleteVaultKeyResponse',
        '\t_, err := s.client.request(ctx, "DELETE", fmt.Sprintf("/vault/v1/keys/%s", url.PathEscape(id)), nil, nil, &result, opts)',
        '\tif err != nil {',
        '\t\treturn nil, err',
        '\t}',
        '\treturn &result, nil',
        '}',
      ].join('\n'),
    );
  });

  it('reads the response as the method of a GET with the same model does', () => {
    const content = resource([deleteWithResponse, getWithResponse]);
    const del = goFunc(content, 'func (s *VaultService) DeleteKey(');
    const get = goFunc(content, 'func (s *VaultService) GetKeyDeletion(');
    const normalize = (fn: string) =>
      fn
        .replace(/DeleteKey|GetKeyDeletion/, 'Method')
        .replace(/"(DELETE|GET)"/, '"VERB"')
        .replace('/vault/v1/keys/%s/deletion', '/vault/v1/keys/%s');
    expect(normalize(del)).toBe(normalize(get));
  });

  it('sends the query parameters and returns the response model', () => {
    const content = resource([
      makeOp({
        name: 'deleteObject',
        path: '/vault/v1/kv/{id}',
        queryParams: [{ name: 'version_check', type: { kind: 'primitive', type: 'string' }, required: false }],
      }),
    ]);
    const fn = goFunc(content, 'func (s *VaultService) DeleteObject(');
    expect(fn).toContain('params *VaultDeleteObjectParams, opts ...RequestOption) (*DeleteVaultKeyResponse, error) {');
    expect(fn).toContain(
      '_, err := s.client.request(ctx, "DELETE", fmt.Sprintf("/vault/v1/kv/%s", url.PathEscape(id)), params, nil, &result, opts)',
    );
  });

  it('serves the fixture in the generated test and asserts the result', () => {
    const content = tests([deleteWithResponse]);
    const fn = goFunc(content, 'func TestVault_DeleteKey(');
    expect(fn).toContain('require.Equal(t, "DELETE", r.Method)');
    expect(fn).toContain('w.WriteHeader(http.StatusOK)');
    expect(fn).toContain('fixture, err := os.ReadFile("testdata/delete_vault_key_response.json")');
    expect(fn).toContain('w.Write(fixture)');
    expect(fn).toContain('result, err := client.Vault().DeleteKey(context.Background(), "test_id")');
    expect(fn).toContain('require.NotNil(t, result)');
    expect(fn).not.toContain('StatusNoContent');
  });

  it('takes two return values in the generated error tests', () => {
    // The first operation of the service is the sample of the error tests.
    const content = tests([deleteWithResponse]);
    for (const name of ['Error401', 'Error404', 'Error422']) {
      const fn = goFunc(content, `func TestVault_${name}(`);
      expect(fn).toContain('_, err := client.Vault().DeleteKey(context.Background(), "test_id")');
    }
  });
});

describe('go: a DELETE operation with no response body', () => {
  it('returns only an error', () => {
    const content = resource([deleteWithoutResponse]);
    expect(goFunc(content, 'func (s *VaultService) DeleteObject(')).toBe(
      [
        'func (s *VaultService) DeleteObject(ctx context.Context, id string, opts ...RequestOption) error {',
        '\t_, err := s.client.request(ctx, "DELETE", fmt.Sprintf("/vault/v1/objects/%s", url.PathEscape(id)), nil, nil, nil, opts)',
        '\treturn err',
        '}',
      ].join('\n'),
    );
  });

  it('answers 204 with no body in the generated test', () => {
    const content = tests([deleteWithoutResponse]);
    const fn = goFunc(content, 'func TestVault_DeleteObject(');
    expect(fn).toContain('w.WriteHeader(http.StatusNoContent)');
    expect(fn).toContain('err := client.Vault().DeleteObject(context.Background(), "test_id")');
    expect(fn).not.toContain('os.ReadFile');
    expect(fn).not.toContain('result');
  });

  it('takes one return value in the generated error tests', () => {
    const content = tests([deleteWithoutResponse]);
    for (const name of ['Error401', 'Error404', 'Error422']) {
      const fn = goFunc(content, `func TestVault_${name}(`);
      expect(fn).toContain('err := client.Vault().DeleteObject(context.Background(), "test_id")');
      expect(fn).not.toContain('_, err :=');
    }
  });
});
