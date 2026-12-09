import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Operation, Model } from '@workos/oagen';
import { defaultSdkBehavior, planOperation } from '@workos/oagen';
import { generateResources } from '../../src/php/resources.js';
import { generateTests } from '../../src/php/tests.js';

// A DELETE operation can declare a response body. `DELETE /vault/v1/keys/{id}`
// returns the date on which the key material is destroyed. The method must
// return that model, as the method of a GET does. A DELETE operation with no
// response body keeps the method that returns void.

const str = { kind: 'primitive', type: 'string' } as const;

const models: Model[] = [
  {
    name: 'DeleteVaultKeyResponse',
    fields: [
      { name: 'scheduled_deletion', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
      { name: 'success', type: { kind: 'primitive', type: 'boolean' }, required: true },
    ],
  },
  {
    name: 'DeleteCriteria',
    fields: [{ name: 'reason', type: str, required: true }],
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
  return { spec, services, ctx: { namespace: 'workos', namespacePascal: 'WorkOS', spec } };
}

function resource(operations: Operation[]): string {
  const { services, ctx } = build(operations);
  return generateResources(services, ctx).find((f) => f.path === 'lib/Service/Vault.php')!.content;
}

function tests(operations: Operation[]): string {
  const { spec, ctx } = build(operations);
  return generateTests(spec, ctx).find((f) => f.path === 'tests/Service/VaultTest.php')!.content;
}

/** The source of one generated PHP method, from its signature to its closing brace. */
function method(content: string, name: string): string {
  const signatureStart = `    public function ${name}(`;
  const start = content.indexOf(signatureStart);
  if (start === -1) throw new Error(`no method named ${name}`);
  const end = content.indexOf('\n    }', start);
  return content.slice(start, end + '\n    }'.length);
}

describe('php: a DELETE operation that declares a response body', () => {
  it('has a response model in its plan', () => {
    expect(planOperation(deleteWithResponse)).toMatchObject({ isDelete: true, isModelResponse: true });
    expect(planOperation(deleteWithoutResponse)).toMatchObject({ isDelete: true, isModelResponse: false });
  });

  it('returns the response model', () => {
    const content = resource([deleteWithResponse]);
    expect(method(content, 'deleteKey')).toBe(
      [
        '    public function deleteKey(',
        '        string $id,',
        '        ?\\WorkOS\\RequestOptions $options = null,',
        '    ): \\WorkOS\\Resource\\DeleteVaultKeyResponse {',
        '        $response = $this->client->request(',
        "            method: 'DELETE',",
        "            path: 'vault/v1/keys/' . rawurlencode($id),",
        '            options: $options,',
        '        );',
        '        return DeleteVaultKeyResponse::fromArray($response);',
        '    }',
      ].join('\n'),
    );
    expect(content).toContain('     * @return \\WorkOS\\Resource\\DeleteVaultKeyResponse');
    expect(content).toContain('use WorkOS\\Resource\\DeleteVaultKeyResponse;');
  });

  it('reads the response as the method of a GET with the same model does', () => {
    const content = resource([deleteWithResponse, getWithResponse]);
    const normalize = (source: string) =>
      source
        .replace(/deleteKey|getKeyDeletion/, 'method')
        .replace(/method: '(DELETE|GET)'/, "method: 'VERB'")
        .replace(" . '/deletion'", '');
    expect(normalize(method(content, 'deleteKey'))).toBe(normalize(method(content, 'getKeyDeletion')));
  });

  it('sends the query parameters and returns the response model', () => {
    const content = resource([
      makeOp({
        name: 'deleteObject',
        path: '/vault/v1/kv/{id}',
        queryParams: [{ name: 'version_check', type: str, required: false }],
      }),
    ]);
    expect(method(content, 'deleteObject')).toBe(
      [
        '    public function deleteObject(',
        '        string $id,',
        '        ?string $versionCheck = null,',
        '        ?\\WorkOS\\RequestOptions $options = null,',
        '    ): \\WorkOS\\Resource\\DeleteVaultKeyResponse {',
        '        $query = array_filter([',
        "            'version_check' => $versionCheck,",
        '        ], fn ($v) => $v !== null);',
        '        $response = $this->client->request(',
        "            method: 'DELETE',",
        "            path: 'vault/v1/kv/' . rawurlencode($id),",
        '            query: $query,',
        '            options: $options,',
        '        );',
        '        return DeleteVaultKeyResponse::fromArray($response);',
        '    }',
      ].join('\n'),
    );
  });

  it('sends the request body and returns the response model', () => {
    const op = makeOp({ requestBody: { kind: 'model', name: 'DeleteCriteria' } });
    const source = method(resource([op]), 'deleteKey');
    expect(source).toContain("            'reason' => $reason,");
    expect(source).toContain('            body: $body,');
    expect(source).toContain('        $response = $this->client->request(');
    expect(source).toContain('        return DeleteVaultKeyResponse::fromArray($response);');

    // The generated test asserts the body, as the test of a DELETE that
    // returns nothing does.
    const test = method(tests([op]), 'testDeleteKey');
    expect(test).toContain("$this->assertSame('DELETE', $request->getMethod());");
    expect(test).toContain("$this->assertSame('test_value', $body['reason']);");
  });

  it('serves the fixture in the generated test and asserts the result', () => {
    const content = tests([deleteWithResponse]);
    expect(method(content, 'testDeleteKey')).toBe(
      [
        '    public function testDeleteKey(): void',
        '    {',
        "        $fixture = $this->loadFixture('delete_vault_key_response');",
        "        $client = $this->createMockClient([['status' => 200, 'body' => $fixture]]);",
        "        $result = $client->vault()->deleteKey('test_id');",
        '        $this->assertInstanceOf(\\WorkOS\\Resource\\DeleteVaultKeyResponse::class, $result);',
        '        $this->assertIsArray($result->toArray());',
        '        $request = $this->getLastRequest();',
        "        $this->assertSame('DELETE', $request->getMethod());",
        "        $this->assertStringEndsWith('vault/v1/keys/test_id', $request->getUri()->getPath());",
        '    }',
      ].join('\n'),
    );
  });
});

describe('php: a DELETE operation with no response body', () => {
  it('returns void', () => {
    const content = resource([deleteWithoutResponse]);
    expect(method(content, 'deleteSecret')).toBe(
      [
        '    public function deleteSecret(',
        '        string $id,',
        '        ?\\WorkOS\\RequestOptions $options = null,',
        '    ): void {',
        '        $this->client->request(',
        "            method: 'DELETE',",
        "            path: 'vault/v1/secrets/' . rawurlencode($id),",
        '            options: $options,',
        '        );',
        '    }',
      ].join('\n'),
    );
    expect(content).toContain('     * @return void');
  });

  it('answers 204 with no body in the generated test', () => {
    const content = tests([deleteWithoutResponse]);
    expect(method(content, 'testDeleteSecret')).toBe(
      [
        '    public function testDeleteSecret(): void',
        '    {',
        "        $client = $this->createMockClient([['status' => 204]]);",
        "        $client->vault()->deleteSecret('test_id');",
        '        $request = $this->getLastRequest();',
        "        $this->assertSame('DELETE', $request->getMethod());",
        "        $this->assertStringEndsWith('vault/v1/secrets/test_id', $request->getUri()->getPath());",
        '    }',
      ].join('\n'),
    );
  });

  it('asserts the request body in the generated test', () => {
    const op = makeOp({
      name: 'deleteSecret',
      path: '/vault/v1/secrets/{id}',
      requestBody: { kind: 'model', name: 'DeleteCriteria' },
      response: { kind: 'primitive', type: 'unknown' },
    });
    const test = method(tests([op]), 'testDeleteSecret');
    expect(test).toContain("$client = $this->createMockClient([['status' => 204]]);");
    expect(test).toContain("$this->assertSame('test_value', $body['reason']);");
  });
});
