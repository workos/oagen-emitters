import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Operation, Model, ResolvedOperation } from '@workos/oagen';
import { defaultSdkBehavior, planOperation, toSnakeCase } from '@workos/oagen';
import { generateResources } from '../../src/ruby/resources.js';
import { generateRbiFiles } from '../../src/ruby/rbi.js';
import { generateTests } from '../../src/ruby/tests.js';

// A DELETE operation can declare a response body. `DELETE /vault/v1/keys/{id}`
// returns the date on which the key material is destroyed. The method must
// return that model, as the method of a GET does. A DELETE operation with no
// response body keeps the method that returns nil.
//
// The Ruby emitter reads `op.response` and never the HTTP method, so it
// always did this. These tests hold that behavior in place, because the other
// emitters dropped the response body of each DELETE operation.

const str = { kind: 'primitive', type: 'string' } as const;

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
    pathParams: [{ name: 'id', type: str, required: true }],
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
  name: 'deleteSecret',
  path: '/vault/v1/secrets/{id}',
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
  const resolvedOperations: ResolvedOperation[] = operations.map((operation) => ({
    operation,
    service: services[0],
    methodName: toSnakeCase(operation.name),
    mountOn: 'Vault',
    defaults: {},
    inferFromClient: [],
    urlBuilder: false,
  }));
  return { spec, services, ctx: { namespace: 'workos', namespacePascal: 'WorkOS', spec, resolvedOperations } };
}

function resource(operations: Operation[]): string {
  const { services, ctx } = build(operations);
  return generateResources(services, ctx).find((f) => f.path === 'lib/workos/vault.rb')!.content;
}

function rbi(operations: Operation[]): string {
  const { spec, ctx } = build(operations);
  return generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/vault.rbi')!.content;
}

function tests(operations: Operation[]): string {
  const { spec, ctx } = build(operations);
  return generateTests(spec, ctx).find((f) => f.path === 'test/workos/test_vault.rb')!.content;
}

/** The source of one generated Ruby method, from `def` to its `end`. */
function method(content: string, name: string, indent = '    '): string {
  const start = content.indexOf(`${indent}def ${name}`);
  if (start === -1) throw new Error(`no method named ${name}`);
  const end = content.indexOf(`\n${indent}end`, start);
  return content.slice(start, end + `\n${indent}end`.length);
}

describe('ruby: a DELETE operation that declares a response body', () => {
  it('has a response model in its plan', () => {
    expect(planOperation(deleteWithResponse)).toMatchObject({ isDelete: true, isModelResponse: true });
    expect(planOperation(deleteWithoutResponse)).toMatchObject({ isDelete: true, isModelResponse: false });
  });

  it('returns the response model', () => {
    const content = resource([deleteWithResponse]);
    expect(method(content, 'delete_key')).toBe(
      [
        '    def delete_key(',
        '      id:,',
        '      request_options: {}',
        '    )',
        '      response = @client.request(',
        '        method: :delete,',
        '        path: "/vault/v1/keys/#{WorkOS::Util.encode_path(id)}",',
        '        auth: true,',
        '        request_options: request_options',
        '      )',
        '      result = WorkOS::DeleteVaultKeyResponse.new(response.body)',
        '      result.last_response = WorkOS::Types::ApiResponse.new(http_status: response.code.to_i, http_headers: response.each_header.to_h, request_id: response["x-request-id"])',
        '      result',
        '    end',
      ].join('\n'),
    );
    expect(content).toContain('    # @return [WorkOS::DeleteVaultKeyResponse]\n    def delete_key(');
  });

  it('reads the response as the method of a GET with the same model does', () => {
    const content = resource([deleteWithResponse, getWithResponse]);
    const normalize = (source: string) =>
      source
        .replace(/delete_key|get_key_deletion/, 'method')
        .replace(/method: :(delete|get)/, 'method: :verb')
        .replace('/deletion"', '"');
    expect(normalize(method(content, 'delete_key'))).toBe(normalize(method(content, 'get_key_deletion')));
  });

  it('declares the response model in the RBI signature', () => {
    const content = rbi([deleteWithResponse]);
    expect(content).toContain(
      [
        '    sig do',
        '      params(',
        '        id: String,',
        '        request_options: T::Hash[Symbol, T.untyped]',
        '      ).returns(WorkOS::DeleteVaultKeyResponse)',
        '    end',
        '    def delete_key(id:, request_options: {}); end',
      ].join('\n'),
    );
  });

  it('asserts a result in the generated test, as the test of a GET does', () => {
    const content = tests([deleteWithResponse, getWithResponse]);
    expect(method(content, 'test_delete_key_returns_expected_result', '  ')).toBe(
      [
        '  def test_delete_key_returns_expected_result',
        '    stub_request(:delete, %r{\\Ahttps://api\\.workos\\.com/vault/v1/keys/stub(\\?|\\z)})',
        '      .to_return(body: "{}", status: 200)',
        '    result = @client.vault.delete_key(id: "stub")',
        '    refute_nil result',
        '  end',
      ].join('\n'),
    );
    expect(method(content, 'test_get_key_deletion_returns_expected_result', '  ')).toContain('    refute_nil result');
  });
});

describe('ruby: a DELETE operation with no response body', () => {
  it('returns nil', () => {
    const content = resource([deleteWithoutResponse]);
    expect(method(content, 'delete_secret')).toBe(
      [
        '    def delete_secret(',
        '      id:,',
        '      request_options: {}',
        '    )',
        '      response = @client.request(',
        '        method: :delete,',
        '        path: "/vault/v1/secrets/#{WorkOS::Util.encode_path(id)}",',
        '        auth: true,',
        '        request_options: request_options',
        '      )',
        '      nil',
        '    end',
      ].join('\n'),
    );
    expect(content).toContain('    # @return [void]\n    def delete_secret(');
  });

  it('declares NilClass in the RBI signature', () => {
    const content = rbi([deleteWithoutResponse]);
    expect(content).toContain(
      ['      ).returns(NilClass)', '    end', '    def delete_secret(id:, request_options: {}); end'].join('\n'),
    );
  });

  it('asserts nil in the generated test', () => {
    const content = tests([deleteWithoutResponse]);
    expect(method(content, 'test_delete_secret_returns_expected_result', '  ')).toBe(
      [
        '  def test_delete_secret_returns_expected_result',
        '    stub_request(:delete, %r{\\Ahttps://api\\.workos\\.com/vault/v1/secrets/stub(\\?|\\z)})',
        '      .to_return(body: "{}", status: 200)',
        '    result = @client.vault.delete_secret(id: "stub")',
        '    assert_nil result',
        '  end',
      ].join('\n'),
    );
  });
});
