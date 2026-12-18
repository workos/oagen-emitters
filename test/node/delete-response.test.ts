import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { planOperation, type EmitterContext, type Model, type Operation, type Service } from '@workos/oagen';
import { nodeEmitter } from '../../src/node/index.js';
import { generateResources } from '../../src/node/resources.js';
import { initTempRepo } from '../shared/git.js';
import {
  asGet,
  deleteKeyOp,
  deleteObjectOp,
  deleteResponseCtx,
  deleteResponseModels,
  deleteResponseSpec,
  deleteSecretOp,
  generatedFile,
  serviceOf,
} from '../shared/delete-response-fixture.js';

const purgeKeysRequestModel: Model = {
  name: 'PurgeKeysRequest',
  fields: [
    {
      name: 'key_ids',
      type: { kind: 'array', items: { kind: 'primitive', type: 'string' } },
      required: true,
    },
  ],
};
const models = [...deleteResponseModels, purgeKeysRequestModel];

/**
 * DELETE with a request body and a response body. The WorkOS spec has none
 * today, and workos-node has no helper for it.
 */
const purgeKeysOp: Operation = {
  name: 'purge_keys',
  httpMethod: 'delete',
  path: '/vault/v1/keys',
  pathParams: [],
  queryParams: [],
  headerParams: [],
  requestBody: { kind: 'model', name: 'PurgeKeysRequest' },
  response: { kind: 'model', name: 'DeleteVaultKeyResponse' },
  errors: [],
  injectIdempotencyKey: false,
};

/** DELETE with a request body and no response body. */
const purgeSecretsOp: Operation = {
  ...purgeKeysOp,
  name: 'purge_secrets',
  path: '/vault/v1/secrets',
  response: { kind: 'primitive', type: 'unknown' },
};

/** DELETE with no input at all: the method has positional (here, zero) parameters. */
const deleteAllKeysOp: Operation = {
  name: 'delete_all_keys',
  httpMethod: 'delete',
  path: '/vault/v1/all-keys',
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: 'DeleteVaultKeyResponse' },
  errors: [],
  injectIdempotencyKey: false,
};

const deleteAllSecretsOp: Operation = {
  ...deleteAllKeysOp,
  name: 'delete_all_secrets',
  path: '/vault/v1/all-secrets',
  response: { kind: 'primitive', type: 'unknown' },
};

/** Run `fn` with an emitter context that owns the Vault service of `op`. */
function withVault<T>(op: Operation, fn: (services: Service[], ctx: EmitterContext) => T): T {
  const services: Service[] = [serviceOf(op)];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-delete-response-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'src', 'vault'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'src', 'workos.ts'), '// @oagen-ignore-file\nexport class WorkOS {}\n');
    initTempRepo(tmpRoot);
    const ctx = deleteResponseCtx(services, models, {
      outputDir: tmpRoot,
      emitterOptions: { ownedServices: ['Vault'], regenerateOwnedTests: true },
    } as Partial<EmitterContext>);
    return fn(services, ctx);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function generateResource(op: Operation): string {
  return withVault(op, (services, ctx) => generatedFile(generateResources(services, ctx), 'src/vault/vault.ts'));
}

function generateTest(op: Operation): string {
  return withVault(op, (services, ctx) =>
    generatedFile(nodeEmitter.generateTests!(deleteResponseSpec(services, models), ctx), 'src/vault/vault.spec.ts'),
  );
}

/** One method of the generated class, from its signature to its closing brace. */
function method(resource: string, name: string): string {
  const start = resource.indexOf(`  async ${name}(`);
  if (start < 0) throw new Error(`no method ${name}`);
  return resource.slice(start, resource.indexOf('\n  }\n', start) + 5);
}

/** One `describe` block of the generated spec file. */
function describeBlock(test: string, name: string): string {
  const start = test.indexOf(`  describe('${name}', () => {`);
  if (start < 0) throw new Error(`no describe ${name}`);
  return test.slice(start, test.indexOf('\n  });\n', start) + 7);
}

describe('node: a DELETE operation that declares a response body', () => {
  it('has its response model in the plan', () => {
    // oagen gave null for each DELETE operation before oagen#890.
    expect(planOperation(deleteKeyOp).responseModelName).toBe('DeleteVaultKeyResponse');
    expect(planOperation(deleteSecretOp).responseModelName).toBeNull();
  });

  it('reads the response through `deleteWithResponse` and returns the deserialized model', () => {
    // `WorkOS.delete()` does not read the body, so the method cannot call it.
    const resource = generateResource(deleteKeyOp);

    expect(method(resource, 'deleteKey')).toBe(
      [
        '  async deleteKey(options: DeleteKeyOptions): Promise<DeleteVaultKeyResponse> {',
        '    const { id } = options;',
        '    const { data } = await this.workos.deleteWithResponse<DeleteVaultKeyResponseWire>(`/vault/v1/keys/${encodePathParameter(id)}`);',
        '    return deserializeDeleteVaultKeyResponse(data);',
        '  }',
        '',
      ].join('\n'),
    );
    expect(resource).toContain('   * @returns {Promise<DeleteVaultKeyResponse>}');
    expect(resource).toContain(
      "import type { DeleteVaultKeyResponse, DeleteVaultKeyResponseWire } from './interfaces/delete-vault-key-response.interface';",
    );
    expect(resource).toContain(
      "import { deserializeDeleteVaultKeyResponse } from './serializers/delete-vault-key-response.serializer';",
    );
    expect(resource).not.toContain('Promise<void>');
    expect(resource).not.toContain('this.workos.delete(');
  });

  it('passes the query record itself, as `deleteWithResponse(path, query)` takes it', () => {
    // A GET passes an options object that holds the record under `query`.
    const query = '{ ...(options.versionCheck !== undefined && { version_check: options.versionCheck }) }';
    const path = '`/vault/v1/kv/${encodePathParameter(id)}`';

    expect(method(generateResource(deleteObjectOp), 'deleteObject')).toBe(
      [
        '  async deleteObject(options: DeleteObjectOptions): Promise<DeleteObjectResponse> {',
        '    const { id } = options;',
        `    const { data } = await this.workos.deleteWithResponse<DeleteObjectResponseWire>(${path}, ${query});`,
        '    return deserializeDeleteObjectResponse(data);',
        '  }',
        '',
      ].join('\n'),
    );
    expect(method(generateResource(asGet(deleteObjectOp)), 'deleteObject')).toContain(
      `    const { data } = await this.workos.get<DeleteObjectResponseWire>(${path}, { query: ${query} });`,
    );
  });

  it('returns the deserialized model from a method with no parameters', () => {
    expect(method(generateResource(deleteAllKeysOp), 'deleteAllKeys')).toBe(
      [
        '  async deleteAllKeys(): Promise<DeleteVaultKeyResponse> {',
        "    const { data } = await this.workos.deleteWithResponse<DeleteVaultKeyResponseWire>('/vault/v1/all-keys');",
        '    return deserializeDeleteVaultKeyResponse(data);',
        '  }',
        '',
      ].join('\n'),
    );
  });

  it('passes a query that the client supplies in the same way', () => {
    // No visible parameter: the method has no options object, and the query
    // has only the value that the client supplies.
    const op: Operation = {
      ...deleteAllKeysOp,
      queryParams: [{ name: 'client_id', type: { kind: 'primitive', type: 'string' }, required: true }],
    };
    const services: Service[] = [serviceOf(op)];
    const ctx = deleteResponseCtx(services, models);
    ctx.resolvedOperations = ctx.resolvedOperations!.map((r) => ({ ...r, inferFromClient: ['client_id'] }));

    expect(method(generatedFile(generateResources(services, ctx), 'src/vault/vault.ts'), 'deleteAllKeys')).toBe(
      [
        '  async deleteAllKeys(): Promise<DeleteVaultKeyResponse> {',
        "    const { data } = await this.workos.deleteWithResponse<DeleteVaultKeyResponseWire>('/vault/v1/all-keys', { client_id: this.workos.options.clientId });",
        '    return deserializeDeleteVaultKeyResponse(data);',
        '  }',
        '',
      ].join('\n'),
    );
  });

  it('serves the fixture of the model in the test and asserts the returned object', () => {
    const test = generateTest(deleteKeyOp);

    expect(test).toContain("import deleteVaultKeyResponseFixture from './fixtures/delete-vault-key-response.json';");
    expect(describeBlock(test, 'deleteKey')).toBe(
      [
        "  describe('deleteKey', () => {",
        "    it('returns the expected result', async () => {",
        '      fetchOnce(deleteVaultKeyResponseFixture);',
        '',
        '      const result = await workos.vault.deleteKey({ id: "test_id" });',
        '',
        "      expect(fetchMethod()).toBe('DELETE');",
        "      expect(new URL(String(fetchURL())).pathname).toBe('/vault/v1/keys/test_id');",
        "      expect(result.scheduledDeletion.toISOString()).toBe('2024-06-22T10:30:00.000Z');",
        '      expect(result.success).toBe(true);',
        '    });',
        '',
        "    it('throws when the API responds with an error', async () => {",
        "      fetchOnce({ message: 'Bad Request' }, { status: 400 });",
        '',
        '      await expect(workos.vault.deleteKey({ id: "test_id" })).rejects.toThrow();',
        '    });',
        '  });',
        '',
      ].join('\n'),
    );
  });

  it('writes the method and the test that a GET with the same model has', () => {
    // The two differ in the helper only. `deleteObjectOp` has a query
    // parameter, which the two helpers take in different ways: an earlier
    // test compares the two methods.
    for (const op of [deleteKeyOp, deleteAllKeysOp]) {
      expect(generateResource(op).replaceAll('this.workos.deleteWithResponse<', 'this.workos.get<')).toBe(
        generateResource(asGet(op)),
      );
    }
    for (const op of [deleteKeyOp, deleteObjectOp, deleteAllKeysOp]) {
      expect(generateTest(op).replaceAll("toBe('DELETE')", "toBe('GET')")).toBe(generateTest(asGet(op)));
    }
  });

  it('stops the generation when the operation has a request body too', () => {
    // workos-node has no helper that sends a body with a DELETE request and
    // reads the response. The emitter must not write a call that drops one of
    // the two.
    const message =
      'node DELETE /vault/v1/keys (purge_keys): the operation has a request body and a response body ' +
      '(DeleteVaultKeyResponse), and workos-node has no helper that sends the first and reads the second. ' +
      '`WorkOS.deleteWithBody()` returns nothing, and `WorkOS.deleteWithResponse()` sends no body. ' +
      'Add a helper for this case to workos-node, then call it from the Node emitter.';

    expect(() => generateResource(purgeKeysOp)).toThrow(message);
    expect(() => generateTest(purgeKeysOp)).toThrow(message);
  });
});

describe('node: a DELETE operation that declares no response body', () => {
  it('returns nothing from a method with an options object', () => {
    const resource = generateResource(deleteSecretOp);

    expect(method(resource, 'deleteSecret')).toBe(
      [
        '  async deleteSecret(options: DeleteSecretOptions): Promise<void> {',
        '    const { id } = options;',
        '    await this.workos.delete(`/vault/v1/secrets/${encodePathParameter(id)}`);',
        '  }',
        '',
      ].join('\n'),
    );
    expect(resource).toContain('   * @returns {Promise<void>}');
    expect(resource).not.toContain('deserialize');
    expect(resource).not.toContain('deleteWithResponse');
  });

  it('passes the query record itself, as `WorkOS.delete(path, query)` takes it', () => {
    // `{ query: ... }` is the form of the other verbs. `WorkOS.delete()` has
    // the record as its second parameter, so that form does not type-check.
    const op: Operation = { ...deleteObjectOp, response: { kind: 'primitive', type: 'unknown' } };

    expect(method(generateResource(op), 'deleteObject')).toBe(
      [
        '  async deleteObject(options: DeleteObjectOptions): Promise<void> {',
        '    const { id } = options;',
        '    await this.workos.delete(`/vault/v1/kv/${encodePathParameter(id)}`, { ...(options.versionCheck !== undefined && { version_check: options.versionCheck }) });',
        '  }',
        '',
      ].join('\n'),
    );
  });

  it('returns nothing from a method with a request body', () => {
    expect(method(generateResource(purgeSecretsOp), 'purgeSecrets')).toBe(
      [
        '  async purgeSecrets(options: PurgeSecretsOptions): Promise<void> {',
        '    const payload = options;',
        "    await this.workos.deleteWithBody<PurgeKeysRequestResponse>('/vault/v1/secrets', serializePurgeKeysRequest(payload));",
        '  }',
        '',
      ].join('\n'),
    );
  });

  it('returns nothing from a method with no parameters', () => {
    expect(method(generateResource(deleteAllSecretsOp), 'deleteAllSecrets')).toBe(
      [
        '  async deleteAllSecrets(): Promise<void> {',
        "    await this.workos.delete('/vault/v1/all-secrets');",
        '  }',
        '',
      ].join('\n'),
    );
  });

  it('serves status 204 with no fixture in the test', () => {
    const test = generateTest(deleteSecretOp);

    expect(describeBlock(test, 'deleteSecret')).toBe(
      [
        "  describe('deleteSecret', () => {",
        "    it('sends a DELETE request', async () => {",
        '      fetchOnce({}, { status: 204 });',
        '',
        '      await workos.vault.deleteSecret({ id: "test_id" });',
        '',
        "      expect(fetchMethod()).toBe('DELETE');",
        "      expect(new URL(String(fetchURL())).pathname).toBe('/vault/v1/secrets/test_id');",
        '    });',
        '',
        "    it('throws when the API responds with an error', async () => {",
        "      fetchOnce({ message: 'Bad Request' }, { status: 400 });",
        '',
        '      await expect(workos.vault.deleteSecret({ id: "test_id" })).rejects.toThrow();',
        '    });',
        '  });',
        '',
      ].join('\n'),
    );
    expect(test).not.toContain('Fixture');
  });

  it('asserts the request body in the test of a method with a request body', () => {
    const block = describeBlock(generateTest(purgeSecretsOp), 'purgeSecrets');

    expect(block).toContain("    it('sends a DELETE request', async () => {");
    expect(block).toContain('      fetchOnce({}, { status: 204 });');
    expect(block).toContain(
      "      expect(fetchBody()).toEqual(expect.objectContaining({ key_ids: ['key_ids_01234'] }));",
    );
  });
});
