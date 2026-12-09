import {
  defaultSdkBehavior,
  type ApiSpec,
  type EmitterContext,
  type Model,
  type Operation,
  type ResolvedOperation,
  type Service,
} from '@workos/oagen';

/**
 * A Vault service with the two kinds of DELETE operation, for the regression
 * test of each emitter.
 *
 * - `delete_key` and `delete_object` declare a response body, as
 *   `DELETE /vault/v1/keys/{id}` and `DELETE /vault/v1/kv/{id}` do in the
 *   WorkOS spec. Their method returns the model of that body.
 * - `delete_secret` declares no response body. Its method returns nothing.
 * - `get_key_deletion` is a GET with the response model of `delete_key`. A
 *   test compares the two: a DELETE reads its body as a GET does.
 *
 * `planOperation` comes from `@workos/oagen`. Before oagen#890 it gave
 * `responseModelName: null` for each DELETE operation.
 */

const stringType = { kind: 'primitive', type: 'string' } as const;

export const deleteVaultKeyResponseModel: Model = {
  name: 'DeleteVaultKeyResponse',
  fields: [
    {
      name: 'scheduled_deletion',
      type: { kind: 'primitive', type: 'string', format: 'date-time' },
      required: true,
      description: 'Timestamp after which the key material is destroyed.',
      example: '2024-06-22T10:30:00.000Z',
    },
    {
      name: 'success',
      type: { kind: 'primitive', type: 'boolean' },
      required: true,
      description: 'Whether the deletion was scheduled.',
      example: true,
    },
  ],
};

export const deleteObjectResponseModel: Model = {
  name: 'DeleteObjectResponse',
  fields: [
    {
      name: 'name',
      type: stringType,
      required: true,
      description: 'Name of the deleted object.',
      example: 'my-secret',
    },
    {
      name: 'success',
      type: { kind: 'primitive', type: 'boolean' },
      required: true,
      description: 'Whether the deletion succeeded.',
      example: true,
    },
  ],
};

export const deleteResponseModels: Model[] = [deleteVaultKeyResponseModel, deleteObjectResponseModel];

const idParam = { name: 'id', type: stringType, required: true, description: 'Unique identifier.' };

/** GET with the response model of `delete_key`. */
export const getKeyDeletionOp: Operation = {
  name: 'get_key_deletion',
  description: 'Get the scheduled deletion of a key.',
  httpMethod: 'get',
  path: '/vault/v1/keys/{id}/deletion',
  pathParams: [idParam],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: 'DeleteVaultKeyResponse' },
  errors: [],
  injectIdempotencyKey: false,
};

/** DELETE that declares a response body. */
export const deleteKeyOp: Operation = {
  name: 'delete_key',
  description: 'Schedule a key for deletion.',
  httpMethod: 'delete',
  path: '/vault/v1/keys/{id}',
  pathParams: [idParam],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: 'DeleteVaultKeyResponse' },
  errors: [],
  injectIdempotencyKey: false,
};

/** DELETE that declares a response body and has a query parameter. */
export const deleteObjectOp: Operation = {
  name: 'delete_object',
  description: 'Delete an encrypted object.',
  httpMethod: 'delete',
  path: '/vault/v1/kv/{id}',
  pathParams: [idParam],
  queryParams: [
    {
      name: 'version_check',
      type: stringType,
      required: false,
      description: 'Expected current version for optimistic locking.',
    },
  ],
  headerParams: [],
  response: { kind: 'model', name: 'DeleteObjectResponse' },
  errors: [],
  injectIdempotencyKey: false,
};

/** DELETE that declares no response body. */
export const deleteSecretOp: Operation = {
  name: 'delete_secret',
  description: 'Delete a secret.',
  httpMethod: 'delete',
  path: '/vault/v1/secrets/{id}',
  pathParams: [idParam],
  queryParams: [],
  headerParams: [],
  response: { kind: 'primitive', type: 'unknown' },
  errors: [],
  injectIdempotencyKey: false,
};

export const deleteResponseOps: Operation[] = [getKeyDeletionOp, deleteKeyOp, deleteObjectOp, deleteSecretOp];

/**
 * The same operation with the GET method. A DELETE that declares a response
 * body and its GET twin differ in the HTTP method only, so an emitter must
 * write the same method and the same test for the two, apart from the verb.
 */
export function asGet(op: Operation): Operation {
  return { ...op, httpMethod: 'get' };
}

/** A Vault service that has only `op`. */
export function serviceOf(op: Operation): Service {
  return { name: 'Vault', operations: [op] };
}

export const deleteResponseService: Service = { name: 'Vault', operations: deleteResponseOps };

export function deleteResponseSpec(
  services: Service[] = [deleteResponseService],
  models: Model[] = deleteResponseModels,
): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.workos.com',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

/** One resolved operation for each operation, mounted on its own service. */
export function resolveDeleteResponseOps(services: Service[]): ResolvedOperation[] {
  return services.flatMap((service) =>
    service.operations.map((operation) => ({
      service,
      operation,
      methodName: operation.name,
      mountOn: service.name,
      defaults: {},
      inferFromClient: [],
      urlBuilder: false,
    })),
  );
}

export function deleteResponseCtx(
  services: Service[] = [deleteResponseService],
  models: Model[] = deleteResponseModels,
  overrides: Partial<EmitterContext> = {},
): EmitterContext {
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec: deleteResponseSpec(services, models),
    resolvedOperations: resolveDeleteResponseOps(services),
    ...overrides,
  };
}

/** The text of one generated file, or an error that lists the paths there are. */
export function generatedFile(files: { path: string; content: string }[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no generated file ${path}; have: ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}
