import { describe, expect, it } from 'vitest';
import { planOperation, type Operation } from '@workos/oagen';
import { generateResources } from '../../src/ios/resources.js';
import { generateTests } from '../../src/ios/tests.js';
import {
  asGet,
  deleteKeyOp,
  deleteObjectOp,
  deleteResponseCtx,
  deleteResponseSpec,
  deleteSecretOp,
  generatedFile,
  serviceOf,
} from '../shared/delete-response-fixture.js';

const RESOURCE = 'Sources/WorkOS/Resources/Vault.swift';
const TEST = 'Tests/WorkOSTests/VaultTests.swift';

/** The resource struct and the test suite that the emitter writes for one operation. */
function generate(op: Operation): { resource: string; test: string } {
  const services = [serviceOf(op)];
  const ctx = deleteResponseCtx(services);
  return {
    resource: generatedFile(generateResources(services, ctx), RESOURCE),
    test: generatedFile(generateTests(deleteResponseSpec(services), ctx), TEST),
  };
}

// The iOS SDK is a public-client SDK, and the public-client surface of the
// WorkOS spec has no DELETE operation today. These tests hold the rule for the
// day it gets one, and for a full-surface run.
describe('ios: a DELETE operation that declares a response body', () => {
  it('has its response model in the plan', () => {
    // The emitter reads `plan.responseModelName`. oagen gave null for each
    // DELETE operation before oagen#890.
    expect(planOperation(deleteKeyOp).responseModelName).toBe('DeleteVaultKeyResponse');
    expect(planOperation(deleteSecretOp).responseModelName).toBeNull();
  });

  it('returns the response model', () => {
    const { resource } = generate(deleteKeyOp);

    expect(resource).toContain(
      [
        '    public func deleteKey(',
        '        id: String,',
        '        requestOptions: RequestOptions? = nil',
        '    ) async throws -> DeleteVaultKeyResponse {',
      ].join('\n'),
    );
    expect(resource).toContain(
      ['        return try await transport.request(', '            method: "DELETE",'].join('\n'),
    );
    expect(resource).toContain('            as: DeleteVaultKeyResponse.self');
    expect(resource).not.toContain('requestVoid');
  });

  it('keeps the query parameters of the operation', () => {
    const { resource } = generate(deleteObjectOp);

    expect(resource).toContain('    ) async throws -> DeleteObjectResponse {');
    expect(resource).toContain('            query.append(URLQueryItem(name: "version_check", value: versionCheck))');
    expect(resource).toContain('            as: DeleteObjectResponse.self');
  });

  it('serves the model in the test and decodes the returned object', () => {
    const { test } = generate(deleteKeyOp);

    expect(test).toContain(
      [
        '    @Test func deleteKeySendsExpectedRequest() async throws {',
        '        let (client, recorder) = makeTestClient(responding: #"{"scheduled_deletion":"2024-06-22T10:30:00.000Z","success":true}"#)',
        '        let result = try await client.vault.deleteKey(id: "sample-id")',
      ].join('\n'),
    );
    expect(test).toContain('        #expect(request.httpMethod == "DELETE")');
    // The model has no string `id`, so the test holds the decoded value only.
    expect(test).toContain('        _ = result');
  });

  it('writes the method and the test that a GET with the same model has', () => {
    for (const op of [deleteKeyOp, deleteObjectOp]) {
      const asDelete = generate(op);
      const asGetTwin = generate(asGet(op));

      expect(asDelete.resource.replaceAll('"DELETE"', '"GET"')).toBe(asGetTwin.resource);
      expect(asDelete.test.replaceAll('"DELETE"', '"GET"')).toBe(asGetTwin.test);
    }
  });
});

describe('ios: a DELETE operation that declares no response body', () => {
  it('returns nothing', () => {
    const { resource } = generate(deleteSecretOp);

    expect(resource).toContain(
      [
        '    public func deleteSecret(',
        '        id: String,',
        '        requestOptions: RequestOptions? = nil',
        '    ) async throws {',
      ].join('\n'),
    );
    expect(resource).toContain(
      ['        try await transport.requestVoid(', '            method: "DELETE",'].join('\n'),
    );
    expect(resource).not.toContain('transport.request(');
  });

  it('serves an empty object in the test and binds no result', () => {
    const { test } = generate(deleteSecretOp);

    expect(test).toContain(
      [
        '    @Test func deleteSecretSendsExpectedRequest() async throws {',
        '        let (client, recorder) = makeTestClient(responding: #"{}"#)',
        '        try await client.vault.deleteSecret(id: "sample-id")',
      ].join('\n'),
    );
    expect(test).not.toContain('let result');
  });
});
