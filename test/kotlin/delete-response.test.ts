import { describe, expect, it } from 'vitest';
import { planOperation, runSnippetEmitters, type Operation } from '@workos/oagen';
import { generateResources } from '../../src/kotlin/resources.js';
import { generateTests } from '../../src/kotlin/tests.js';
import { kotlinSnippetEmitter } from '../../src/snippets/kotlin.js';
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

const RESOURCE = 'src/main/kotlin/com/workos/vault/Vault.kt';
const TEST = 'src/test/kotlin/com/workos/vault/VaultTest.kt';

/** The resource class and the test class that the emitter writes for one operation. */
function generate(op: Operation): { resource: string; test: string } {
  const services = [serviceOf(op)];
  const ctx = deleteResponseCtx(services);
  return {
    resource: generatedFile(generateResources(services, ctx), RESOURCE),
    test: generatedFile(generateTests(deleteResponseSpec(services), ctx), TEST),
  };
}

function snippet(op: Operation): string {
  return runSnippetEmitters([kotlinSnippetEmitter], deleteResponseCtx([serviceOf(op)]))[0]!.content;
}

describe('kotlin: a DELETE operation that declares a response body', () => {
  it('has its response model in the plan', () => {
    // The emitter reads `plan.responseModelName`. oagen gave null for each
    // DELETE operation before oagen#890.
    expect(planOperation(deleteKeyOp).responseModelName).toBe('DeleteVaultKeyResponse');
    expect(planOperation(deleteSecretOp).responseModelName).toBeNull();
  });

  it('returns the response model from the blocking method and from the suspend method', () => {
    const { resource } = generate(deleteKeyOp);

    expect(resource).toContain('import com.workos.models.DeleteVaultKeyResponse');
    expect(resource).toContain('   * @return the DeleteVaultKeyResponse');
    expect(resource).toContain(
      [
        '  fun deleteKey(',
        '    id: String,',
        '    requestOptions: RequestOptions? = null',
        '  ): DeleteVaultKeyResponse {',
      ].join('\n'),
    );
    expect(resource).toContain('        method = "DELETE",');
    expect(resource).toContain('    return workos.baseClient.request(config, DeleteVaultKeyResponse::class.java)');
    expect(resource).toContain(
      [
        '  suspend fun deleteKeySuspend(',
        '    id: String,',
        '    requestOptions: RequestOptions? = null',
        '  ): DeleteVaultKeyResponse = withContext(Dispatchers.IO) {',
        '    deleteKey(id, requestOptions)',
      ].join('\n'),
    );
    expect(resource).not.toContain('requestVoid');
  });

  it('keeps the query parameters of the operation', () => {
    const { resource } = generate(deleteObjectOp);

    expect(resource).toContain('  ): DeleteObjectResponse {');
    expect(resource).toContain('    params.addIfNotNull("version_check", versionCheck)');
    expect(resource).toContain('        queryParams = params,');
    expect(resource).toContain('    return workos.baseClient.request(config, DeleteObjectResponse::class.java)');
  });

  it('serves the model with status 200 in the test and asserts the returned object', () => {
    const { test } = generate(deleteKeyOp);

    expect(test).toContain('  fun `deleteKey returns a typed response`() {');
    expect(test).toContain(
      '    stubResponse("DELETE", "/vault/v1/keys/sample-arg", 200, "{\\"scheduled_deletion\\": \\"2024-01-01T00:00:00Z\\", \\"success\\": false}")',
    );
    expect(test).toContain('    val result = api().deleteKey("sample-arg")');
    expect(test).toContain('    assertNotNull(result)');
    expect(test).toContain('    assertEquals(false, result.success)');
    expect(test).not.toContain('204');
    expect(test).not.toContain('completes without throwing');
  });

  it('writes the method and the test that a GET with the same model has', () => {
    for (const op of [deleteKeyOp, deleteObjectOp]) {
      const asDelete = generate(op);
      const asGetTwin = generate(asGet(op));

      expect(asDelete.resource.replaceAll('"DELETE"', '"GET"')).toBe(asGetTwin.resource);
      expect(asDelete.test.replaceAll('"DELETE"', '"GET"')).toBe(asGetTwin.test);
    }
  });

  it('has the same Java snippet as a GET, because the snippet does not bind the result', () => {
    expect(snippet(deleteKeyOp)).toBe(snippet(asGet(deleteKeyOp)));
    expect(snippet(deleteKeyOp)).toContain('workos.getVault().deleteKey("');
  });
});

describe('kotlin: a DELETE operation that declares no response body', () => {
  it('returns nothing from the blocking method and from the suspend method', () => {
    const { resource } = generate(deleteSecretOp);

    expect(resource).toContain(
      ['  fun deleteSecret(', '    id: String,', '    requestOptions: RequestOptions? = null', '  ) {'].join('\n'),
    );
    expect(resource).toContain('        method = "DELETE",');
    expect(resource).toContain('    workos.baseClient.requestVoid(config)');
    expect(resource).toContain(
      [
        '  suspend fun deleteSecretSuspend(',
        '    id: String,',
        '    requestOptions: RequestOptions? = null',
        '  ) = withContext(Dispatchers.IO) {',
        '    deleteSecret(id, requestOptions)',
      ].join('\n'),
    );
    expect(resource).not.toContain('@return');
    expect(resource).not.toContain('baseClient.request(');
  });

  it('serves status 204 with no body in the test', () => {
    const { test } = generate(deleteSecretOp);

    expect(test).toContain('  fun `deleteSecret completes without throwing`() {');
    expect(test).toContain('    stubResponse("DELETE", "/vault/v1/secrets/sample-arg", 204)');
    expect(test).toContain('    api().deleteSecret("sample-arg")');
    expect(test).not.toContain('val result');
  });
});
