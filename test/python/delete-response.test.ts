import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Operation, Model } from '@workos/oagen';
import { defaultSdkBehavior, planOperation } from '@workos/oagen';
import { generateResources } from '../../src/python/resources.js';
import { generateTests } from '../../src/python/tests.js';

// A DELETE operation can declare a response body. `DELETE /vault/v1/keys/{id}`
// returns the date on which the key material is destroyed. The method must
// return that model, as the method of a GET does. A DELETE operation with no
// response body keeps the method that returns None.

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
const deleteWithQuery = makeOp({
  name: 'deleteObject',
  path: '/vault/v1/kv/{id}',
  queryParams: [{ name: 'version_check', type: str, required: false }],
});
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
  return generateResources(services, ctx).find((f) => f.path === 'src/workos/vault/_resource.py')!.content;
}

function tests(operations: Operation[]): string {
  const { spec, ctx } = build(operations);
  return generateTests(spec, ctx).find((f) => f.path === 'tests/test_vault.py')!.content;
}

/**
 * The source of one generated Python method: `nth` selects the sync form (0)
 * or the async form (1), which the emitter writes in two classes.
 */
function method(content: string, name: string, nth = 0): string {
  const pattern = new RegExp(`^    (?:@pytest\\.mark\\.asyncio\\n    )?(?:async )?def ${name}\\(`, 'gm');
  const starts = [...content.matchAll(pattern)].map((m) => m.index);
  const start = starts[nth];
  if (start === undefined) throw new Error(`no method ${name} at position ${nth}`);
  const rest = content.slice(start);
  const end = rest.search(/\n\n+(?=    (?:@|async def |def )|class )/);
  return (end === -1 ? rest : rest.slice(0, end)).trimEnd();
}

/** The request call of a method: all lines after the docstring. */
function body(source: string): string {
  return source.slice(source.lastIndexOf('"""') + 4);
}

describe('python: a DELETE operation that declares a response body', () => {
  it('has a response model in its plan', () => {
    expect(planOperation(deleteWithResponse)).toMatchObject({ isDelete: true, isModelResponse: true });
    expect(planOperation(deleteWithoutResponse)).toMatchObject({ isDelete: true, isModelResponse: false });
  });

  it('returns the response model from the sync method', () => {
    const source = method(resource([deleteWithResponse]), 'delete_key', 0);
    expect(source).toContain('    ) -> DeleteVaultKeyResponse:');
    expect(source).toContain('        Returns:\n            DeleteVaultKeyResponse');
    expect(body(source)).toBe(
      [
        '        return self._client.request(',
        '            method="delete",',
        '            path=("vault", "v1", "keys", str(id)),',
        '            model=DeleteVaultKeyResponse,',
        '            request_options=request_options,',
        '        )',
      ].join('\n'),
    );
  });

  it('returns the response model from the async method', () => {
    const source = method(resource([deleteWithResponse]), 'delete_key', 1);
    expect(source).toContain('    async def delete_key(');
    expect(source).toContain('    ) -> DeleteVaultKeyResponse:');
    expect(body(source)).toBe(
      [
        '        return await self._client.request(',
        '            method="delete",',
        '            path=("vault", "v1", "keys", str(id)),',
        '            model=DeleteVaultKeyResponse,',
        '            request_options=request_options,',
        '        )',
      ].join('\n'),
    );
  });

  it('imports the response model', () => {
    expect(resource([deleteWithResponse])).toContain('from .models import DeleteVaultKeyResponse');
  });

  it('reads the response as the method of a GET with the same model does', () => {
    const content = resource([deleteWithResponse, getWithResponse]);
    const normalize = (source: string) =>
      source
        .replace(/delete_key|get_key_deletion/g, 'method')
        .replace(/DeleteKey|GetKeyDeletion/g, 'Method')
        .replace(/method="(delete|get)"/, 'method="verb"')
        .replace(', "deletion")', ')');
    for (const nth of [0, 1]) {
      expect(normalize(method(content, 'delete_key', nth))).toBe(normalize(method(content, 'get_key_deletion', nth)));
    }
  });

  it('sends the query parameters and returns the response model', () => {
    const source = method(resource([deleteWithQuery]), 'delete_object', 0);
    expect(body(source)).toBe(
      [
        '        params: Dict[str, Any] = {k: v for k, v in {',
        '            "version_check": version_check,',
        '        }.items() if v is not None}',
        '        return self._client.request(',
        '            method="delete",',
        '            path=("vault", "v1", "kv", str(id)),',
        '            params=params,',
        '            model=DeleteVaultKeyResponse,',
        '            request_options=request_options,',
        '        )',
      ].join('\n'),
    );
  });

  it('sends the request body and returns the response model', () => {
    const source = method(
      resource([makeOp({ requestBody: { kind: 'model', name: 'DeleteCriteria' } })]),
      'delete_key',
      0,
    );
    expect(source).toContain('        reason: str,');
    expect(body(source)).toBe(
      [
        '        body: Dict[str, Any] = {',
        '            "reason": reason,',
        '        }',
        '        return self._client.request(',
        '            method="delete",',
        '            path=("vault", "v1", "keys", str(id)),',
        '            body=body,',
        '            model=DeleteVaultKeyResponse,',
        '            request_options=request_options,',
        '        )',
      ].join('\n'),
    );
  });

  it('serves the fixture in the generated sync test and asserts the result', () => {
    expect(method(tests([deleteWithResponse]), 'test_delete_key', 0)).toBe(
      [
        '    def test_delete_key(self, workos, httpx_mock):',
        '        httpx_mock.add_response(',
        '            json=load_fixture("delete_vault_key_response.json"),',
        '        )',
        '        result = workos.vault.delete_key("test_id")',
        '        assert isinstance(result, DeleteVaultKeyResponse)',
        '        assert result.success is True',
        '        request = httpx_mock.get_request()',
        '        assert request.method == "DELETE"',
        '        assert request.url.path.endswith("/vault/v1/keys/test_id")',
      ].join('\n'),
    );
  });

  it('serves the fixture in the generated async test and asserts the result', () => {
    expect(method(tests([deleteWithResponse]), 'test_delete_key', 1)).toBe(
      [
        '    @pytest.mark.asyncio',
        '    async def test_delete_key(self, async_workos, httpx_mock):',
        '        httpx_mock.add_response(json=load_fixture("delete_vault_key_response.json"))',
        '        result = await async_workos.vault.delete_key("test_id")',
        '        assert isinstance(result, DeleteVaultKeyResponse)',
        '        assert result.success is True',
        '        request = httpx_mock.get_request()',
        '        assert request.method == "DELETE"',
        '        assert request.url.path.endswith("/vault/v1/keys/test_id")',
      ].join('\n'),
    );
  });

  it('serves the fixture in the tests that only look at the request', () => {
    // These tests call the method too, and the method deserializes the body.
    const content = tests([deleteWithQuery]);
    for (const name of ['test_delete_object_encodes_query_params', 'test_delete_object_with_request_options']) {
      for (const nth of [0, 1]) {
        const source = method(content, name, nth);
        expect(source).toContain('httpx_mock.add_response(json=load_fixture("delete_vault_key_response.json"))');
        expect(source).not.toContain('status_code=204');
      }
    }
  });
});

describe('python: a DELETE operation with no response body', () => {
  it('returns None from the sync method and from the async method', () => {
    const content = resource([deleteWithoutResponse]);
    const sync = method(content, 'delete_secret', 0);
    expect(sync).toContain('    ) -> None:');
    expect(sync).not.toContain('Returns:');
    expect(body(sync)).toBe(
      [
        '        self._client.request(',
        '            method="delete",',
        '            path=("vault", "v1", "secrets", str(id)),',
        '            request_options=request_options,',
        '        )',
      ].join('\n'),
    );
    const async = method(content, 'delete_secret', 1);
    expect(async).toContain('    ) -> None:');
    expect(body(async)).toBe(
      [
        '        await self._client.request(',
        '            method="delete",',
        '            path=("vault", "v1", "secrets", str(id)),',
        '            request_options=request_options,',
        '        )',
      ].join('\n'),
    );
  });

  it('answers 204 with no body in the generated tests', () => {
    const content = tests([deleteWithoutResponse]);
    expect(method(content, 'test_delete_secret', 0)).toBe(
      [
        '    def test_delete_secret(self, workos, httpx_mock):',
        '        httpx_mock.add_response(status_code=204)',
        '        result = workos.vault.delete_secret("test_id")',
        '        assert result is None',
        '        request = httpx_mock.get_request()',
        '        assert request.method == "DELETE"',
        '        assert request.url.path.endswith("/vault/v1/secrets/test_id")',
      ].join('\n'),
    );
    expect(method(content, 'test_delete_secret', 1)).toBe(
      [
        '    @pytest.mark.asyncio',
        '    async def test_delete_secret(self, async_workos, httpx_mock):',
        '        httpx_mock.add_response(status_code=204)',
        '        result = await async_workos.vault.delete_secret("test_id")',
        '        assert result is None',
        '        request = httpx_mock.get_request()',
        '        assert request.method == "DELETE"',
        '        assert request.url.path.endswith("/vault/v1/secrets/test_id")',
      ].join('\n'),
    );
  });

  it('answers 204 in the tests that only look at the request', () => {
    const content = tests([
      makeOp({
        name: 'deleteSecret',
        path: '/vault/v1/secrets/{id}',
        queryParams: [{ name: 'version_check', type: str, required: false }],
        response: { kind: 'primitive', type: 'unknown' },
      }),
    ]);
    for (const nth of [0, 1]) {
      const source = method(content, 'test_delete_secret_encodes_query_params', nth);
      expect(source).toContain('httpx_mock.add_response(status_code=204)');
      expect(source).not.toContain('load_fixture');
    }
  });
});
