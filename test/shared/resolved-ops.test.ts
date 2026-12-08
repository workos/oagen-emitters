import { describe, expect, it } from 'vitest';
import type { EmitterContext, ResolvedOperation, Model, Operation, Service } from '@workos/oagen';
import {
  assertUniqueResolvedMethods,
  buildResolvedLookup,
  collectBodyFieldTypes,
  declaredParams,
  deduplicateByMount,
} from '../../src/shared/resolved-ops.js';

function makeResolvedOperation(
  httpMethod: string,
  path: string,
  methodName: string,
  mountOn = 'Authorization',
): ResolvedOperation {
  return {
    operation: {
      name: methodName,
      httpMethod: httpMethod as any,
      path,
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive', type: 'string' },
      errors: [],
      injectIdempotencyKey: false,
    },
    service: {
      name: mountOn,
      operations: [],
    },
    methodName,
    mountOn,
    defaults: {},
    inferFromClient: [],
    urlBuilder: false,
  } as unknown as ResolvedOperation;
}

function makeCtx(resolvedOperations: ResolvedOperation[]): EmitterContext {
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec: {
      name: 'Test',
      version: '1.0.0',
      baseUrl: 'https://api.example.com',
      services: [],
      models: [],
      enums: [],
      sdk: {} as any,
    },
    resolvedOperations,
  } as EmitterContext;
}

describe('shared/resolved-ops', () => {
  it('allows duplicate method names when they target the same path', () => {
    const ctx = makeCtx([
      makeResolvedOperation('put', '/organizations/{id}', 'update_organization'),
      makeResolvedOperation('patch', '/organizations/{id}', 'update_organization'),
    ]);

    expect(() => assertUniqueResolvedMethods(ctx)).not.toThrow();
    expect(buildResolvedLookup(ctx).size).toBe(2);
  });

  it('throws when two different paths in the same mount resolve to the same method', () => {
    const ctx = makeCtx([
      makeResolvedOperation(
        'get',
        '/authorization/organization_memberships/{organization_membership_id}/resources/{resource_id}/permissions',
        'list_resource_permissions',
      ),
      makeResolvedOperation(
        'get',
        '/authorization/organization_memberships/{organization_membership_id}/resources/{resource_type_slug}/{external_id}/permissions',
        'list_resource_permissions',
      ),
    ]);

    expect(() => assertUniqueResolvedMethods(ctx)).toThrow(
      /Resolved operation name collision for Authorization\.list_resource_permissions/,
    );
  });

  it('collects body field types for grouped body params', () => {
    const op: Operation = {
      name: 'createOrganizationMembership',
      httpMethod: 'post',
      path: '/user_management/organization_memberships',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      requestBody: { kind: 'model', name: 'CreateOrganizationMembershipRequest' },
      response: { kind: 'primitive', type: 'string' },
      errors: [],
      injectIdempotencyKey: false,
    };

    const models: Model[] = [
      {
        name: 'CreateOrganizationMembershipRequest',
        fields: [
          { name: 'role_slug', type: { kind: 'primitive', type: 'string' }, required: false },
          {
            name: 'role_slugs',
            type: { kind: 'array', items: { kind: 'primitive', type: 'string' } },
            required: false,
          },
        ],
      },
    ];

    const fieldTypes = collectBodyFieldTypes(op, models);

    expect(fieldTypes.get('role_slug')).toEqual({ kind: 'primitive', type: 'string' });
    expect(fieldTypes.get('role_slugs')).toEqual({
      kind: 'array',
      items: { kind: 'primitive', type: 'string' },
    });
  });
});

describe('declaredParams', () => {
  const param = (name: string): Operation['pathParams'][number] => ({
    name,
    type: { kind: 'primitive', type: 'string' },
    required: false,
  });

  it('includes body-owned query declarations alongside every wire location', () => {
    const op = {
      name: 'getProfileAndToken',
      httpMethod: 'post',
      path: '/sso/token',
      pathParams: [param('id')],
      queryParams: [param('trace')],
      bodyOwnedQueryParams: [param('code'), param('grant_type')],
      headerParams: [param('x-request-id')],
      cookieParams: [param('session')],
      response: { kind: 'primitive', type: 'string' },
      errors: [],
      injectIdempotencyKey: false,
    } as unknown as Operation;

    // Placement and reachability walks must see the declaration oagen kept
    // off the wire, or a type declared only there loses its home package.
    expect(declaredParams(op).map((p) => p.name)).toEqual([
      'id',
      'trace',
      'code',
      'grant_type',
      'x-request-id',
      'session',
    ]);
  });

  it('tolerates operations without the optional arrays', () => {
    const op = {
      name: 'list',
      httpMethod: 'get',
      path: '/users',
      pathParams: [],
      queryParams: [param('limit')],
      headerParams: [],
      response: { kind: 'primitive', type: 'string' },
      errors: [],
      injectIdempotencyKey: false,
    } as unknown as Operation;

    expect(declaredParams(op).map((p) => p.name)).toEqual(['limit']);
  });
});

describe('deduplicateByMount', () => {
  const service = (name: string) => ({ name, operations: [] }) as unknown as Service;
  const mounted = (name: string, mountOn: string): ResolvedOperation => ({
    ...makeResolvedOperation('get', `/${name}`, `list_${name}`, mountOn),
    service: service(name),
  });
  const names = (services: Service[], ctx: EmitterContext) => deduplicateByMount(services, ctx).map((s) => s.name);

  it('gives one service for each mount target', () => {
    const services = ['Applications', 'ApplicationClientSecrets', 'Organizations'].map(service);
    const ctx = makeCtx([
      mounted('Applications', 'Connect'),
      mounted('ApplicationClientSecrets', 'Connect'),
      mounted('Organizations', 'Organizations'),
    ]);
    expect(names(services, ctx)).toEqual(['Applications', 'Organizations']);
  });

  it('prefers the service whose name is the target', () => {
    const services = ['ApplicationClientSecrets', 'Connect'].map(service);
    const ctx = makeCtx([mounted('ApplicationClientSecrets', 'Connect'), mounted('Connect', 'Connect')]);
    expect(names(services, ctx)).toEqual(['Connect']);
  });

  it('prefers that service when the shared casing writes its name in a different way', () => {
    // oagen gives the name as the IR has it to a service with no mount rule.
    // The shared casing writes `UserManagementCORSOrigins` for this name.
    const services = ['CorsOriginSettings', 'UserManagementCorsOrigins'].map(service);
    const ctx = makeCtx([
      mounted('CorsOriginSettings', 'UserManagementCorsOrigins'),
      mounted('UserManagementCorsOrigins', 'UserManagementCorsOrigins'),
    ]);
    expect(names(services, ctx)).toEqual(['UserManagementCorsOrigins']);
  });

  it('prefers that service when the target is the PascalCase form of its name', () => {
    const services = ['Sessions', 'user_management'].map(service);
    const ctx = makeCtx([mounted('Sessions', 'UserManagement'), mounted('user_management', 'UserManagement')]);
    expect(names(services, ctx)).toEqual(['user_management']);
  });
});
