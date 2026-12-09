import { describe, expect, it } from 'vitest';
import { planOperation, type Operation } from '@workos/oagen';
import { generateResources } from '../../src/android/resources.js';
import { generateTests } from '../../src/android/tests.js';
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

const RESOURCE = 'src/main/kotlin/com/workos/android/resources/Vault.kt';
const TEST = 'src/test/kotlin/com/workos/android/VaultTest.kt';

/** The resource class and the test class that the emitter writes for one operation. */
function generate(op: Operation): { resource: string; test: string } {
  const services = [serviceOf(op)];
  const ctx = deleteResponseCtx(services);
  return {
    resource: generatedFile(generateResources(services, ctx), RESOURCE),
    test: generatedFile(generateTests(deleteResponseSpec(services), ctx), TEST),
  };
}

// The Android SDK is a public-client SDK, and the public-client surface of the
// WorkOS spec has no DELETE operation today. These tests hold the rule for the
// day it gets one, and for a full-surface run.
describe('android: a DELETE operation that declares a response body', () => {
  it('has its response model in the plan', () => {
    // The emitter reads `plan.responseModelName`. oagen gave null for each
    // DELETE operation before oagen#890.
    expect(planOperation(deleteKeyOp).responseModelName).toBe('DeleteVaultKeyResponse');
    expect(planOperation(deleteSecretOp).responseModelName).toBeNull();
  });

  it('returns the response model', () => {
    const { resource } = generate(deleteKeyOp);

    expect(resource).toContain('import com.workos.android.models.DeleteVaultKeyResponse');
    expect(resource).toContain('     * @return The `DeleteVaultKeyResponse` returned by the API.');
    expect(resource).toContain(
      [
        '    public suspend fun deleteKey(',
        '        id: String,',
        '        requestOptions: RequestOptions? = null,',
        '    ): DeleteVaultKeyResponse {',
      ].join('\n'),
    );
    expect(resource).toContain(
      ['        return transport.request<DeleteVaultKeyResponse>(', '            method = "DELETE",'].join('\n'),
    );
    expect(resource).not.toContain('requestVoid');
  });

  it('keeps the query parameters of the operation', () => {
    const { resource } = generate(deleteObjectOp);

    expect(resource).toContain('    ): DeleteObjectResponse {');
    expect(resource).toContain('        versionCheck?.let { query.add(QueryParam("version_check", it)) }');
    expect(resource).toContain('        return transport.request<DeleteObjectResponse>(');
  });

  it('serves the model in the test and asserts the returned object', () => {
    const { test } = generate(deleteKeyOp);

    expect(test).toContain(
      [
        '    fun `delete key sends expected request`() =',
        '        runTest {',
        '            val (client, server) = testClient(responding = "{\\"scheduled_deletion\\":\\"2024-06-22T10:30:00.000Z\\",\\"success\\":true}")',
        '            val result = client.vault.deleteKey(id = "sample-id")',
      ].join('\n'),
    );
    expect(test).toContain('            assertEquals("DELETE", request.method)');
    expect(test).toContain('            assertEquals(true, result.success)');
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

describe('android: a DELETE operation that declares no response body', () => {
  it('returns nothing', () => {
    const { resource } = generate(deleteSecretOp);

    expect(resource).toContain(
      [
        '    public suspend fun deleteSecret(',
        '        id: String,',
        '        requestOptions: RequestOptions? = null,',
        '    ) {',
      ].join('\n'),
    );
    expect(resource).toContain(['        transport.requestVoid(', '            method = "DELETE",'].join('\n'));
    expect(resource).not.toContain('@return');
    expect(resource).not.toContain('transport.request<');
  });

  it('serves an empty object in the test and binds no result', () => {
    const { test } = generate(deleteSecretOp);

    expect(test).toContain(
      [
        '    fun `delete secret sends expected request`() =',
        '        runTest {',
        '            val (client, server) = testClient(responding = "{}")',
        '            client.vault.deleteSecret(id = "sample-id")',
      ].join('\n'),
    );
    expect(test).not.toContain('val result');
  });
});
