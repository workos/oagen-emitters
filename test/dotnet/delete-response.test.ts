import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Operation, Model } from '@workos/oagen';
import { defaultSdkBehavior, planOperation } from '@workos/oagen';
import { generateResources } from '../../src/dotnet/resources.js';
import { generateTests } from '../../src/dotnet/tests.js';
import { primeEnumAliases } from '../../src/dotnet/enums.js';

// A DELETE operation can declare a response body. `DELETE /vault/v1/keys/{id}`
// returns the date on which the key material is destroyed. The method must
// return that model, as the method of a GET does. A DELETE operation with no
// response body keeps the method that returns a bare Task.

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

function build(services: Service[], extra: Partial<EmitterContext> = {}): { spec: ApiSpec; ctx: EmitterContext } {
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return { spec, ctx: { namespace: 'workos', namespacePascal: 'WorkOS', spec, ...extra } };
}

function resource(operations: Operation[], serviceName = 'Vault'): string {
  const services: Service[] = [{ name: serviceName, operations }];
  primeEnumAliases([]);
  return generateResources(services, build(services).ctx).find((f) => f.path.endsWith(`${serviceName}Service.cs`))!
    .content;
}

function tests(operations: Operation[]): string {
  const services: Service[] = [{ name: 'Vault', operations }];
  const { spec, ctx } = build(services);
  primeEnumAliases([]);
  return generateTests(spec, ctx).find((f) => f.path === 'Tests/VaultServiceTest.cs')!.content;
}

/** The source of one generated C# member, from its signature to its closing brace. */
function member(content: string, signatureStart: string): string {
  const start = content.indexOf(signatureStart);
  if (start === -1) throw new Error(`no member starts with ${signatureStart}`);
  const end = content.indexOf('\n        }', start);
  return content.slice(start, end + '\n        }'.length);
}

describe('dotnet: a DELETE operation that declares a response body', () => {
  it('has a response model in its plan', () => {
    expect(planOperation(deleteWithResponse)).toMatchObject({ isDelete: true, isModelResponse: true });
    expect(planOperation(deleteWithoutResponse)).toMatchObject({ isDelete: true, isModelResponse: false });
  });

  it('returns the response model from the async method', () => {
    const content = resource([deleteWithResponse]);
    expect(member(content, 'public virtual async Task<DeleteVaultKeyResponse> DeleteKeyAsync(')).toBe(
      [
        'public virtual async Task<DeleteVaultKeyResponse> DeleteKeyAsync(string id, RequestOptions? requestOptions = null, CancellationToken cancellationToken = default)',
        '        {',
        '            var request = new WorkOSRequest',
        '            {',
        '                Method = HttpMethod.Delete,',
        '                Path = $"/vault/v1/keys/{Uri.EscapeDataString(id)}",',
        '                RequestOptions = requestOptions,',
        '            };',
        '            return await this.Client.MakeAPIRequest<DeleteVaultKeyResponse>(request, cancellationToken);',
        '        }',
      ].join('\n'),
    );
    expect(content).toContain('/// <returns>The <see cref="DeleteVaultKeyResponse"/> result.</returns>');
    // The hand-maintained Service has no generic DeleteAsync<T>.
    expect(content).not.toContain('DeleteAsync<');
    expect(content).not.toContain('this.DeleteAsync(');
  });

  it('returns the response model from the compatibility wrapper', () => {
    const content = resource([deleteWithResponse]);
    expect(member(content, 'public virtual Task<DeleteVaultKeyResponse> DeleteKey(')).toBe(
      [
        'public virtual Task<DeleteVaultKeyResponse> DeleteKey(string id, RequestOptions? requestOptions = null, CancellationToken cancellationToken = default)',
        '        {',
        '            return this.DeleteKeyAsync(id, requestOptions, cancellationToken);',
        '        }',
      ].join('\n'),
    );
  });

  it('sends the options and returns the response model', () => {
    const content = resource([
      makeOp({
        name: 'deleteObject',
        path: '/vault/v1/kv/{id}',
        queryParams: [{ name: 'version_check', type: str, required: false }],
      }),
    ]);
    const method = member(content, 'public virtual async Task<DeleteVaultKeyResponse> DeleteObjectAsync(');
    expect(method).toContain('DeleteObjectAsync(string id, VaultDeleteObjectOptions? options = null, ');
    expect(method).toContain('                Method = HttpMethod.Delete,');
    expect(method).toContain('                Options = options,');
    expect(method).toContain(
      'return await this.Client.MakeAPIRequest<DeleteVaultKeyResponse>(request, cancellationToken);',
    );
  });

  it('does not let a DeleteAsync that returns a model capture the helper calls of other methods', () => {
    // DeleteAsync(string, string, ...) hides Service.DeleteAsync from the
    // 4-argument helper call of a sibling, whatever its return type is.
    const twoParams = [
      { name: 'organization_id', type: str, required: true },
      { name: 'contact_id', type: str, required: true },
    ];
    const content = resource(
      [
        makeOp({
          name: 'delete',
          path: '/organizations/{organization_id}/it_contacts/{contact_id}',
          pathParams: twoParams,
        }),
        makeOp({
          name: 'deleteInvitation',
          path: '/organizations/{organization_id}/it_contacts/{contact_id}/invitation',
          pathParams: twoParams,
          response: { kind: 'primitive', type: 'unknown' },
        }),
      ],
      'OrganizationsItContacts',
    );
    expect(content).toContain(
      'public virtual async Task<DeleteVaultKeyResponse> DeleteAsync(string organizationId, string contactId, ',
    );
    expect(content).toContain(
      'await base.DeleteAsync($"/organizations/{Uri.EscapeDataString(organizationId)}/it_contacts/{Uri.EscapeDataString(contactId)}/invitation", null, requestOptions, cancellationToken);',
    );
    expect(content).not.toContain('await this.DeleteAsync(');
  });

  it('returns the response model from a union-split wrapper', () => {
    const op = makeOp({
      name: 'revoke',
      path: '/grants/{id}/revoke',
      requestBody: { kind: 'model', name: 'DeleteCriteria' },
    });
    const services: Service[] = [{ name: 'Grants', operations: [op] }];
    const wrapper = {
      name: 'revoke_with_reason',
      targetVariant: 'DeleteCriteria',
      defaults: {},
      inferFromClient: [],
      exposedParams: ['reason'],
      optionalParams: [],
      responseModelName: 'DeleteVaultKeyResponse',
    };
    const resolvedOperations = [
      { service: services[0], operation: op, methodName: op.name, mountOn: 'Grants', wrappers: [wrapper] },
    ] as never;
    primeEnumAliases([]);
    const content = generateResources(services, build(services, { resolvedOperations }).ctx).find((f) =>
      f.path.endsWith('GrantsService.cs'),
    )!.content;
    expect(member(content, 'public async Task<DeleteVaultKeyResponse> RevokeWithReasonAsync(')).toBe(
      [
        'public async Task<DeleteVaultKeyResponse> RevokeWithReasonAsync(string id, RevokeWithReasonOptions options, RequestOptions? requestOptions = null, CancellationToken cancellationToken = default)',
        '        {',
        '            var request = new WorkOSRequest',
        '            {',
        '                Method = HttpMethod.Delete,',
        '                Path = $"/grants/{Uri.EscapeDataString(id)}/revoke",',
        '                Options = options,',
        '                RequestOptions = requestOptions,',
        '            };',
        '            return await this.Client.MakeAPIRequest<DeleteVaultKeyResponse>(request, cancellationToken);',
        '        }',
      ].join('\n'),
    );
    expect(content).not.toContain('DeleteAsync<');
  });

  it('serves the fixture in the generated test and asserts the result', () => {
    const content = tests([deleteWithResponse]);
    expect(member(content, 'public async Task TestDeleteKeyAsync()')).toBe(
      [
        'public async Task TestDeleteKeyAsync()',
        '        {',
        '            var fixture = System.IO.File.ReadAllText("testdata/delete_vault_key_response.json");',
        '            this.httpMock.MockResponse(HttpMethod.Delete, "/vault/v1/keys/test_id", HttpStatusCode.OK, fixture);',
        '            var result = await this.service.DeleteKeyAsync("test_id");',
        '            Assert.NotNull(result);',
        '            this.httpMock.AssertRequestWasMade(HttpMethod.Delete, "/vault/v1/keys/test_id");',
        '        }',
      ].join('\n'),
    );
  });

  it('does not assert a request body in the generated test, because the client sends none for DELETE', () => {
    const content = tests([makeOp({ requestBody: { kind: 'model', name: 'DeleteCriteria' } })]);
    const test = member(content, 'public async Task TestDeleteKeyAsync()');
    expect(test).toContain('HttpStatusCode.OK, fixture);');
    expect(test).toContain('Assert.NotNull(result);');
    expect(test).not.toContain('AssertRequestBodyContainsAsync');
  });
});

describe('dotnet: a DELETE operation with no response body', () => {
  it('returns a bare Task from the async method', () => {
    const content = resource([deleteWithoutResponse]);
    expect(member(content, 'public virtual async Task DeleteSecretAsync(')).toBe(
      [
        'public virtual async Task DeleteSecretAsync(string id, RequestOptions? requestOptions = null, CancellationToken cancellationToken = default)',
        '        {',
        '            await this.DeleteAsync($"/vault/v1/secrets/{Uri.EscapeDataString(id)}", null, requestOptions, cancellationToken);',
        '        }',
      ].join('\n'),
    );
    expect(content).not.toContain('<returns>');
  });

  it('returns a bare Task from the compatibility wrapper', () => {
    const content = resource([deleteWithoutResponse]);
    expect(member(content, 'public virtual Task DeleteSecret(')).toBe(
      [
        'public virtual Task DeleteSecret(string id, RequestOptions? requestOptions = null, CancellationToken cancellationToken = default)',
        '        {',
        '            return this.DeleteSecretAsync(id, requestOptions, cancellationToken);',
        '        }',
      ].join('\n'),
    );
  });

  it('answers 204 with no body in the generated test', () => {
    const content = tests([deleteWithoutResponse]);
    expect(member(content, 'public async Task TestDeleteSecretAsync()')).toBe(
      [
        'public async Task TestDeleteSecretAsync()',
        '        {',
        '            this.httpMock.MockResponse(HttpMethod.Delete, "/vault/v1/secrets/test_id", HttpStatusCode.NoContent, "");',
        '            await this.service.DeleteSecretAsync("test_id");',
        '            this.httpMock.AssertRequestWasMade(HttpMethod.Delete, "/vault/v1/secrets/test_id");',
        '        }',
      ].join('\n'),
    );
  });
});
