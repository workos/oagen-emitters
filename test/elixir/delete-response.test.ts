import { describe, expect, it } from 'vitest';
import { planOperation, type Operation } from '@workos/oagen';
import { generateResources } from '../../src/elixir/resources.js';
import { generateTests } from '../../src/elixir/tests.js';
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

/** The resource module, the test module and the fixtures that the emitter writes for one operation. */
function generate(op: Operation): { resource: string; test: string; fixtures: Map<string, string> } {
  const services = [serviceOf(op)];
  const ctx = deleteResponseCtx(services);
  const testFiles = generateTests(deleteResponseSpec(services), ctx);
  return {
    resource: generatedFile(generateResources(services, ctx), 'lib/workos/vault.ex'),
    test: generatedFile(testFiles, 'test/workos/vault_test.exs'),
    fixtures: new Map(
      testFiles.filter((f) => f.path.startsWith('test/support/fixtures/')).map((f) => [f.path, f.content]),
    ),
  };
}

// The Elixir emitter casts `op.response`, not the plan, so it returned the
// body of a DELETE operation before oagen#890 too. These tests hold that rule.
describe('elixir: a DELETE operation that declares a response body', () => {
  it('has its response model in the operation and in the plan', () => {
    expect(deleteKeyOp.response).toEqual({ kind: 'model', name: 'DeleteVaultKeyResponse' });
    expect(planOperation(deleteKeyOp).responseModelName).toBe('DeleteVaultKeyResponse');
  });

  it('returns the response struct', () => {
    const { resource } = generate(deleteKeyOp);

    expect(resource).toContain(
      [
        '  @spec delete_key(WorkOS.Client.t(), String.t(), keyword()) ::',
        '          {:ok, WorkOS.DeleteVaultKeyResponse.t()} | {:error, WorkOS.Error.error()}',
      ].join('\n'),
    );
    expect(resource).toContain('WorkOS.Client.request(client, :delete, "/vault/v1/keys/');
    expect(resource).toContain('      {:ok, WorkOS.Cast.nested(body, &WorkOS.DeleteVaultKeyResponse.from_map/1)}');
  });

  it('keeps the query parameters of the operation', () => {
    const { resource } = generate(deleteObjectOp);

    expect(resource).toContain('  def delete_object(client, id, params \\\\ %{}, opts \\\\ []) do');
    expect(resource).toContain('    * `params` — query parameters: `:version_check`');
    expect(resource).toContain('      {:ok, WorkOS.Cast.nested(body, &WorkOS.DeleteObjectResponse.from_map/1)}');
  });

  it('serves the fixture of the model in the test and matches the returned struct', () => {
    const { test, fixtures } = generate(deleteKeyOp);

    expect(JSON.parse(fixtures.get('test/support/fixtures/vault/delete_key.json')!)).toEqual({
      scheduled_deletion: '2024-01-01T00:00:00.000Z',
      success: true,
    });
    expect(test).toContain('      assert conn.method == "DELETE"');
    expect(test).toContain('      Req.Test.json(conn, WorkOS.TestFixtures.fixture("vault/delete_key"))');
    expect(test).toContain(
      '    assert {:ok, %WorkOS.DeleteVaultKeyResponse{scheduled_deletion: "2024-01-01T00:00:00.000Z", success: true}} = WorkOS.Vault.delete_key(client, "test_id")',
    );
  });

  it('writes the function, the test and the fixture that a GET with the same model has', () => {
    for (const op of [deleteKeyOp, deleteObjectOp]) {
      const asDelete = generate(op);
      const asGetTwin = generate(asGet(op));

      expect(asDelete.resource.replaceAll(':delete', ':get')).toBe(asGetTwin.resource);
      expect(asDelete.test.replaceAll('"DELETE"', '"GET"')).toBe(asGetTwin.test);
      expect(asDelete.fixtures).toEqual(asGetTwin.fixtures);
    }
  });
});

describe('elixir: a DELETE operation that declares no response body', () => {
  it('returns the result of the request with no cast', () => {
    const { resource } = generate(deleteSecretOp);

    expect(resource).toContain(
      [
        '  @spec delete_secret(WorkOS.Client.t(), String.t(), keyword()) ::',
        '          {:ok, term()} | {:error, WorkOS.Error.error()}',
      ].join('\n'),
    );
    expect(resource).toContain('    WorkOS.Client.request(client, :delete, "/vault/v1/secrets/');
    expect(resource).not.toContain('WorkOS.Cast');
    expect(resource).not.toContain('with {:ok, body}');
  });

  it('serves status 204 with no body in the test and has no fixture', () => {
    const { test, fixtures } = generate(deleteSecretOp);

    expect(fixtures.size).toBe(0);
    expect(test).toContain('      assert conn.method == "DELETE"');
    expect(test).toContain('      Plug.Conn.send_resp(conn, 204, "")');
    expect(test).toContain('    assert {:ok, _} = WorkOS.Vault.delete_secret(client, "test_id")');
    expect(test).not.toContain('TestFixtures.fixture(');
  });
});
