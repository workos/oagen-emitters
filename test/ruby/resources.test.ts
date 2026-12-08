import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Operation, Model, ResolvedOperation } from '@workos/oagen';
import { defaultSdkBehavior, toSnakeCase, toPascalCase } from '@workos/oagen';
import { generateResources } from '../../src/ruby/resources.js';
import { generateRbiFiles } from '../../src/ruby/rbi.js';

function makeSpec(services: Service[], models: Model[] = []): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

/** Build resolvedOperations from services so groupByMount works. */
function buildResolvedOps(services: Service[]): ResolvedOperation[] {
  const ops: ResolvedOperation[] = [];
  for (const service of services) {
    const mountOn = toPascalCase(service.name);
    for (const op of service.operations) {
      ops.push({
        operation: op,
        service,
        methodName: toSnakeCase(op.name),
        mountOn,
        defaults: {},
        inferFromClient: [],
        urlBuilder: false,
      });
    }
  }
  return ops;
}

function makeCtx(spec: ApiSpec): EmitterContext {
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    resolvedOperations: buildResolvedOps(spec.services),
  };
}

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    name: 'listOrganizations',
    httpMethod: 'get',
    path: '/organizations',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    requestBody: undefined,
    response: { kind: 'model', name: 'Organization' },
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

describe('ruby/resources', () => {
  it('returns empty for no services', () => {
    const spec = makeSpec([]);
    expect(generateResources([], makeCtx(spec))).toEqual([]);
  });

  // ── P0-1: request_options forwarding ────────────────────────────────────

  it('forwards request_options to the unified request helper', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'getOrganization',
            httpMethod: 'get',
            path: '/organizations/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
          }),
        ],
      },
    ];
    const spec = makeSpec(services);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // Uses the unified @client.request helper
    expect(content).toContain('@client.request(');
    expect(content).toContain('method: :get');
    expect(content).toContain('request_options: request_options');
    // Should NOT use the two-layer execute_request(X_request(...)) pattern
    expect(content).not.toContain('execute_request(');
    expect(content).not.toContain('get_request(');
  });

  it('forwards request_options in POST methods', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'createOrganization',
            httpMethod: 'post',
            path: '/organizations',
            requestBody: { kind: 'model', name: 'CreateOrganizationRequest' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'CreateOrganizationRequest',
        fields: [{ name: 'name', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    expect(content).toContain('@client.request(');
    expect(content).toContain('method: :post');
    expect(content).toContain('body: body');
    expect(content).toContain('request_options: request_options');
  });

  it('lets nullable optional body fields be cleared with an explicit nil', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'updateOrganization',
            httpMethod: 'put',
            path: '/organizations/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            requestBody: { kind: 'model', name: 'UpdateOrganizationRequest' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'UpdateOrganizationRequest',
        fields: [
          // Non-nullable optional: keeps the historical nil-means-omit behavior.
          { name: 'name', type: { kind: 'primitive', type: 'string' }, required: false },
          // Nullable optional: clearable via explicit nil.
          {
            name: 'external_id',
            type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } },
            required: false,
          },
        ],
      },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // Nullable field defaults to the OMIT sentinel; non-nullable stays nil.
    expect(content).toContain('external_id: WorkOS::OMIT');
    expect(content).toContain('name: nil');

    // Non-nullable optional stays in the compacted literal.
    expect(content).toContain("'name' => name");
    expect(content).toContain('}.compact');

    // Nullable field is conditionally assigned so an explicit nil survives.
    expect(content).toContain("body['external_id'] = external_id unless external_id.equal?(WorkOS::OMIT)");
    // It must NOT be part of the compacted literal (that would drop nil).
    expect(content).not.toContain("'external_id' => external_id");
  });

  it.each([
    ['updateDataIntegrationApiKey', 'secret'],
    ['updateDataIntegrationClientCredentials', 'client_secret'],
    ['authorizeDataIntegration', undefined],
  ])('exposes every Pipes request variant in the RBI for %s', (name, credential) => {
    const common: Model['fields'] = [
      { name: 'user_id', type: { kind: 'primitive', type: 'string' }, required: true },
      {
        name: 'account_display_name',
        type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } },
        required: false,
      },
      ...(credential
        ? [{ name: credential, type: { kind: 'primitive', type: 'string' } as const, required: true }]
        : []),
    ];
    const selector: Model['fields'] = [
      { name: 'connected_account_id', type: { kind: 'primitive', type: 'string' }, required: true },
    ];
    const models: Model[] = [
      { name: 'CompatibilityRequest', fields: common },
      {
        name: 'ReauthorizeRequest',
        fields: [
          ...common,
          { name: 'connection_intent', type: { kind: 'literal', value: 'reauthorize' }, required: true },
          ...selector,
        ],
      },
      {
        name: 'OtherRequest',
        fields: credential
          ? [...common, ...selector]
          : [...common, { name: 'connection_intent', type: { kind: 'literal', value: 'add' }, required: true }],
      },
    ];
    const services: Service[] = [
      {
        name: 'Pipes',
        operations: [
          makeOp({
            name,
            httpMethod: credential ? 'put' : 'post',
            path: '/data-integrations/{slug}',
            pathParams: [{ name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true }],
            requestBody: {
              kind: 'union',
              compositionKind: 'oneOf',
              variants: models.map((m) => ({ kind: 'model', name: m.name })),
            },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, models);
    const ctx = makeCtx(spec);
    const rbi = generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/pipes.rbi')!.content;
    const runtime = generateResources(services, ctx)[0].content;

    expect(rbi).toContain('connection_intent: T.nilable(String)');
    expect(rbi).toContain('connected_account_id: T.nilable(String)');
    expect(rbi).toContain(
      `def ${toSnakeCase(name)}(slug:, user_id:, ${credential ? `${credential}:, ` : ''}` +
        'account_display_name: nil, connection_intent: nil, connected_account_id: nil, request_options: {}); end',
    );
    expect(runtime).toContain('connection_intent: nil');
    expect(runtime).toContain('connected_account_id: nil');
    expect(runtime).toContain("'connection_intent' => connection_intent");
    expect(runtime).toContain("'connected_account_id' => connected_account_id");
    expect(runtime).toContain(
      "body['account_display_name'] = account_display_name unless account_display_name.equal?(WorkOS::OMIT)",
    );
    expect(runtime).not.toContain('raise ArgumentError');
  });

  it('keeps a common union field optional when only some variants require it', () => {
    const models: Model[] = [true, false].map((required, i) => ({
      name: `Request${i}`,
      fields: [{ name: 'organization_id', type: { kind: 'primitive', type: 'string' }, required }],
    }));
    const services: Service[] = [
      {
        name: 'Pipes',
        operations: [
          makeOp({
            name: 'authorize',
            requestBody: {
              kind: 'nullable',
              inner: { kind: 'union', variants: models.map((m) => ({ kind: 'model', name: m.name })) },
            },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, models);
    const rbi = generateRbiFiles(spec, makeCtx(spec)).find((f) => f.path === 'rbi/workos/pipes.rbi')!.content;
    expect(rbi).toContain('def authorize(organization_id: nil, request_options: {}); end');
  });

  it.each(['createOrganizationConnectedAccount', 'updateOrganizationConnectedAccount'])(
    'keeps the current spec-required user_id in %s',
    (name) => {
      const services: Service[] = [
        {
          name: 'Pipes',
          operations: [
            makeOp({
              name,
              httpMethod: 'post',
              path: '/organizations/{organization_id}/connected_accounts/{slug}',
              pathParams: ['organization_id', 'slug'].map((name) => ({
                name,
                type: { kind: 'primitive', type: 'string' },
                required: true,
              })),
              queryParams: [
                { name: 'connected_account_id', type: { kind: 'primitive', type: 'string' }, required: false },
              ],
              requestBody: { kind: 'model', name: 'OrganizationWriteRequest' },
            }),
          ],
        },
      ];
      const spec = makeSpec(services, [
        {
          name: 'OrganizationWriteRequest',
          fields: [{ name: 'user_id', type: { kind: 'primitive', type: 'string' }, required: true }],
        },
      ]);
      const ctx = makeCtx(spec);
      const rbi = generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/pipes.rbi')!.content;
      expect(rbi).toContain(
        `def ${toSnakeCase(name)}(organization_id:, slug:, user_id:, connected_account_id: nil, request_options: {}); end`,
      );
      expect(generateResources(services, ctx)[0].content).toContain('user_id:,');
    },
  );

  it.each([
    ['grant_type', 'authorization_code', 'refresh_token'],
    ['application_type', 'oauth', 'm2m'],
  ])('does not default or restrict the union discriminator %s', (field, first, second) => {
    const models: Model[] = [first, second].map((value, i) => ({
      name: `Variant${i}`,
      fields: [{ name: field, type: { kind: 'literal', value }, required: true }],
    }));
    const services: Service[] = [
      {
        name: 'Example',
        operations: [
          makeOp({
            name: 'create',
            httpMethod: 'post',
            requestBody: { kind: 'union', variants: models.map((m) => ({ kind: 'model', name: m.name })) },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, models);
    const ctx = makeCtx(spec);
    const runtime = generateResources(services, ctx)[0].content;
    const rbi = generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/example.rbi')!.content;
    expect(runtime).toContain(`${field}:,`);
    expect(runtime).not.toContain('raise ArgumentError');
    expect(rbi).toContain(`def create(${field}:, request_options: {}); end`);
  });

  // ── P0-2: pagination cursor direction ──────────────────────────────────

  it('uses after cursor for fetch_next lambda (not before)', () => {
    const listModel: Model = {
      name: 'OrganizationList',
      fields: [
        {
          name: 'data',
          type: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
          required: true,
        },
        {
          name: 'list_metadata',
          type: { kind: 'model', name: 'ListMetadata' },
          required: true,
        },
      ],
    };
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'listOrganizations',
            httpMethod: 'get',
            path: '/organizations',
            queryParams: [
              { name: 'before', type: { kind: 'primitive', type: 'string' }, required: false },
              { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
              { name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false },
            ],
            response: { kind: 'model', name: 'OrganizationList' },
            pagination: {
              strategy: 'cursor',
              param: 'before',
              dataPath: 'data',
              itemType: { kind: 'model', name: 'Organization' },
            },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      listModel,
      {
        name: 'ListMetadata',
        fields: [
          { name: 'before', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: false },
          { name: 'after', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: false },
        ],
      },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // fetch_next lambda receives cursor string; the recursive call passes after: cursor
    expect(content).toContain('after: cursor');
    // Must NOT pass before: cursor in the recursive call
    expect(content).not.toMatch(/before: cursor/);
    // Follow-up pages must drop the caller's before cursor: sending it next to
    // the new after cursor asks the API for a conflicting window.
    const fetchNext = content.match(/fetch_next = ->\(cursor\) \{[\s\S]*?\n\s*\}/)![0];
    expect(fetchNext).toContain('before: nil');
    expect(fetchNext).not.toContain('before: before');
    // Should use ListStruct.from_response
    expect(content).toContain('ListStruct.from_response(');
  });

  it('reads pagination order default from the spec rather than hardcoding "desc"', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'listOrganizations',
            queryParams: [
              { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
              { name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false },
              {
                name: 'order',
                type: { kind: 'primitive', type: 'string' },
                required: false,
                default: 'desc',
              },
            ],
            pagination: {
              strategy: 'cursor',
              param: 'after',
              dataPath: 'data',
              itemType: { kind: 'model', name: 'Organization' },
            },
          }),
        ],
      },
    ];
    const content = generateResources(services, makeCtx(makeSpec(services)))[0].content;
    expect(content).toContain("order: 'desc'");
  });

  it("emits order: nil when the spec carries no default (no 'desc' hardcode)", () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'listOrganizations',
            queryParams: [
              { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
              { name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false },
              { name: 'order', type: { kind: 'primitive', type: 'string' }, required: false },
            ],
            pagination: {
              strategy: 'cursor',
              param: 'after',
              dataPath: 'data',
              itemType: { kind: 'model', name: 'Organization' },
            },
          }),
        ],
      },
    ];
    const content = generateResources(services, makeCtx(makeSpec(services)))[0].content;
    expect(content).toContain('order: nil');
    expect(content).not.toContain("order: 'desc'");
  });

  // ── P0-3: paginated response shape detection ──────────────────────────

  it('generates ListStruct for paginated endpoints with array response type', () => {
    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          makeOp({
            name: 'listSessions',
            httpMethod: 'get',
            path: '/user_management/users/{id}/sessions',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            queryParams: [
              { name: 'before', type: { kind: 'primitive', type: 'string' }, required: false },
              { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
              { name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false },
            ],
            // Response is typed as array in IR, but endpoint is actually paginated
            response: { kind: 'array', items: { kind: 'model', name: 'Session' } },
            pagination: {
              strategy: 'cursor',
              param: 'after',
              dataPath: 'data',
              itemType: { kind: 'model', name: 'Session' },
            },
          }),
        ],
      },
    ];
    const spec = makeSpec(services);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // Should generate ListStruct.from_response, not bare array mapping
    expect(content).toContain('ListStruct.from_response(');
    // Should NOT be treating response as bare array
    expect(content).not.toContain('(parsed || []).map');
    // Follow-up pages drop the caller's before cursor here too.
    const fetchNext = content.match(/fetch_next = ->\(cursor\) \{[\s\S]*?\n\s*\}/)![0];
    expect(fetchNext).toContain('before: nil');
    expect(fetchNext).not.toContain('before: before');

    // The RBI must agree with the runtime: a ListStruct, not T::Array.
    const rbi = generateRbiFiles(spec, makeCtx(spec)).find((f) => f.path === 'rbi/workos/user_management.rbi')!.content;
    expect(rbi).toContain('.returns(WorkOS::Types::ListStruct)');
    expect(rbi).not.toContain('T::Array[WorkOS::Session]');
  });

  it('preserves bare array handling for non-paginated array endpoints', () => {
    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          makeOp({
            name: 'getUserIdentities',
            httpMethod: 'get',
            path: '/user_management/users/{id}/identities',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            // Array response, no pagination
            response: { kind: 'array', items: { kind: 'model', name: 'Identity' } },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      { name: 'Identity', fields: [{ name: 'type', type: { kind: 'primitive', type: 'string' }, required: true }] },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // Should be bare array mapping (no pagination)
    expect(content).toContain('(parsed || []).map');
    expect(content).not.toContain('ListStruct');

    const rbi = generateRbiFiles(spec, makeCtx(spec)).find((f) => f.path === 'rbi/workos/user_management.rbi')!.content;
    expect(rbi).toContain('.returns(T::Array[WorkOS::Identity])');
    expect(rbi).not.toContain('ListStruct');
  });

  // ── P0-4: DELETE with body ─────────────────────────────────────────────

  it('generates body for DELETE endpoints with requestBody', () => {
    const services: Service[] = [
      {
        name: 'Authorization',
        operations: [
          makeOp({
            name: 'removeRole',
            httpMethod: 'delete',
            path: '/authorization/memberships/{id}/role_assignments',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            requestBody: { kind: 'model', name: 'RemoveRoleRequest' },
            response: { kind: 'primitive', type: 'unknown' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'RemoveRoleRequest',
        fields: [
          { name: 'role_slug', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'resource_id', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // Should construct a body hash
    expect(content).toContain('body = {');
    expect(content).toContain("'role_slug' => role_slug");
    // Should pass body to the request helper
    expect(content).toContain('@client.request(');
    expect(content).toContain('body: body');
  });

  it('does not generate body for DELETE without requestBody', () => {
    const services: Service[] = [
      {
        name: 'Items',
        operations: [
          makeOp({
            name: 'deleteItem',
            httpMethod: 'delete',
            path: '/items/{id}',
            pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
            response: { kind: 'primitive', type: 'unknown' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // No body construction
    expect(content).not.toContain('body = {');
    expect(content).toContain('method: :delete');
  });

  // ── P0-5: path/body parameter name collision ───────────────────────────

  it('disambiguates colliding path and body parameter names', () => {
    const services: Service[] = [
      {
        name: 'Authorization',
        operations: [
          makeOp({
            name: 'createRolePermission',
            httpMethod: 'post',
            path: '/authorization/roles/{slug}/permissions',
            pathParams: [{ name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true }],
            requestBody: { kind: 'model', name: 'CreateRolePermissionRequest' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'CreateRolePermissionRequest',
        fields: [{ name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // Should have both slug: (path) and body_slug: (body) in signature
    expect(content).toContain('slug:');
    expect(content).toContain('body_slug:');

    // Path interpolation uses slug (the path param) with Util.encode_path
    expect(content).toContain('WorkOS::Util.encode_path(slug)');

    // Body hash uses body_slug for the wire name "slug"
    expect(content).toContain("'slug' => body_slug");

    // YARD doc should mention both params
    expect(content).toContain('@param slug');
    expect(content).toContain('@param body_slug');
  });

  it('declares a colliding body field under its body_ name in the .rbi', () => {
    // The shape of add_organization_role_permission: the role's `slug` is in
    // the path and the permission's `slug` is in the body. The signature used
    // to drop the body field as a duplicate name, so Sorbet saw a method one
    // required keyword short of the real one.
    const services: Service[] = [
      {
        name: 'Authorization',
        operations: [
          makeOp({
            name: 'addOrganizationRolePermission',
            httpMethod: 'post',
            path: '/authorization/organizations/{organization_id}/roles/{slug}/permissions',
            pathParams: [
              { name: 'organization_id', type: { kind: 'primitive', type: 'string' }, required: true },
              { name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true },
            ],
            requestBody: { kind: 'model', name: 'AddRolePermission' },
            response: { kind: 'model', name: 'Role' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'AddRolePermission',
        fields: [
          { name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true },
          // An optional field can collide too, and is renamed the same way.
          { name: 'organization_id', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
      { name: 'Role', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
    ]);
    const ctx = makeCtx(spec);
    const runtime = generateResources(services, ctx)[0].content;
    const rbi = generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/authorization.rbi')!.content;

    expect(rbi).toContain('body_slug: String');
    expect(rbi).toContain('body_organization_id: T.nilable(String)');
    expect(rbi).toContain(
      'def add_organization_role_permission(organization_id:, slug:, body_slug:, body_organization_id: nil, request_options: {}); end',
    );

    // The signature and the method take the same keywords, in the same order.
    const keywords = (source: string): string[] =>
      /def add_organization_role_permission\(([^)]*)\)/
        .exec(source)![1]
        .split(',')
        .map((param) => param.trim().split(':')[0]);
    expect(keywords(rbi)).toEqual(keywords(runtime));
  });

  it('does not rename body fields that do not collide with path params', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          makeOp({
            name: 'createOrganization',
            httpMethod: 'post',
            path: '/organizations',
            requestBody: { kind: 'model', name: 'CreateOrganizationRequest' },
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'CreateOrganizationRequest',
        fields: [{ name: 'name', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ]);
    const files = generateResources(services, makeCtx(spec));
    const content = files[0].content;

    // name: should be used directly (no body_ prefix)
    expect(content).toContain('name:');
    expect(content).not.toContain('body_name');
  });

  it('emits url-builder methods with inferFromClient params as optional overrides', () => {
    const op = makeOp({
      name: 'getAuthorizationUrl',
      httpMethod: 'get',
      path: '/user_management/authorize',
      queryParams: [
        {
          name: 'client_id',
          type: { kind: 'primitive', type: 'string' },
          required: true,
          description: 'The unique identifier of the WorkOS environment client.',
        },
        { name: 'redirect_uri', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'state', type: { kind: 'primitive', type: 'string' }, required: false },
      ],
      response: { kind: 'primitive', type: 'unknown' },
    });
    const services: Service[] = [{ name: 'UserManagement', operations: [op] }];
    const spec = makeSpec(services);
    const ctx = makeCtx(spec);
    ctx.resolvedOperations = [
      {
        operation: op,
        service: services[0],
        methodName: 'get_authorization_url',
        mountOn: 'UserManagement',
        defaults: { response_type: 'code' },
        inferFromClient: ['client_id'],
        urlBuilder: true,
      } as ResolvedOperation,
    ];

    const files = generateResources(services, ctx);
    const content = files[0].content;

    // Emits a method (no longer skipped) that builds the URL client-side
    expect(content).toContain('def get_authorization_url(');
    expect(content).toContain("uri = URI.join(@client.base_url, '/user_management/authorize')");
    expect(content).toContain('uri.query = URI.encode_www_form(params) unless params.empty?');
    expect(content).toContain("require 'uri'");
    // No HTTP request
    expect(content).not.toContain('@client.request(');
    // client_id surfaces as an optional override, not a required kwarg
    expect(content).toContain('client_id: nil');
    expect(content).toContain('redirect_uri:,');
    // Constant defaults injected
    expect(content).toContain("params['response_type'] = 'code'");
    // Client config only fills client_id when the caller did not pass one
    expect(content).toContain(
      "params['client_id'] = @client.client_id if !params.key?('client_id') && !@client.client_id.nil?",
    );
    // YARD documents the fallback and String return
    expect(content).toContain("Defaults to the client's configured client_id.");
    expect(content).toContain('# @return [String]');
    const rbi = generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/user_management.rbi')!.content;
    expect(rbi).toContain('def get_authorization_url(redirect_uri:, client_id: nil, state: nil); end');
  });

  it('emits optional variant members with a nil default, trailing order, and omit-when-unset dispatch', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      {
        name: 'CreateUserRequest',
        fields: [
          { name: 'email', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'password', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'password_hash', type: { kind: 'primitive', type: 'string' }, required: false },
          {
            name: 'password_hash_type',
            type: { kind: 'enum', name: 'CreateUserPasswordHashType' },
            required: false,
          },
          {
            name: 'password_salt_position',
            type: { kind: 'enum', name: 'CreateUserPasswordSaltPosition' },
            required: false,
          },
        ],
      },
    ];

    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          makeOp({
            name: 'createUser',
            httpMethod: 'post',
            path: '/user_management/users',
            requestBody: { kind: 'model', name: 'CreateUserRequest' },
            response: { kind: 'model', name: 'User' },
            parameterGroups: [
              {
                name: 'password',
                optional: true,
                variants: [
                  {
                    name: 'plaintext',
                    parameters: [{ name: 'password', type: { kind: 'primitive', type: 'string' }, required: false }],
                  },
                  {
                    name: 'hashed',
                    parameters: [
                      // The optional member is listed first on purpose: the
                      // emitter must reorder it after the required members so
                      // the `nil` default trails in the keyword signature.
                      {
                        name: 'password_salt_position',
                        type: { kind: 'enum', name: 'CreateUserPasswordSaltPosition' },
                        required: false,
                      },
                      { name: 'password_hash', type: { kind: 'primitive', type: 'string' }, required: false },
                      {
                        name: 'password_hash_type',
                        type: { kind: 'enum', name: 'CreateUserPasswordHashType' },
                        required: false,
                      },
                    ],
                    optionalParameters: ['password_salt_position'],
                  },
                ],
              },
            ],
          }),
        ],
      },
    ];

    const spec = makeSpec(services, models);
    const ctx = makeCtx(spec);
    const content = generateResources(services, ctx)[0].content;

    // Optional member trails the required ones in the Data.define member list
    // and defaults to nil in the initialize override.
    expect(content).toContain('Data.define(:password_hash, :password_hash_type, :password_salt_position) do');
    expect(content).toContain('def initialize(password_hash:, password_hash_type:, password_salt_position: nil)');
    expect(content).toContain('super');
    // YARD marks it nilable; required members stay non-nil.
    expect(content).toContain('#   @return [WorkOS::Types::CreateUserPasswordSaltPosition, nil]');
    expect(content).toContain('#   @return [WorkOS::Types::CreateUserPasswordHashType]');

    // Dispatch omits the optional member when unset, and writes required
    // members unconditionally.
    expect(content).toContain(
      "body['password_salt_position'] = password.password_salt_position unless password.password_salt_position.nil?",
    );
    expect(content).toContain("body['password_hash'] = password.password_hash\n");
    expect(content).not.toContain("body['password_hash'] = password.password_hash unless");

    // The Sorbet sigs mirror the optionality.
    const rbi = generateRbiFiles(spec, ctx).find((f) => f.content.includes('class PasswordHashed'));
    expect(rbi).toBeDefined();
    const hashedRbi = rbi!.content.slice(rbi!.content.indexOf('class PasswordHashed'));
    expect(hashedRbi).toContain('sig { returns(T.nilable(String)) }\n      def password_salt_position; end');
    expect(hashedRbi).toContain('password_hash: String,');
    expect(hashedRbi).toContain('password_salt_position: T.nilable(String)');
    expect(rbi!.content).toContain('def create_user(email:, password: nil, request_options: {}); end');
  });

  it('leaves variants without optional members byte-identical to a bare Data.define', () => {
    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          makeOp({
            name: 'createUser',
            httpMethod: 'post',
            path: '/user_management/users',
            requestBody: { kind: 'model', name: 'CreateUserRequest' },
            response: { kind: 'model', name: 'User' },
            parameterGroups: [
              {
                name: 'password',
                optional: true,
                variants: [
                  {
                    name: 'hashed',
                    parameters: [
                      { name: 'password_hash', type: { kind: 'primitive', type: 'string' }, required: false },
                      { name: 'password_hash_type', type: { kind: 'primitive', type: 'string' }, required: false },
                    ],
                  },
                ],
              },
            ],
          }),
        ],
      },
    ];
    const spec = makeSpec(services, [
      {
        name: 'User',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      {
        name: 'CreateUserRequest',
        fields: [
          { name: 'password_hash', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'password_hash_type', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ]);
    const content = generateResources(services, makeCtx(spec))[0].content;

    // No initialize override, no nil defaults, no guarded body writes.
    expect(content).toContain('PasswordHashed = Data.define(:password_hash, :password_hash_type)\n');
    expect(content).not.toContain('def initialize(password_hash:');
    expect(content).toContain("body['password_hash_type'] = password.password_hash_type\n");
    expect(content).not.toContain('unless password.');
  });
});
