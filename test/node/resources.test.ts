import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gitQuiet, initTempRepo } from '../shared/git.js';
import type { EmitterContext, ApiSpec, Service, Model, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { nodeEmitter } from '../../src/node/index.js';
import {
  generateResources,
  resolveResourceClassName,
  resolveResourceDir,
  hasCompatibleConstructor,
} from '../../src/node/resources.js';

const emptySpec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services: [],
  models: [],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const ctx: EmitterContext = {
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec: emptySpec,
};

function createTrackedSdkRoot(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-adopt-surface-'));
  fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'src', 'workos.ts'), '// @oagen-ignore-file\nexport class WorkOS {}\n');
  fs.writeFileSync(
    path.join(tmpRoot, 'src', 'index.ts'),
    '// @oagen-ignore-file\nexport { WorkOS } from "./workos";\n',
  );
  initTempRepo(tmpRoot);
  return tmpRoot;
}

const connectService: Service = {
  name: 'Connect',
  operations: [
    {
      name: 'getConnect',
      httpMethod: 'get',
      path: '/connect',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive', type: 'unknown' },
      errors: [],
      injectIdempotencyKey: false,
    },
  ],
};

describe('generateResources', () => {
  it('returns empty for no services', () => {
    expect(generateResources([], ctx)).toEqual([]);
  });

  it('requires exactly one variant for a mutually exclusive body group', () => {
    const period = { name: 'period', type: { kind: 'primitive', type: 'string' }, required: false } as const;
    const days = { name: 'days', type: { kind: 'primitive', type: 'integer' }, required: false } as const;
    const service: Service = {
      name: 'Connect',
      operations: [
        {
          ...connectService.operations[0],
          name: 'updateRetention',
          httpMethod: 'put',
          path: '/connect/{id}/retention',
          pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
          requestBody: { kind: 'model', name: 'Retention' },
          parameterGroups: [
            {
              name: 'duration',
              kind: 'body',
              optional: false,
              variants: [
                { name: 'period', parameters: [period] },
                { name: 'days', parameters: [days] },
              ],
            },
          ],
        },
      ],
    };
    const spec = { ...emptySpec, services: [service], models: [{ name: 'Retention', fields: [period, days] }] };
    const result = generateResources([service], { ...ctx, spec });
    const content = result.find((file) => file.path.endsWith('update-retention-options.interface.ts'))?.content;
    expect(content).toContain('id: string;');
    expect(content).toContain('period: string;');
    expect(content).toContain('days?: never;');
    expect(content).toContain('period?: never;');
    expect(content).toContain('days: number;');
  });

  it('returns null before deserializing an empty alternate success response', () => {
    const receipt = { kind: 'model', name: 'Receipt' } as const;
    const service: Service = {
      name: 'Radar',
      operations: [
        {
          ...connectService.operations[0],
          name: 'addListEntry',
          httpMethod: 'post',
          path: '/radar/lists',
          requestBody: { kind: 'model', name: 'Entry' },
          response: receipt,
          successResponses: [
            { statusCode: 200, type: receipt },
            { statusCode: 204, type: { kind: 'primitive', type: 'unknown' } },
          ],
        },
      ],
    };
    const spec: ApiSpec = {
      ...emptySpec,
      services: [service],
      models: [
        { name: 'Entry', fields: [{ name: 'email', type: { kind: 'primitive', type: 'string' }, required: true }] },
        { name: 'Receipt', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
      ],
    };
    const resource = generateResources([service], { ...ctx, spec }).find((f) => f.path.endsWith('/radar.ts'))!;
    expect(resource.content).toContain('Promise<Receipt | null>');
    expect(resource.content).toContain('if (data == null) return null;');
    expect(resource.content).toContain('return deserializeReceipt(data);');
  });

  it('generates a resource class with GET method', () => {
    const orgModel: Model = {
      name: 'Organization',
      fields: [
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
      ],
    };

    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          {
            name: 'getOrganization',
            httpMethod: 'get',
            path: '/organizations/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'Organization' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [orgModel] };
    const ctxWithSpec: EmitterContext = { ...ctx, spec };
    const result = generateResources(services, ctxWithSpec);

    expect(result.length).toBeGreaterThan(0);
    const resourceFile = result.find((f) => f.path.includes('organizations.ts'));
    expect(resourceFile).toBeDefined();
    expect(resourceFile!.content).toContain('export class Organizations');
    expect(resourceFile!.content).toContain('constructor(private readonly workos: WorkOS)');
    expect(resourceFile!.content).toContain(
      'async getOrganization(options: GetOrganizationOptions): Promise<Organization>',
    );
    expect(resourceFile!.content).toContain('deserializeOrganization(data)');
  });

  it('wraps path params in encodePathParameter and emits the shared helper', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          {
            name: 'deleteOrganization',
            httpMethod: 'delete',
            path: '/organizations/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services };
    const result = generateResources(services, { ...ctx, spec });

    const resourceFile = result.find((f) => f.path.includes('organizations.ts'));
    expect(resourceFile).toBeDefined();
    // Bare encodeURIComponent passes '.'/'..' through and the WHATWG URL
    // parser collapses them — path params must go through the shared helper.
    expect(resourceFile!.content).toContain('`/organizations/${encodePathParameter(id)}`');
    expect(resourceFile!.content).not.toContain('encodeURIComponent(');
    expect(resourceFile!.content).toContain(
      "import { encodePathParameter } from '../common/utils/encode-path-parameter';",
    );

    const helperFile = result.find((f) => f.path === 'src/common/utils/encode-path-parameter.ts');
    expect(helperFile).toBeDefined();
    expect(helperFile!.content).toContain('export function encodePathParameter(value: string): string');
  });

  it('omits the encodePathParameter import and helper when no method has path params', () => {
    const spec: ApiSpec = { ...emptySpec, services: [connectService] };
    const result = generateResources([connectService], { ...ctx, spec });

    const resourceFile = result.find((f) => f.path.includes('connect.ts'));
    expect(resourceFile).toBeDefined();
    expect(resourceFile!.content).not.toContain('encodePathParameter');
    expect(result.some((f) => f.path === 'src/common/utils/encode-path-parameter.ts')).toBe(false);
  });

  it('generates DELETE method returning void', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          {
            name: 'deleteOrganization',
            httpMethod: 'delete',
            path: '/organizations/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services };
    const ctxWithSpec: EmitterContext = { ...ctx, spec };
    const result = generateResources(services, ctxWithSpec);

    const resourceFile = result.find((f) => f.path.includes('organizations.ts'));
    expect(resourceFile).toBeDefined();
    expect(resourceFile!.content).toContain('Promise<void>');
  });

  it('applies Node-only operation overrides without global operation hints', () => {
    const operation = {
      name: 'listOrganizationMembershipGroups',
      httpMethod: 'get' as const,
      path: '/user_management/organization_memberships/{omId}/groups',
      pathParams: [{ name: 'omId', type: { kind: 'primitive' as const, type: 'string' as const }, required: true }],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      errors: [],
      injectIdempotencyKey: false,
    };
    const service: Service = {
      name: 'UserManagementOrganizationMembershipGroups',
      operations: [operation],
    };
    const spec: ApiSpec = { ...emptySpec, services: [service] };
    const ctxWithResolved: EmitterContext = {
      ...ctx,
      spec,
      emitterOptions: {
        operationOverrides: {
          'GET /user_management/organization_memberships/{omId}/groups': {
            methodName: 'list_groups_for_organization_membership',
            mountOn: 'UserManagement',
          },
        },
      },
      resolvedOperations: [
        {
          operation,
          service,
          methodName: 'list_organization_membership_groups',
          mountOn: 'UserManagementOrganizationMembershipGroups',
          defaults: {},
          inferFromClient: [],
          urlBuilder: false,
        },
      ],
    };

    const result = nodeEmitter.generateResources(spec.services, ctxWithResolved);

    expect(result.some((f) => f.path.includes('user-management-organization-membership-groups'))).toBe(false);
    const resourceFile = result.find((f) => f.path === 'src/user-management/user-management.ts');
    expect(resourceFile).toBeDefined();
    expect(resourceFile!.content).toContain('export class UserManagement');
    expect(resourceFile!.content).toContain('async listGroupsForOrganizationMembership');
  });

  it('urlBuilder: emits a synchronous string method that builds the URL via toQueryString', () => {
    // Operations marked `urlBuilder` (e.g. GET /sso/authorize) are client-side
    // URL constructors: the generated method must return a string synchronously,
    // serialize visible query params + defaults + inferred client fields via
    // toQueryString, and concatenate onto the client base URL — no HTTP call.
    const operation = {
      name: 'getAuthorizationUrl',
      httpMethod: 'get' as const,
      path: '/sso/authorize',
      pathParams: [],
      queryParams: [
        { name: 'connection', type: { kind: 'primitive' as const, type: 'string' as const }, required: false },
        { name: 'organization', type: { kind: 'primitive' as const, type: 'string' as const }, required: false },
      ],
      headerParams: [],
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      errors: [],
      injectIdempotencyKey: false,
    };
    const service: Service = { name: 'Sso', operations: [operation] };
    const spec: ApiSpec = { ...emptySpec, services: [service] };
    const ctxWithResolved: EmitterContext = {
      ...ctx,
      spec,
      emitterOptions: { ownedServices: ['Sso'] },
      resolvedOperations: [
        {
          operation,
          service,
          methodName: 'get_authorization_url',
          mountOn: 'Sso',
          defaults: { response_type: 'code' },
          inferFromClient: ['client_id'],
          urlBuilder: true,
        },
      ],
    };

    const result = nodeEmitter.generateResources(spec.services, ctxWithResolved);
    const resourceFile = result.find((f) => f.path === 'src/sso/sso.ts');
    expect(resourceFile).toBeDefined();
    const content = resourceFile!.content;

    // Synchronous, string-returning — not an async HTTP wrapper.
    expect(content).toMatch(/getAuthorizationUrl\(options\??: [^)]*\): string \{/);
    expect(content).not.toContain('async getAuthorizationUrl');
    expect(content).not.toContain('this.workos.get(');
    // Query assembled client-side: visible params + constant default + inferred field.
    expect(content).toContain('const query = toQueryString(');
    expect(content).toContain("response_type: 'code'");
    expect(content).toContain('client_id: this.workos.options.clientId');
    // URL is base URL + path + query.
    expect(content).toContain('return `${this.workos.baseURL}/sso/authorize?${query}`;');
    // The serializer helper is imported.
    expect(content).toContain("import { toQueryString } from '../common/utils/query-string';");
  });

  it('urlBuilder: positional convention emits a no-arg method when only injected fields supply the query', () => {
    // A url builder with no path params and no visible query params takes the
    // positional branch (operationHasOptionsInput is false), so the signature
    // is argument-less; the query is assembled purely from inferFromClient
    // (and defaults) rather than a options object.
    const operation = {
      name: 'getLogoutUrl',
      httpMethod: 'get' as const,
      path: '/sso/logout',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      errors: [],
      injectIdempotencyKey: false,
    };
    const service: Service = { name: 'Sso', operations: [operation] };
    const spec: ApiSpec = { ...emptySpec, services: [service] };
    const ctxWithResolved: EmitterContext = {
      ...ctx,
      spec,
      emitterOptions: { ownedServices: ['Sso'] },
      resolvedOperations: [
        {
          operation,
          service,
          methodName: 'get_logout_url',
          mountOn: 'Sso',
          defaults: {},
          inferFromClient: ['client_id'],
          urlBuilder: true,
        },
      ],
    };

    const result = nodeEmitter.generateResources(spec.services, ctxWithResolved);
    const content = result.find((f) => f.path === 'src/sso/sso.ts')!.content;

    // No options object and no path params: the signature takes no arguments.
    expect(content).toMatch(/getLogoutUrl\(\): string \{/);
    expect(content).not.toContain('async getLogoutUrl');
    // Query built entirely from the injected client field.
    expect(content).toContain('const query = toQueryString(');
    expect(content).toContain('client_id: this.workos.options.clientId');
    expect(content).toContain('return `${this.workos.baseURL}/sso/logout?${query}`;');
  });

  it('urlBuilder: with no query at all returns the bare base URL + path and skips the toQueryString import', () => {
    // hasQuery is false (no visible params, defaults, or inferFromClient), so
    // the method returns base URL + path with no `?${query}` segment, and the
    // serializer import must not appear when nothing in the service uses it.
    const operation = {
      name: 'getJwksUrl',
      httpMethod: 'get' as const,
      path: '/sso/jwks',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      errors: [],
      injectIdempotencyKey: false,
    };
    const service: Service = { name: 'Sso', operations: [operation] };
    const spec: ApiSpec = { ...emptySpec, services: [service] };
    const ctxWithResolved: EmitterContext = {
      ...ctx,
      spec,
      emitterOptions: { ownedServices: ['Sso'] },
      resolvedOperations: [
        {
          operation,
          service,
          methodName: 'get_jwks_url',
          mountOn: 'Sso',
          defaults: {},
          inferFromClient: [],
          urlBuilder: true,
        },
      ],
    };

    const result = nodeEmitter.generateResources(spec.services, ctxWithResolved);
    const content = result.find((f) => f.path === 'src/sso/sso.ts')!.content;

    expect(content).toMatch(/getJwksUrl\(\): string \{/);
    expect(content).toContain('return `${this.workos.baseURL}/sso/jwks`;');
    expect(content).not.toContain('toQueryString');
    expect(content).not.toContain("import { toQueryString } from '../common/utils/query-string';");
  });

  it('options-object: URL template binds to the SDK field name, not the spec path-param name', () => {
    // When the spec uses `omId` as a path-param name but the baseline options
    // interface exposes `organizationMembershipId`, both the destructure and
    // the URL template should reference `organizationMembershipId` directly —
    // no `organizationMembershipId: omId` rename indirection in the body.
    const operation = {
      name: 'removeOrganizationMembership',
      httpMethod: 'delete' as const,
      path: '/organizations/{organizationId}/groups/{groupId}/organization-memberships/{omId}',
      pathParams: [
        { name: 'organizationId', type: { kind: 'primitive' as const, type: 'string' as const }, required: true },
        { name: 'groupId', type: { kind: 'primitive' as const, type: 'string' as const }, required: true },
        { name: 'omId', type: { kind: 'primitive' as const, type: 'string' as const }, required: true },
      ],
      queryParams: [],
      headerParams: [],
      response: { kind: 'primitive' as const, type: 'unknown' as const },
      errors: [],
      injectIdempotencyKey: false,
    };
    const service: Service = { name: 'Groups', operations: [operation] };
    const spec: ApiSpec = { ...emptySpec, services: [service] };
    const ctxWithBaseline: EmitterContext = {
      ...ctx,
      spec,
      emitterOptions: { ownedServices: ['Groups'] },
      apiSurface: {
        classes: {
          Groups: {
            constructorParams: [{ name: 'workos', type: 'WorkOS' }],
            methods: {
              removeOrganizationMembership: [
                {
                  name: 'removeOrganizationMembership',
                  params: [
                    {
                      name: 'options',
                      type: 'RemoveGroupOrganizationMembershipOptions',
                      passingStyle: 'options_object',
                    },
                  ],
                  returnType: 'Promise<void>',
                  async: true,
                },
              ],
            },
          },
        },
        interfaces: {
          RemoveGroupOrganizationMembershipOptions: {
            fields: {
              organizationId: { type: 'string', required: true },
              groupId: { type: 'string', required: true },
              organizationMembershipId: { type: 'string', required: true },
            },
          },
        },
      } as any,
    };

    const result = generateResources([service], ctxWithBaseline);
    const resourceFile = result.find((f) => f.path === 'src/groups/groups.ts');
    expect(resourceFile).toBeDefined();
    const content = resourceFile!.content;
    expect(content).toContain('const { organizationId, groupId, organizationMembershipId } = options;');
    expect(content).toContain('${encodePathParameter(organizationMembershipId)}');
    expect(content).not.toContain('organizationMembershipId: omId');
    expect(content).not.toContain('encodePathParameter(omId)');
  });

  it('drops brand-new service paths in an existing SDK by default', () => {
    const tmpRoot = createTrackedSdkRoot();
    try {
      const spec: ApiSpec = { ...emptySpec, services: [connectService] };
      const result = nodeEmitter.generateResources(spec.services, { ...ctx, spec, outputDir: tmpRoot });

      expect(result.some((f) => f.path === 'src/connect/connect.ts')).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('adopts brand-new service paths when configured', () => {
    const tmpRoot = createTrackedSdkRoot();
    try {
      const spec: ApiSpec = { ...emptySpec, services: [connectService] };
      const result = nodeEmitter.generateResources(spec.services, {
        ...ctx,
        spec,
        outputDir: tmpRoot,
        emitterOptions: { adoptMissingServices: true },
      } as EmitterContext);

      const resourceFile = result.find((f) => f.path === 'src/connect/connect.ts');
      expect(resourceFile).toBeDefined();
      expect(resourceFile!.content).toContain('export class Connect');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('overwrites tracked files for explicitly owned services', () => {
    const tmpRoot = createTrackedSdkRoot();
    try {
      fs.mkdirSync(path.join(tmpRoot, 'src', 'groups'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'src', 'groups', 'groups.ts'),
        'export class Groups { async createGroup() {} }\n',
      );
      gitQuiet(tmpRoot, 'add', 'src/groups/groups.ts');

      const groupService: Service = {
        name: 'Groups',
        operations: [
          {
            name: 'createGroup',
            httpMethod: 'post',
            path: '/organizations/{organizationId}/groups',
            pathParams: [{ name: 'organizationId', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      };
      const spec: ApiSpec = { ...emptySpec, services: [groupService] };
      const result = nodeEmitter.generateResources(spec.services, {
        ...ctx,
        spec,
        outputDir: tmpRoot,
        emitterOptions: { ownedServices: ['Groups'] },
        apiSurface: {
          classes: {
            Groups: {
              methods: {
                createGroup: [{ name: 'createGroup', params: [], returnType: 'Promise<void>', async: true }],
              },
            },
          },
        } as any,
      } as EmitterContext);

      const resourceFile = result.find((f) => f.path === 'src/groups/groups.ts');
      expect(resourceFile).toBeDefined();
      expect(resourceFile!.overwriteExisting).toBe(true);
      expect(resourceFile!.skipIfExists).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not overwrite protected files for explicitly owned services', () => {
    const tmpRoot = createTrackedSdkRoot();
    try {
      fs.mkdirSync(path.join(tmpRoot, 'src', 'groups'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'src', 'groups', 'groups.ts'),
        '// @oagen-ignore-file\nexport class Groups {}\n',
      );
      gitQuiet(tmpRoot, 'add', 'src/groups/groups.ts');

      const groupService: Service = {
        name: 'Groups',
        operations: [
          {
            name: 'createGroup',
            httpMethod: 'post',
            path: '/organizations/{organizationId}/groups',
            pathParams: [{ name: 'organizationId', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      };
      const spec: ApiSpec = { ...emptySpec, services: [groupService] };
      const result = nodeEmitter.generateResources(spec.services, {
        ...ctx,
        spec,
        outputDir: tmpRoot,
        emitterOptions: { ownedServices: ['Groups'] },
      } as EmitterContext);

      expect(result.some((f) => f.path === 'src/groups/groups.ts')).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('treats prior-manifest generated files as managed before they are git-tracked', () => {
    const tmpRoot = createTrackedSdkRoot();
    try {
      fs.mkdirSync(path.join(tmpRoot, 'src', 'connect'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'src', 'connect', 'connect.ts'),
        ['// This file is auto-generated by oagen. Do not edit.', '', 'export class Connect {}'].join('\n'),
      );

      const spec: ApiSpec = { ...emptySpec, services: [connectService] };
      const result = nodeEmitter.generateResources(spec.services, {
        ...ctx,
        spec,
        outputDir: tmpRoot,
        emitterOptions: { adoptMissingServices: true },
        priorTargetManifestPaths: new Set(['src/connect/connect.ts']),
      } as EmitterContext);

      const resourceFile = result.find((f) => f.path === 'src/connect/connect.ts');
      expect(resourceFile).toBeDefined();
      expect(resourceFile!.overwriteExisting).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('harvests serializer exports from prior-manifest generated files before they are git-tracked', () => {
    const tmpRoot = createTrackedSdkRoot();
    try {
      fs.mkdirSync(path.join(tmpRoot, 'src', 'connect', 'serializers'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'src', 'connect', 'serializers', 'create-m2m-application.serializer.ts'),
        [
          '// This file is auto-generated by oagen. Do not edit.',
          '',
          'export const serializeCreateM2MApplication = (payload: unknown): unknown => payload;',
        ].join('\n'),
      );

      const service: Service = {
        name: 'Connect',
        operations: [
          {
            name: 'createApplication',
            httpMethod: 'post',
            path: '/connect/applications',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            requestBody: { kind: 'model', name: 'CreateM2MApplication' },
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      };
      const spec: ApiSpec = {
        ...emptySpec,
        services: [service],
        models: [
          {
            name: 'CreateM2MApplication',
            fields: [{ name: 'name', type: { kind: 'primitive', type: 'string' }, required: true }],
          },
        ],
      };
      const result = nodeEmitter.generateResources(spec.services, {
        ...ctx,
        spec,
        outputDir: tmpRoot,
        emitterOptions: { adoptMissingServices: true },
        priorTargetManifestPaths: new Set([
          'src/connect/connect.ts',
          'src/connect/serializers/create-m2m-application.serializer.ts',
        ]),
      } as EmitterContext);

      const resourceFile = result.find((f) => f.path === 'src/connect/connect.ts');
      expect(resourceFile?.content).toContain(
        "import { serializeCreateM2MApplication } from './serializers/create-m2m-application.serializer';",
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('body-less POST/PUT operations', () => {
  // The WorkOS client's `post(path, entity, options?)` and `put(path, entity, options?)`
  // REQUIRE the entity argument. Operations with no request body must still pass `{}`
  // or the generated call fails with TS2554 "Expected 2-3 arguments, but got 1".
  const domainModel: Model = {
    name: 'OrganizationDomain',
    fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
  };

  it('passes an empty object body for a body-less POST with a response model', () => {
    const services: Service[] = [
      {
        name: 'OrganizationDomains',
        operations: [
          {
            name: 'verifyOrganizationDomain',
            httpMethod: 'post',
            path: '/organization_domains/{id}/verify',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'OrganizationDomain' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [domainModel] };
    const result = generateResources(services, { ...ctx, spec });
    const resourceFile = result.find((f) => f.path.includes('organization-domains.ts'));
    expect(resourceFile).toBeDefined();
    // The post() call must pass `{}` as the required entity argument.
    expect(resourceFile!.content).toMatch(/await this\.workos\.post<[^>]+>\(`[^`]+`, \{\}\);/);
    expect(resourceFile!.content).not.toMatch(/await this\.workos\.post<[^>]+>\(`[^`]+`\);/);
  });

  it('passes an empty object body for a body-less PUT with a response model', () => {
    const flagModel: Model = {
      name: 'FeatureFlag',
      fields: [{ name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true }],
    };
    const services: Service[] = [
      {
        name: 'FeatureFlags',
        operations: [
          {
            name: 'enableFeatureFlag',
            httpMethod: 'put',
            path: '/feature_flags/{slug}/enable',
            pathParams: [{ name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'FeatureFlag' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [flagModel] };
    const result = generateResources(services, { ...ctx, spec });
    const resourceFile = result.find((f) => f.path.includes('feature-flags.ts'));
    expect(resourceFile).toBeDefined();
    expect(resourceFile!.content).toMatch(/await this\.workos\.put<[^>]+>\(`[^`]+`, \{\}\);/);
    expect(resourceFile!.content).not.toMatch(/await this\.workos\.put<[^>]+>\(`[^`]+`\);/);
  });

  it('does not add a body argument to body-less GET calls', () => {
    const services: Service[] = [
      {
        name: 'OrganizationDomains',
        operations: [
          {
            name: 'getOrganizationDomain',
            httpMethod: 'get',
            path: '/organization_domains/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'OrganizationDomain' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [domainModel] };
    const result = generateResources(services, { ...ctx, spec });
    const resourceFile = result.find((f) => f.path.includes('organization-domains.ts'));
    expect(resourceFile).toBeDefined();
    expect(resourceFile!.content).toMatch(/await this\.workos\.get<[^>]+>\(`[^`]+`\);/);
  });
});

describe('paginated list methods and path params (AutoPaginatable typing)', () => {
  // List methods with PATH parameters destructure those params out of the
  // options object (`const { actionName, ...paginationOptions } = options;`)
  // and pass the REST object to AutoPaginatable/fetchAndDeserialize. The
  // declared second type argument must therefore be the rest type
  // (Omit<FullOptions, pathFields>) — declaring the full options interface
  // fails TS2322 because the rest object lacks the required path-param fields.
  const schemaModel: Model = {
    name: 'AuditLogSchema',
    fields: [{ name: 'version', type: { kind: 'primitive', type: 'number' }, required: true }],
  };

  const paginationQueryParams = [
    { name: 'limit', type: { kind: 'primitive' as const, type: 'number' as const }, required: false },
    { name: 'after', type: { kind: 'primitive' as const, type: 'string' as const }, required: false },
  ];

  const cursorPagination = {
    strategy: 'cursor' as const,
    param: 'after',
    itemType: { kind: 'model' as const, name: 'AuditLogSchema' },
  };

  it('types AutoPaginatable over the rest options when one path param is destructured', () => {
    const services: Service[] = [
      {
        name: 'AuditLogs',
        operations: [
          {
            name: 'listActionSchemas',
            httpMethod: 'get',
            path: '/audit_logs/actions/{actionName}/schemas',
            pathParams: [{ name: 'actionName', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: paginationQueryParams,
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'AuditLogSchema' } },
            pagination: cursorPagination,
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [schemaModel] };
    const result = generateResources(services, { ...ctx, spec });
    const resourceFile = result.find((f) => f.path.includes('audit-logs.ts'));
    expect(resourceFile).toBeDefined();
    const content = resourceFile!.content;

    // The declaration, the constructed value, and the re-fetch lambda must all
    // agree on the rest type actually passed (paginationOptions).
    const expectedMethod = [
      "  async listActionSchemas(options: ListActionSchemasOptions): Promise<AutoPaginatable<AuditLogSchema, Omit<ListActionSchemasOptions, 'actionName'>>> {",
      '    const { actionName, ...paginationOptions } = options;',
      '    return new AutoPaginatable(',
      '      await fetchAndDeserialize<AuditLogSchemaResponse, AuditLogSchema>(',
      '        this.workos,',
      '        `/audit_logs/actions/${encodePathParameter(actionName)}/schemas`,',
      '        deserializeAuditLogSchema,',
      '        paginationOptions,',
      '        { query: paginationOptions },',
      '      ),',
      '      (params) =>',
      '        fetchAndDeserialize<AuditLogSchemaResponse, AuditLogSchema>(',
      '          this.workos,',
      '          `/audit_logs/actions/${encodePathParameter(actionName)}/schemas`,',
      '          deserializeAuditLogSchema,',
      '          params,',
      '          { query: params },',
      '        ),',
      '      paginationOptions,',
      '    );',
      '  }',
    ].join('\n');
    expect(content).toContain(expectedMethod);
    // The full options interface (which requires actionName) must never be the
    // second AutoPaginatable type argument — that is the TS2322 shape.
    expect(content).not.toContain('AutoPaginatable<AuditLogSchema, ListActionSchemasOptions>');
  });

  it('keeps the full options type when no path params are destructured (regression)', () => {
    const services: Service[] = [
      {
        name: 'AuditLogs',
        operations: [
          {
            name: 'listActions',
            httpMethod: 'get',
            path: '/audit_logs/actions',
            pathParams: [],
            queryParams: paginationQueryParams,
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'AuditLogSchema' } },
            pagination: cursorPagination,
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [schemaModel] };
    const result = generateResources(services, { ...ctx, spec });
    const resourceFile = result.find((f) => f.path.includes('audit-logs.ts'));
    expect(resourceFile).toBeDefined();

    // Cursor-only lists must omit the default order on every page.
    const expectedMethod = [
      '  async listActions(options?: ListActionsOptions): Promise<AutoPaginatable<AuditLogSchema, ListActionsOptions>> {',
      '    const paginationOptions = options;',
      '    return new AutoPaginatable(',
      '      await fetchAndDeserialize<AuditLogSchemaResponse, AuditLogSchema>(',
      '        this.workos,',
      "        '/audit_logs/actions',",
      '        deserializeAuditLogSchema,',
      '        paginationOptions,',
      '        { query: paginationOptions },',
      '      ),',
      '      (params) =>',
      '        fetchAndDeserialize<AuditLogSchemaResponse, AuditLogSchema>(',
      '          this.workos,',
      "          '/audit_logs/actions',",
      '          deserializeAuditLogSchema,',
      '          params,',
      '          { query: params },',
      '        ),',
      '      paginationOptions,',
      '    );',
      '  }',
    ].join('\n');
    expect(resourceFile!.content).toContain(expectedMethod);
    expect(resourceFile!.content).not.toContain('Omit<');
  });

  it('omits every destructured path param when there are multiple', () => {
    const memberModel: Model = {
      name: 'GroupMember',
      fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
    };
    const services: Service[] = [
      {
        name: 'Groups',
        operations: [
          {
            name: 'listGroupMembers',
            httpMethod: 'get',
            path: '/organizations/{organizationId}/groups/{groupId}/members',
            pathParams: [
              { name: 'organizationId', type: { kind: 'primitive', type: 'string' }, required: true },
              { name: 'groupId', type: { kind: 'primitive', type: 'string' }, required: true },
            ],
            queryParams: paginationQueryParams,
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'GroupMember' } },
            pagination: {
              strategy: 'cursor',
              param: 'after',
              itemType: { kind: 'model', name: 'GroupMember' },
            },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];

    const spec: ApiSpec = { ...emptySpec, services, models: [memberModel] };
    const result = generateResources(services, { ...ctx, spec });
    const resourceFile = result.find((f) => f.path.includes('groups.ts'));
    expect(resourceFile).toBeDefined();
    const content = resourceFile!.content;

    expect(content).toContain(
      'async listGroupMembers(options: ListGroupMembersOptions): ' +
        "Promise<AutoPaginatable<GroupMember, Omit<ListGroupMembersOptions, 'organizationId' | 'groupId'>>> {",
    );
    expect(content).toContain('const { organizationId, groupId, ...paginationOptions } = options;');
    expect(content).toContain(
      '`/organizations/${encodePathParameter(organizationId)}/groups/${encodePathParameter(groupId)}/members`',
    );
    expect(content).not.toContain('AutoPaginatable<GroupMember, ListGroupMembersOptions>');
  });
});

describe('inline object-literal baseline parameter types', () => {
  // The hand-written workos-node AdminPortal method uses an inline object-literal
  // parameter TYPE (`generateLink({ ... }: { intent: GenerateLinkIntent; ... })`).
  // For an OWNED service, that inline literal frequently diverges from the
  // spec-derived request interface the generated serializer expects (field
  // renames, widened enums, differing optionality), so the emitter adopts the
  // named request-body interface instead of preserving the literal — while
  // still never slugifying the literal text into an interface filename or
  // emitting a named import of a brace-expression.
  const literalType = '{ intent: GenerateLinkIntent; organization: string; returnUrl?: string }';

  const adminPortalService = (requestBody: any): Service => ({
    name: 'AdminPortal',
    operations: [
      {
        name: 'generateLink',
        httpMethod: 'post',
        path: '/portal/generate_link',
        pathParams: [],
        queryParams: [],
        headerParams: [],
        requestBody,
        response: { kind: 'model', name: 'PortalLink' },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  });

  const baselineCtx = (service: Service, models: any[], paramType: string = literalType): EmitterContext => ({
    ...ctx,
    spec: { ...emptySpec, services: [service], models },
    emitterOptions: { ownedServices: ['AdminPortal'] },
    apiSurface: {
      classes: {
        AdminPortal: {
          constructorParams: [{ name: 'workos', type: 'WorkOS' }],
          methods: {
            generateLink: [
              {
                name: 'generateLink',
                params: [{ name: 'options', type: paramType, passingStyle: 'options_object' }],
                returnType: 'Promise<{ link: string }>',
                async: true,
              },
            ],
          },
        },
      },
    } as any,
  });

  it('adopts the named request-body interface instead of the inline literal', () => {
    const service = adminPortalService({ kind: 'model', name: 'GenerateLinkBody' });
    const models = [
      {
        name: 'GenerateLinkBody',
        fields: [
          { name: 'intent', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'organization', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
      {
        name: 'PortalLink',
        fields: [{ name: 'link', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const result = generateResources([service], baselineCtx(service, models));
    const resourceFile = result.find((f) => f.path === 'src/admin-portal/admin-portal.ts');
    expect(resourceFile).toBeDefined();
    const content = resourceFile!.content;

    // The named request interface replaces the inline literal in the signature,
    // so the method param, the request model, and `serialize*` all agree.
    expect(content).toContain('async generateLink(options: GenerateLinkBody)');
    expect(content).toContain('serializeGenerateLinkBody(payload)');
    // The inline literal is gone from the signature.
    expect(content).not.toContain(`options: ${literalType}`);
    // No named import of a brace-expression, and no import path / interface
    // file derived from slugifying the literal type's text.
    expect(content).not.toContain('import type { {');
    expect(content).not.toContain('intent-generate-link-intent');
    expect(result.some((f) => f.path.includes('intent-generate-link-intent'))).toBe(false);
  });

  it('keeps the literal inline when there is no single named request model', () => {
    // A union request body has no single named interface to adopt, so the
    // emitter must fall back to preserving the inline literal (and must still
    // never slugify it into an import).
    const service = adminPortalService({
      kind: 'union',
      variants: [
        { kind: 'model', name: 'SsoLinkBody' },
        { kind: 'model', name: 'DsyncLinkBody' },
      ],
    });
    const models = [
      {
        name: 'SsoLinkBody',
        fields: [{ name: 'organization', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      {
        name: 'DsyncLinkBody',
        fields: [{ name: 'organization', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      { name: 'PortalLink', fields: [{ name: 'link', type: { kind: 'primitive', type: 'string' }, required: true }] },
    ];

    const result = generateResources([service], baselineCtx(service, models));
    const content = result.find((f) => f.path === 'src/admin-portal/admin-portal.ts')!.content;

    expect(content).toContain(`async generateLink(options: ${literalType})`);
    expect(content).not.toContain('import type { {');
  });

  it('keeps a `{ ... } & X` compound intersection inline even with a named request model', () => {
    // The adoption guard targets a PURE object literal. A baseline param that
    // LEADS with a literal but is actually a compound intersection
    // (`{ ... } & WithMetadata`) carries the hand-authored `& X` portion, which
    // a named-interface swap would silently drop. It must be preserved verbatim
    // even though the operation has a single named request-body model.
    const compoundType = `${literalType} & WithMetadata`;
    const service = adminPortalService({ kind: 'model', name: 'GenerateLinkBody' });
    const models = [
      {
        name: 'GenerateLinkBody',
        fields: [
          { name: 'intent', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'organization', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
      { name: 'PortalLink', fields: [{ name: 'link', type: { kind: 'primitive', type: 'string' }, required: true }] },
    ];

    const result = generateResources([service], baselineCtx(service, models, compoundType));
    const content = result.find((f) => f.path === 'src/admin-portal/admin-portal.ts')!.content;

    // The compound type (including the `& WithMetadata` tail) survives intact;
    // it is NOT replaced by the named `GenerateLinkBody` interface.
    expect(content).toContain(`async generateLink(options: ${compoundType})`);
    expect(content).not.toContain('async generateLink(options: GenerateLinkBody)');
    expect(content).not.toContain('import type { {');
  });
});

describe('DELETE query parameters', () => {
  // `WorkOS#delete(path, query?)` takes the query object BARE — unlike
  // get/post/put, whose trailing argument is an options bag (`{ query: ... }`).
  // Emitting the wrapped shape typechecks (the runtime param was `any`) but
  // `URLSearchParams` stringifies the nested object, so the request goes out as
  // `?query=%5Bobject+Object%5D` and every real param is silently dropped.
  const deleteWithQuery = (queryParams: { name: string; type: TypeRef; required: boolean }[]): Service[] => [
    {
      name: 'Vault',
      operations: [
        {
          name: 'deleteObject',
          httpMethod: 'delete',
          path: '/vault/v1/kv/{id}',
          pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
          queryParams,
          headerParams: [],
          response: { kind: 'primitive', type: 'unknown' },
          errors: [],
          injectIdempotencyKey: false,
        },
      ],
    },
  ];

  it('passes the query object bare, not wrapped in `{ query: ... }`', () => {
    const services = deleteWithQuery([
      { name: 'version_check', type: { kind: 'primitive', type: 'string' }, required: false },
    ]);
    const result = generateResources(services, { ...ctx, spec: { ...emptySpec, services } });
    const content = result.find((f) => f.path.includes('vault.ts'))!.content;

    expect(content).toContain(
      'await this.workos.delete(`/vault/v1/kv/${encodePathParameter(id)}`, ' +
        '{ ...(options.versionCheck !== undefined && { version_check: options.versionCheck }) });',
    );
    // The wrapped shape is the `?query=[object Object]` bug.
    expect(content).not.toContain('this.workos.delete(`/vault/v1/kv/${encodePathParameter(id)}`, { query:');
  });

  it('keeps a required query param bare', () => {
    const services = deleteWithQuery([
      { name: 'organization_id', type: { kind: 'primitive', type: 'string' }, required: true },
    ]);
    const result = generateResources(services, { ...ctx, spec: { ...emptySpec, services } });
    const content = result.find((f) => f.path.includes('vault.ts'))!.content;

    expect(content).toContain(
      'await this.workos.delete(`/vault/v1/kv/${encodePathParameter(id)}`, ' +
        '{ organization_id: options.organizationId });',
    );
    expect(content).not.toContain('{ query:');
  });

  it('emits no trailing argument when the delete has no query params', () => {
    const services = deleteWithQuery([]);
    const result = generateResources(services, { ...ctx, spec: { ...emptySpec, services } });
    const content = result.find((f) => f.path.includes('vault.ts'))!.content;

    expect(content).toContain('await this.workos.delete(`/vault/v1/kv/${encodePathParameter(id)}`);');
  });
});

describe('@oagen-ignore region method filtering', () => {
  // `ignoredResourceMethodNames` scans @oagen-ignore-start/end regions in the
  // existing on-disk resource file and the plan filter drops matching method
  // names so user-preserved legacy methods are not re-emitted as duplicates.
  // Generic methods (`name<T>(...)`, including multi-line type-parameter lists
  // with constraints/defaults and nested angle brackets) must be caught too —
  // on the SSO pass, region-protected getProfile<T>/getProfileAndToken<T> were
  // re-appended as duplicates on every regen.
  const ssoOp = (name: string, opPath: string) =>
    ({
      name,
      httpMethod: 'get',
      path: opPath,
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'model', name: 'Profile' },
      errors: [],
      injectIdempotencyKey: false,
    }) as Service['operations'][number];

  it('filters region-protected generic methods (single-line and multi-line type params)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-ignore-region-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'src', 'sso'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, 'src', 'sso', 'sso.ts'),
        [
          "import type { WorkOS } from '../workos';",
          '',
          'export class Sso {',
          '  constructor(private readonly workos: WorkOS) {}',
          '',
          '  // @oagen-ignore-start',
          '  async getProfile<T extends Record<string, unknown> = Record<string, unknown>>(accessToken: string): Promise<T> {',
          '    return {} as T;',
          '  }',
          '  // @oagen-ignore-end',
          '',
          '  // @oagen-ignore-start',
          '  async getProfileAndToken<',
          '    T extends Record<string, unknown> = Record<string, unknown>,',
          '  >(payload: { code: string }): Promise<T> {',
          '    return {} as T;',
          '  }',
          '  // @oagen-ignore-end',
          '',
          '  // @oagen-ignore-start',
          '  getAuthorizationUrl(options: { provider: string }): string {',
          "    return '';",
          '  }',
          '  // @oagen-ignore-end',
          '}',
          '',
        ].join('\n'),
      );

      const service: Service = {
        name: 'Sso',
        operations: [
          ssoOp('getProfile', '/sso/profile'),
          ssoOp('getProfileAndToken', '/sso/token'),
          ssoOp('getAuthorizationUrl', '/sso/authorize'),
          {
            name: 'deleteConnection',
            httpMethod: 'delete',
            path: '/connections/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [],
            headerParams: [],
            response: { kind: 'primitive', type: 'unknown' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      };
      const profileModel: Model = {
        name: 'Profile',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      };
      const spec: ApiSpec = { ...emptySpec, services: [service], models: [profileModel] };

      const result = generateResources([service], {
        ...ctx,
        spec,
        outputDir: tmpRoot,
        emitterOptions: { ownedServices: ['Sso'] },
      } as EmitterContext);

      const resourceFile = result.find((f) => f.path === 'src/sso/sso.ts');
      expect(resourceFile).toBeDefined();
      const content = resourceFile!.content;
      // The non-protected method is still emitted…
      expect(content).toContain('async deleteConnection');
      // …but region-protected methods are not re-emitted, generic or not.
      expect(content).not.toContain('async getProfile(');
      expect(content).not.toContain('async getProfileAndToken(');
      expect(content).not.toContain('getAuthorizationUrl(');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('resolveResourceClassName', () => {
  it('uses overlay name when baseline has compatible constructor', () => {
    const service: Service = { name: 'Organizations', operations: [] };
    const ctxWithBaseline: EmitterContext = {
      ...ctx,
      apiSurface: {
        classes: {
          Organizations: {
            constructorParams: [{ name: 'workos', type: 'WorkOS' }],
          },
        },
      } as any,
    };
    expect(resolveResourceClassName(service, ctxWithBaseline)).toBe('Organizations');
  });

  it('appends Endpoints suffix when IR name collides with overlay name', () => {
    const service: Service = {
      name: 'Webhooks',
      operations: [
        {
          name: 'listWebhooks',
          httpMethod: 'get',
          path: '/webhooks',
          pathParams: [],
          queryParams: [],
          headerParams: [],
          response: { kind: 'primitive', type: 'unknown' },
          errors: [],
          injectIdempotencyKey: false,
        },
      ],
    };
    const ctxWithIncompat: EmitterContext = {
      ...ctx,
      apiSurface: {
        classes: {
          Webhooks: {
            constructorParams: [{ name: 'crypto', type: 'CryptoProvider' }],
          },
        },
      } as any,
      resolvedOperations: [
        {
          operation: service.operations[0],
          service,
          methodName: 'list_webhooks',
          mountOn: 'Webhooks',
          defaults: {},
          inferFromClient: [],
          urlBuilder: false,
        },
      ],
    };
    expect(resolveResourceClassName(service, ctxWithIncompat)).toBe('WebhooksEndpoints');
    expect(resolveResourceDir(service, ctxWithIncompat)).toBe('webhooks');

    const result = generateResources([service], { ...ctxWithIncompat, spec: { ...emptySpec, services: [service] } });
    expect(result.some((f) => f.path === 'src/webhooks/webhooks-endpoints.ts')).toBe(true);
    expect(result.some((f) => f.path === 'src/webhooks-endpoints/webhooks-endpoints.ts')).toBe(false);
  });
});

describe('hasCompatibleConstructor', () => {
  it('returns true when no baseline exists', () => {
    expect(hasCompatibleConstructor('NewService', ctx)).toBe(true);
  });

  it('returns true when baseline has workos: WorkOS param', () => {
    const ctxWithBaseline: EmitterContext = {
      ...ctx,
      apiSurface: {
        classes: {
          Organizations: {
            constructorParams: [{ name: 'workos', type: 'WorkOS' }],
          },
        },
      } as any,
    };
    expect(hasCompatibleConstructor('Organizations', ctxWithBaseline)).toBe(true);
  });

  it('returns false when baseline has incompatible constructor', () => {
    const ctxWithIncompat: EmitterContext = {
      ...ctx,
      apiSurface: {
        classes: {
          Webhooks: {
            constructorParams: [{ name: 'crypto', type: 'CryptoProvider' }],
          },
        },
      } as any,
    };
    expect(hasCompatibleConstructor('Webhooks', ctxWithIncompat)).toBe(false);
  });

  it('returns true when baseline has no constructor params', () => {
    const ctxWithEmptyCtor: EmitterContext = {
      ...ctx,
      apiSurface: {
        classes: {
          Utils: {
            constructorParams: [],
          },
        },
      } as any,
    };
    expect(hasCompatibleConstructor('Utils', ctxWithEmptyCtor)).toBe(true);
  });
});
