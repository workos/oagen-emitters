import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Operation, Service } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateResources } from '../../src/rust/resources.js';
import { UnionRegistry } from '../../src/rust/type-map.js';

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

/**
 * Build a resolved-operations-aware context. The Rust emitter groups
 * operations by `mountOn`, which the resolver populates; tests that want to
 * exercise the per-resource emitter need to seed those entries themselves.
 */
function ctxWithResolved(services: Service[]): EmitterContext {
  return {
    ...ctx,
    spec: { ...emptySpec, services },
    resolvedOperations: services.flatMap((service) =>
      service.operations.map((operation) => ({
        service,
        operation,
        methodName: operation.name,
        mountOn: service.name,
        defaults: {},
        inferFromClient: [],
        urlBuilder: false,
      })),
    ),
  };
}

describe('rust/resources', () => {
  it('redacts spec-marked HTTP parameters and constructor inputs', () => {
    const service: Service = {
      name: 'Secrets',
      operations: [
        {
          name: 'validate',
          httpMethod: 'get',
          path: '/validate',
          pathParams: [],
          headerParams: [],
          queryParams: [
            { name: 'value', required: true, type: { kind: 'primitive', type: 'string', format: 'password' } },
          ],
          response: { kind: 'primitive', type: 'boolean' },
          errors: [],
          injectIdempotencyKey: false,
        },
      ],
    };
    const file = generateResources([service], ctxWithResolved([service]), new UnionRegistry()).find(
      (f) => f.path === 'src/resources/secrets.rs',
    )!;
    expect(file.content).toContain('pub value: crate::SecretString');
    expect(file.content).toContain('value: impl Into<crate::SecretString>');
  });

  it('skips services with no operations', () => {
    const services: Service[] = [{ name: 'Empty', operations: [] }];
    const files = generateResources(services, ctxWithResolved(services), new UnionRegistry());
    expect(files.find((f) => f.path.startsWith('src/resources/empty'))).toBeUndefined();
  });

  const svc = (name: string): Service => ({
    name,
    operations: [
      {
        name: `list${name}`,
        httpMethod: 'get',
        path: `/${name.toLowerCase()}`,
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  });

  it('scoped run: barrel omits a spec mount that is neither selected nor on disk (no orphan `pub mod`)', () => {
    const pipes = svc('Pipes');
    const agents = svc('Agents');
    // ctx resolves the FULL spec (both mounts), but the run's emit surface is
    // Pipes only — Agents is a spec service this SDK never generated (not
    // selected, not on disk), so the core does not include it in `services`.
    const scopedCtx: EmitterContext = { ...ctxWithResolved([pipes, agents]), scopedServices: new Set(['Pipes']) };
    const files = generateResources([pipes], scopedCtx, new UnionRegistry());
    const barrel = files.find((f) => f.path === 'src/resources/mod.rs');
    expect(barrel?.content).toContain('pub mod pipes;');
    // The orphan: pre-fix the barrel listed `pub mod agents;` while agents.rs was
    // never emitted → rust won't compile.
    expect(barrel?.content).not.toContain('pub mod agents;');
    expect(files.find((f) => f.path === 'src/resources/agents.rs')).toBeUndefined();
  });

  it('scoped run: barrel keeps an on-disk sibling (present, not selected) without re-emitting its file', () => {
    const pipes = svc('Pipes');
    const radar = svc('Radar');
    // Surface = selected ∪ already-on-disk = [Pipes, Radar]; scope = Pipes only.
    const scopedCtx: EmitterContext = { ...ctxWithResolved([pipes, radar]), scopedServices: new Set(['Pipes']) };
    const files = generateResources([pipes, radar], scopedCtx, new UnionRegistry());
    const barrel = files.find((f) => f.path === 'src/resources/mod.rs');
    expect(barrel?.content).toContain('pub mod pipes;');
    expect(barrel?.content).toContain('pub mod radar;'); // sibling stays referenced
    expect(files.find((f) => f.path === 'src/resources/pipes.rs')).toBeDefined();
    expect(files.find((f) => f.path === 'src/resources/radar.rs')).toBeUndefined(); // present, not selected → not re-emitted
  });

  it('emits a resource struct with async methods', () => {
    const services: Service[] = [
      {
        name: 'Organizations',
        operations: [
          {
            name: 'createOrganization',
            httpMethod: 'post',
            path: '/organizations',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'Organization' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const files = generateResources(services, ctxWithResolved(services), new UnionRegistry());
    const f = files.find((x) => x.path === 'src/resources/organizations.rs')!;
    expect(f.content).toContain("pub struct OrganizationsApi<'a> {");
    expect(f.content).toContain("pub(crate) client: &'a Client,");
    expect(f.content).toContain('pub async fn create_organization(');
    expect(f.content).toContain(' -> Result<Organization, Error>');
    expect(f.content).toContain('http::Method::POST');
  });

  it('treats request body as required by default and passes Some(&body)', () => {
    const services: Service[] = [
      {
        name: 'Issues',
        operations: [
          {
            name: 'createIssue',
            httpMethod: 'post',
            path: '/issues',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            requestBody: { kind: 'model', name: 'CreateIssueRequest' },
            response: { kind: 'model', name: 'Issue' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/issues.rs',
    )!;
    expect(f.content).toContain('pub struct CreateIssueParams {');
    expect(f.content).toContain('pub body: CreateIssueRequest,');
    expect(f.content).not.toContain('pub body: Option<CreateIssueRequest>');
    expect(f.content).toContain('Some(&params.body)');
    // Required body forbids the Default derive.
    expect(f.content).toContain('#[derive(Debug, Clone, Serialize)]');
  });

  it('treats nullable request body as optional and passes params.body.as_ref()', () => {
    const services: Service[] = [
      {
        name: 'Issues',
        operations: [
          {
            name: 'updateIssue',
            httpMethod: 'patch',
            path: '/issues/{id}',
            pathParams: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
            queryParams: [],
            headerParams: [],
            requestBody: {
              kind: 'nullable',
              inner: { kind: 'model', name: 'UpdateIssueRequest' },
            },
            response: { kind: 'model', name: 'Issue' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/issues.rs',
    )!;
    expect(f.content).toContain('pub body: Option<UpdateIssueRequest>,');
    expect(f.content).toContain('params.body.as_ref()');
    expect(f.content).toContain('#[derive(Debug, Clone, Default, Serialize)]');
  });

  it('renders multi-line operation descriptions as multi-line doc comments', () => {
    const services: Service[] = [
      {
        name: 'Users',
        operations: [
          {
            name: 'listUsers',
            description: 'List all users.\n\nSupports cursor pagination via `after`.',
            httpMethod: 'get',
            path: '/users',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'UsersList' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/users.rs',
    )!;
    expect(f.content).toContain('    /// List all users.');
    expect(f.content).toContain('    ///');
    expect(f.content).toContain('    /// Supports cursor pagination via `after`.');
  });

  it('reads inferFromClient body fields from the runtime client', () => {
    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          {
            name: 'authenticate',
            httpMethod: 'post',
            path: '/user_management/authenticate',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'AuthenticateResponse' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctxWithWrapper: EmitterContext = {
      ...baseCtx,
      resolvedOperations: baseCtx.resolvedOperations!.map((r) => ({
        ...r,
        wrappers: [
          {
            name: 'authenticate_with_code',
            targetVariant: 'AuthorizationCodeSessionAuthenticateRequest',
            defaults: { grant_type: 'authorization_code' },
            inferFromClient: ['client_id', 'client_secret'],
            exposedParams: ['code'],
            optionalParams: [],
            responseModelName: null,
          },
        ],
      })),
    };
    const f = generateResources(services, ctxWithWrapper, new UnionRegistry()).find(
      (x) => x.path === 'src/resources/user_management.rs',
    )!;
    // Inferred fields read from the runtime client and inserted only when
    // non-empty, so secretless clients (PKCE flows) omit them entirely.
    expect(f.content).toContain('let mut body = serde_json::json!({');
    expect(f.content).toContain('if !self.client.client_id().is_empty() {');
    expect(f.content).toContain('body["client_id"] = serde_json::Value::String(self.client.client_id().to_string());');
    // client_secret comes from the client's accessor: `None` omits the field,
    // and `?` returns its error before any request is made.
    expect(f.content).toContain(
      [
        '        let client_secret = self.client.client_secret("authenticate_with_code")?;',
        '        if let Some(client_secret) = client_secret {',
        '            body["client_secret"] = serde_json::Value::String(client_secret.to_string());',
        '        }',
      ].join('\n'),
    );
    expect(f.content.indexOf('self.client.client_secret(')).toBeLessThan(f.content.indexOf('.request_with_body_opts('));
    expect(f.content).not.toContain('self.client.api_key()');
    expect(f.content).not.toContain('"client_id": "",');
    expect(f.content).not.toContain('"client_secret": "",');
    // Defaults are still emitted as literal JSON values.
    expect(f.content).toContain('"grant_type": "authorization_code"');
  });

  it('resolves an inferred client_secret through the accessor in a URL builder', () => {
    const services: Service[] = [
      {
        name: 'SSO',
        operations: [
          {
            name: 'getAuthorizationUrl',
            httpMethod: 'get',
            path: '/sso/authorize',
            pathParams: [],
            queryParams: [{ name: 'redirect_uri', type: { kind: 'primitive', type: 'string' }, required: true }],
            headerParams: [],
            response: { kind: 'model', name: 'SsoAuthorizeUrlResponse' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      resolvedOperations: baseCtx.resolvedOperations!.map((r) => ({
        ...r,
        urlBuilder: true,
        inferFromClient: ['client_id', 'client_secret'],
      })),
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find((x) => x.path === 'src/resources/sso.rs')!;
    expect(f.content).toContain(
      [
        '        let client_secret = self.client.client_secret("get_authorization_url")?;',
        '        if let Some(client_secret) = client_secret {',
        '            overlay.insert("client_secret".to_string(), serde_json::Value::String(client_secret.to_string()));',
        '        }',
      ].join('\n'),
    );
    expect(f.content).not.toContain('self.client.api_key()');
  });

  it('throws on an unrecognized inferFromClient field instead of dropping it', () => {
    // With the `if !expr.is_empty()` guard, an unknown field falling back to an
    // empty literal would silently vanish from every request body (and emit
    // dead `if !"".is_empty()` Rust). Generation must fail loud instead so a
    // missing accessor is caught at build time, not shipped in a broken SDK.
    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          {
            name: 'authenticate',
            httpMethod: 'post',
            path: '/user_management/authenticate',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'AuthenticateResponse' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctxWithWrapper: EmitterContext = {
      ...baseCtx,
      resolvedOperations: baseCtx.resolvedOperations!.map((r) => ({
        ...r,
        wrappers: [
          {
            name: 'authenticate_with_code',
            targetVariant: 'AuthorizationCodeSessionAuthenticateRequest',
            defaults: { grant_type: 'authorization_code' },
            inferFromClient: ['client_id', 'tenant_id'],
            exposedParams: ['code'],
            optionalParams: [],
            responseModelName: null,
          },
        ],
      })),
    };
    expect(() => generateResources(services, ctxWithWrapper, new UnionRegistry())).toThrow(/tenant_id/);
  });

  it('renders spec-level parameter defaults as doc comments', () => {
    const services: Service[] = [
      {
        name: 'Events',
        operations: [
          {
            name: 'listEvents',
            httpMethod: 'get',
            path: '/events',
            pathParams: [],
            queryParams: [
              {
                name: 'limit',
                type: { kind: 'primitive', type: 'integer' },
                required: false,
                description: 'Upper limit.',
                default: 10,
              },
              {
                name: 'order',
                type: { kind: 'enum', name: 'PaginationOrder' },
                required: false,
                description: 'Order the results.',
                default: 'desc',
              },
              {
                name: 'enabled',
                type: { kind: 'primitive', type: 'boolean' },
                required: false,
                default: true,
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'EventsList' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/events.rs',
    )!;
    expect(f.content).toContain('    /// Upper limit.\n    ///\n    /// Defaults to `10`.');
    expect(f.content).toContain('    /// Order the results.\n    ///\n    /// Defaults to `desc`.');
    expect(f.content).toContain('    /// Defaults to `true`.');
  });

  it('interpolates path parameters via format!', () => {
    const services: Service[] = [
      {
        name: 'Users',
        operations: [
          {
            name: 'getUser',
            httpMethod: 'get',
            path: '/users/{id}',
            pathParams: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'User' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const files = generateResources(services, ctxWithResolved(services), new UnionRegistry());
    const f = files.find((x) => x.path === 'src/resources/users.rs')!;
    expect(f.content).toContain('let id = crate::client::path_segment(id);');
    expect(f.content).toContain('let path = format!("/users/{id}");');
    expect(f.content).toContain('pub async fn get_user(&self, id: &str');
  });

  it('imports Serialize only when the file renders a params struct', () => {
    const getOp = (name: string, path: string, pathParamNames: string[]): Operation => ({
      name,
      httpMethod: 'get',
      path,
      pathParams: pathParamNames.map((p) => ({
        name: p,
        type: { kind: 'primitive', type: 'string' },
        required: true,
      })),
      queryParams: [],
      headerParams: [],
      response: { kind: 'model', name: 'IssuerTrust' },
      errors: [],
      injectIdempotencyKey: false,
    });
    // Every operation takes path parameters alone, so no params struct is
    // rendered and nothing in the file names `Serialize`.
    const pathOnly: Service = {
      name: 'IssuerTrusts',
      operations: [
        getOp('listIssuerTrusts', '/organizations/{organization_id}/issuer_trusts', ['organization_id']),
        getOp('getIssuerTrust', '/organizations/{organization_id}/issuer_trusts/{id}', ['organization_id', 'id']),
      ],
    };
    // One query parameter is enough to bring the params struct, and with it
    // the derive, back.
    const withQuery: Service = {
      name: 'Widgets',
      operations: [
        {
          ...getOp('listWidgets', '/widgets', []),
          queryParams: [{ name: 'limit', required: false, type: { kind: 'primitive', type: 'integer' } }],
        },
      ],
    };
    const services = [pathOnly, withQuery];
    const files = generateResources(services, ctxWithResolved(services), new UnionRegistry());
    const bare = files.find((x) => x.path === 'src/resources/issuer_trusts.rs')!;
    const withParams = files.find((x) => x.path === 'src/resources/widgets.rs')!;

    expect(bare.content).toContain('pub async fn get_issuer_trust(');
    expect(bare.content).not.toContain('Params');
    expect(bare.content).not.toMatch(/\bSerialize\b/);

    expect(withParams.content).toContain('pub struct ListWidgetsParams {');
    expect(withParams.content).toContain('use serde::Serialize;\n');
    // The import stays in the header, ahead of the resource struct.
    expect(withParams.content.indexOf('use serde::Serialize;')).toBeLessThan(
      withParams.content.indexOf("pub struct WidgetsApi<'a> {"),
    );
  });

  it('emits a URL-builder method when resolved.urlBuilder is true', () => {
    const services: Service[] = [
      {
        name: 'SSO',
        operations: [
          {
            name: 'getAuthorizationUrl',
            httpMethod: 'get',
            path: '/sso/authorize',
            pathParams: [],
            queryParams: [
              {
                name: 'redirect_uri',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
              {
                name: 'screen_hint',
                type: { kind: 'enum', name: 'UserManagementAuthenticationScreenHint' },
                required: false,
                default: 'sign-in',
              },
              {
                name: 'state',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'SsoAuthorizeUrlResponse' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      resolvedOperations: baseCtx.resolvedOperations!.map((r) => ({
        ...r,
        urlBuilder: true,
      })),
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find((x) => x.path === 'src/resources/sso.rs')!;
    // URL builders are sync `pub fn`, return `Result<String, Error>`, and
    // never emit an `_with_options` variant or an HTTP issuer.
    expect(f.content).toContain('pub fn get_authorization_url(');
    expect(f.content).toContain('-> Result<String, Error>');
    expect(f.content).toContain('let qs = crate::query::encode_query');
    expect(f.content).toContain('pub screen_hint: Option<UserManagementAuthenticationScreenHint>,');
    expect(f.content).toContain('screen_hint: Default::default(),');
    expect(f.content).not.toContain('screen_hint: Some(UserManagementAuthenticationScreenHint::SignIn)');
    expect(f.content).not.toContain('get_authorization_url_with_options');
    expect(f.content).not.toContain('request_with_query_opts');
  });

  it('emits a bearer-override token parameter when op.security has a non-bearer scheme', () => {
    const services: Service[] = [
      {
        name: 'SSO',
        operations: [
          {
            name: 'getProfile',
            httpMethod: 'get',
            path: '/sso/profile',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'Profile' },
            errors: [],
            injectIdempotencyKey: false,
            // One alternative set, as @workos/oagen 0.31 shapes it; the cast lets the
            // fixture compile on 0.30's flat list too, which the emitter also reads.
            security: [[{ schemeName: 'access_token', scopes: [] }]] as unknown as Operation['security'],
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/sso.rs',
    )!;
    // The method takes `access_token: impl Into<String>` and overrides the
    // Authorization header in-place via a merged RequestOptions clone.
    expect(f.content).toContain('access_token: impl Into<String>');
    expect(f.content).toContain('let access_token: String = access_token.into();');
    expect(f.content).toContain('http::header::AUTHORIZATION');
  });

  it('emits a parameter-group enum and a single flattened field on the params struct', () => {
    const services: Service[] = [
      {
        name: 'Authorization',
        operations: [
          {
            name: 'check',
            httpMethod: 'post',
            path: '/authorization/check',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            requestBody: { kind: 'model', name: 'CheckAuthorization' },
            response: { kind: 'model', name: 'AuthorizationCheck' },
            errors: [],
            injectIdempotencyKey: false,
            parameterGroups: [
              {
                name: 'resource_target',
                optional: false,
                variants: [
                  {
                    name: 'by_id',
                    parameters: [
                      {
                        name: 'resource_id',
                        type: { kind: 'primitive', type: 'string' },
                        required: false,
                      },
                    ],
                  },
                  {
                    name: 'by_external_id',
                    parameters: [
                      {
                        name: 'resource_external_id',
                        type: { kind: 'primitive', type: 'string' },
                        required: false,
                      },
                      {
                        name: 'resource_type_slug',
                        type: { kind: 'primitive', type: 'string' },
                        required: false,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: {
        ...baseCtx.spec,
        models: [
          {
            name: 'CheckAuthorization',
            fields: [
              {
                name: 'permission_slug',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
              {
                name: 'resource_id',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'resource_external_id',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'resource_type_slug',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
          },
        ],
      },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find(
      (x) => x.path === 'src/resources/authorization.rs',
    )!;
    // Enum is generated with untagged variants whose fields flatten cleanly.
    expect(f.content).toContain('pub enum ResourceTarget {');
    expect(f.content).toContain('#[serde(untagged)]');
    expect(f.content).toContain('ById {');
    expect(f.content).toContain('resource_id: String,');
    expect(f.content).toContain('ByExternalId {');
    // The synthetic body keeps non-grouped fields flat and folds the enum
    // in via `serde(flatten)`.
    expect(f.content).toContain('pub struct CheckParamsBody {');
    expect(f.content).toContain('pub permission_slug: String,');
    expect(f.content).toContain('#[serde(flatten)]\n    pub resource_target: ResourceTarget,');
    // The params struct's `body` field points at the synthetic type, not the
    // original model.
    expect(f.content).toContain('pub body: CheckParamsBody,');
  });

  it('types variant members listed in optionalParameters as Option, trailing the required members, and skips them when None', () => {
    const services: Service[] = [
      {
        name: 'UserManagement',
        operations: [
          {
            name: 'createUser',
            httpMethod: 'post',
            path: '/user_management/users',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            requestBody: { kind: 'model', name: 'CreateUserRequest' },
            response: { kind: 'model', name: 'User' },
            errors: [],
            injectIdempotencyKey: false,
            parameterGroups: [
              {
                name: 'password',
                optional: true,
                variants: [
                  {
                    name: 'plaintext',
                    parameters: [
                      {
                        name: 'password',
                        type: { kind: 'primitive', type: 'string' },
                        required: false,
                      },
                    ],
                  },
                  {
                    name: 'hashed',
                    parameters: [
                      // The optional member is listed first on purpose: the
                      // emitter must reorder it after the required members so
                      // the variant's field order matches the other emitters'.
                      {
                        name: 'password_salt_position',
                        type: { kind: 'enum', name: 'CreateUserPasswordSaltPosition' },
                        required: false,
                      },
                      {
                        name: 'password_hash',
                        type: { kind: 'primitive', type: 'string' },
                        required: false,
                      },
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
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctxWithModels: EmitterContext = {
      ...baseCtx,
      spec: {
        ...baseCtx.spec,
        models: [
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
        ],
        enums: [
          { name: 'CreateUserPasswordHashType', values: [{ name: 'BCRYPT', value: 'bcrypt' }] },
          { name: 'CreateUserPasswordSaltPosition', values: [{ name: 'PREFIX', value: 'prefix' }] },
        ],
      },
    };
    const f = generateResources(services, ctxWithModels, new UnionRegistry()).find(
      (x) => x.path === 'src/resources/user_management.rs',
    )!;
    // Required members keep their bare types and stay first; the optional one
    // trails them as an `Option` that serde omits when unset — the same
    // treatment optional flat fields get on the synthetic body struct.
    expect(f.content).toContain(
      [
        '    Hashed {',
        '        password_hash: String,',
        '        password_hash_type: CreateUserPasswordHashType,',
        '        #[serde(skip_serializing_if = "Option::is_none")]',
        '        password_salt_position: Option<CreateUserPasswordSaltPosition>,',
        '    },',
      ].join('\n'),
    );
    // A variant with no `optionalParameters` is untouched: bare type, no skip.
    expect(f.content).toContain(['    Plaintext {', '        password: String,', '    },'].join('\n'));
  });

  it('drives auto-paging from op.pagination and uses the IR cursor param name', () => {
    const services: Service[] = [
      {
        name: 'Widgets',
        operations: [
          {
            name: 'listWidgets',
            httpMethod: 'get',
            path: '/widgets',
            pathParams: [],
            queryParams: [
              {
                name: 'before',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'after',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'limit',
                type: { kind: 'primitive', type: 'integer' },
                required: false,
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'WidgetList' },
            errors: [],
            injectIdempotencyKey: false,
            pagination: {
              strategy: 'cursor',
              param: 'before',
              itemType: { kind: 'model', name: 'WidgetList' },
            },
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: {
        ...baseCtx.spec,
        models: [
          {
            name: 'WidgetList',
            fields: [
              {
                name: 'data',
                type: {
                  kind: 'array',
                  items: { kind: 'model', name: 'Widget' },
                },
                required: true,
              },
              {
                name: 'list_metadata',
                type: { kind: 'model', name: 'WidgetListListMetadata' },
                required: true,
              },
            ],
          },
          {
            name: 'WidgetListListMetadata',
            fields: [
              {
                name: 'before',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'after',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
          },
          { name: 'Widget', fields: [] },
        ],
      },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find((x) => x.path === 'src/resources/widgets.rs')!;
    // The IR's cursor param wins over the old hardcoded `after` — both the
    // params side and the list-metadata side reference `before`.
    expect(f.content).toContain('list_widgets_auto_paging');
    expect(f.content).toContain('params.before = after;');
    expect(f.content).toContain('page.list_metadata.before');
  });

  it('drops the caller-supplied before cursor once auto-paging advances on after', () => {
    const services: Service[] = [
      {
        name: 'Widgets',
        operations: [
          {
            name: 'listWidgets',
            httpMethod: 'get',
            path: '/widgets',
            pathParams: [],
            queryParams: [
              {
                name: 'before',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'after',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'limit',
                type: { kind: 'primitive', type: 'integer' },
                required: false,
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'WidgetList' },
            errors: [],
            injectIdempotencyKey: false,
            pagination: {
              strategy: 'cursor',
              param: 'after',
              itemType: { kind: 'model', name: 'WidgetList' },
            },
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: {
        ...baseCtx.spec,
        models: [
          {
            name: 'WidgetList',
            fields: [
              {
                name: 'data',
                type: {
                  kind: 'array',
                  items: { kind: 'model', name: 'Widget' },
                },
                required: true,
              },
              {
                name: 'list_metadata',
                type: { kind: 'model', name: 'WidgetListListMetadata' },
                required: true,
              },
            ],
          },
          {
            name: 'WidgetListListMetadata',
            fields: [
              {
                name: 'before',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
              {
                name: 'after',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
          },
          { name: 'Widget', fields: [] },
        ],
      },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find((x) => x.path === 'src/resources/widgets.rs')!;
    // `before` only applies to the first page (`after` is None there); a
    // follow-up page that replays it next to the new `after` cursor asks the
    // API for a conflicting window.
    expect(f.content).toContain(
      '            if after.is_some() {\n                params.before = None;\n                params.after = after;\n            }',
    );
    // The first call gets `None`. An assignment outside the guard would erase
    // the `after` that the caller set, and the stream would start at the top.
    expect(f.content).not.toContain('\n            params.after = after;');
    // No cursor field is deprecated, so the method needs no lint attribute.
    expect(f.content).not.toContain('#[allow(deprecated)]\n    pub fn list_widgets_auto_paging(');
  });

  it('allows the assignment to a deprecated cursor field in a method that is not deprecated', () => {
    // `renderParamsStruct` marks the field `#[deprecated]`. rustc lints the
    // `params.<field> = …` assignment in the closure, and the SDK's
    // `cargo clippy -D warnings` fails the build on it.
    const listWidgets = (deprecatedParam: 'before' | 'after'): Service[] => [
      {
        name: 'Widgets',
        operations: [
          {
            name: 'listWidgets',
            httpMethod: 'get',
            path: '/widgets',
            pathParams: [],
            queryParams: (['before', 'after'] as const).map((name) => ({
              name,
              type: { kind: 'primitive', type: 'string' },
              required: false,
              ...(name === deprecatedParam ? { deprecated: true } : {}),
            })),
            headerParams: [],
            response: { kind: 'model', name: 'WidgetList' },
            errors: [],
            injectIdempotencyKey: false,
            pagination: { strategy: 'cursor', param: 'after', itemType: { kind: 'model', name: 'WidgetList' } },
          },
        ],
      },
    ];
    for (const deprecatedParam of ['before', 'after'] as const) {
      const services = listWidgets(deprecatedParam);
      const baseCtx = ctxWithResolved(services);
      const ctx: EmitterContext = {
        ...baseCtx,
        spec: {
          ...baseCtx.spec,
          models: [
            {
              name: 'WidgetList',
              fields: [
                { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'Widget' } }, required: true },
                { name: 'list_metadata', type: { kind: 'model', name: 'WidgetListListMetadata' }, required: true },
              ],
            },
            {
              name: 'WidgetListListMetadata',
              fields: [{ name: 'after', type: { kind: 'primitive', type: 'string' }, required: false }],
            },
            { name: 'Widget', fields: [] },
          ],
        },
      };
      const f = generateResources(services, ctx, new UnionRegistry()).find(
        (x) => x.path === 'src/resources/widgets.rs',
      )!;
      expect(f.content).toMatch(
        new RegExp(`    #\\[deprecated\\(note = "[^"\\n]*"\\)\\]\\n    pub ${deprecatedParam}: Option<String>,`),
      );
      // The method itself is not deprecated: it gets the lint attribute alone.
      expect(f.content).toContain('    /// ```\n    #[allow(deprecated)]\n    pub fn list_widgets_auto_paging(');
      expect(f.content).not.toMatch(/#\[deprecated[^\n]*\n(\s*#\[allow\(deprecated\)\]\n)?\s*pub (async )?fn /);
    }
  });

  it('allows the deprecated sibling call inside deprecated delegating methods', () => {
    // `list_widgets` calls `list_widgets_with_options` and `list_widgets_auto_paging`
    // calls `list_widgets`. rustc lints those calls even inside a `#[deprecated]`
    // fn, and the SDK's `cargo clippy -D warnings` fails the build on them.
    const services: Service[] = [
      {
        name: 'Widgets',
        operations: [
          {
            name: 'listWidgets',
            deprecated: true,
            description: 'List widgets. Deprecated: use `GET /v2/widgets` instead.',
            httpMethod: 'get',
            path: '/widgets',
            pathParams: [],
            queryParams: [
              { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
              {
                name: 'before',
                type: { kind: 'primitive', type: 'string' },
                required: false,
                deprecated: true,
                description: 'Deprecated. Use `after` instead.',
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'WidgetList' },
            errors: [],
            injectIdempotencyKey: false,
            pagination: { strategy: 'cursor', param: 'after', itemType: { kind: 'model', name: 'WidgetList' } },
          },
          {
            name: 'createWidget',
            deprecated: true,
            httpMethod: 'post',
            path: '/widgets',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'Widget' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: {
        ...baseCtx.spec,
        models: [
          {
            name: 'WidgetList',
            fields: [
              { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'Widget' } }, required: true },
              { name: 'list_metadata', type: { kind: 'model', name: 'WidgetListListMetadata' }, required: true },
            ],
          },
          {
            name: 'WidgetListListMetadata',
            fields: [{ name: 'after', type: { kind: 'primitive', type: 'string' }, required: false }],
          },
          { name: 'Widget', fields: [] },
        ],
      },
      resolvedOperations: baseCtx.resolvedOperations!.map((r) =>
        r.operation.name === 'createWidget'
          ? {
              ...r,
              wrappers: [
                {
                  name: 'create_named_widget',
                  targetVariant: 'NamedWidgetRequest',
                  defaults: {},
                  inferFromClient: [],
                  exposedParams: ['name'],
                  optionalParams: [],
                  responseModelName: null,
                },
              ],
            }
          : r,
      ),
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find((x) => x.path === 'src/resources/widgets.rs')!;
    // The note is distilled from the description the same way dotnet fills `[System.Obsolete]`.
    const marker = '    #[deprecated(note = "Deprecated. use `GET /v2/widgets` instead.")]\n';
    const delegator = `${marker}    #[allow(deprecated)]\n`;
    expect(f.content).toContain(`${delegator}    pub async fn list_widgets(`);
    expect(f.content).toContain(`${delegator}    pub fn list_widgets_auto_paging(`);
    // The `_with_options` issuer makes no deprecated call, so it only carries the marker.
    expect(f.content).toContain(`${marker}    pub async fn list_widgets_with_options(`);
    // No description falls back to the generic note.
    expect(f.content).toContain(
      '    #[deprecated(note = "This operation is deprecated.")]\n    #[allow(deprecated)]\n    pub async fn create_named_widget(',
    );
    // Deprecated query params get a note too.
    expect(f.content).toContain(
      '    #[deprecated(note = "Deprecated. Use `after` instead.")]\n    pub before: Option<String>,',
    );
  });

  it('skips auto-paging when the IR cursor field is missing from the response metadata', () => {
    // If the spec/IR is internally inconsistent (request says cursor is
    // `weird_cursor` but the list-metadata model has no such field) we'd emit
    // code that references a nonexistent field. Bail out instead — callers
    // can paginate manually.
    const services: Service[] = [
      {
        name: 'Events',
        operations: [
          {
            name: 'listEvents',
            httpMethod: 'get',
            path: '/events',
            pathParams: [],
            queryParams: [
              {
                name: 'weird_cursor',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'EventList' },
            errors: [],
            injectIdempotencyKey: false,
            pagination: {
              strategy: 'cursor',
              param: 'weird_cursor',
              itemType: { kind: 'model', name: 'EventList' },
            },
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: {
        ...baseCtx.spec,
        models: [
          {
            name: 'EventList',
            fields: [
              {
                name: 'data',
                type: {
                  kind: 'array',
                  items: { kind: 'model', name: 'Event' },
                },
                required: true,
              },
              {
                name: 'list_metadata',
                type: { kind: 'model', name: 'EventListListMetadata' },
                required: true,
              },
            ],
          },
          {
            name: 'EventListListMetadata',
            fields: [
              {
                name: 'after',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
          },
          { name: 'Event', fields: [] },
        ],
      },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find((x) => x.path === 'src/resources/events.rs')!;
    expect(f.content).not.toContain('list_events_auto_paging');
  });

  it('decodes inline-envelope list responses into Page<T> instead of Vec<T>', () => {
    // Spec responses shaped `{ object, data: [...], list_metadata }` without a
    // named component reach the IR as a bare array plus `pagination.dataPath`.
    // The wire format is still the envelope, so the method must decode
    // `crate::pagination::Page<T>` — `Vec<T>` fails with a serde type error.
    const services: Service[] = [
      {
        name: 'Memberships',
        operations: [
          {
            name: 'listMemberships',
            httpMethod: 'get',
            path: '/memberships',
            pathParams: [],
            queryParams: [
              {
                name: 'after',
                type: { kind: 'primitive', type: 'string' },
                required: false,
              },
            ],
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'Membership' } },
            errors: [],
            injectIdempotencyKey: false,
            pagination: {
              strategy: 'cursor',
              param: 'after',
              dataPath: 'data',
              itemType: { kind: 'model', name: 'Membership' },
            },
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: { ...baseCtx.spec, models: [{ name: 'Membership', fields: [] }] },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find(
      (x) => x.path === 'src/resources/memberships.rs',
    )!;
    expect(f.content).toContain('Result<crate::pagination::Page<Membership>, Error>');
    expect(f.content).not.toContain('Result<Vec<Membership>, Error>');
    // Page<T> carries `data` + `list_metadata.after`, so auto-paging works too.
    expect(f.content).toContain('list_memberships_auto_paging');
    expect(f.content).toContain('Ok((page.data, page.list_metadata.after))');
  });

  it('keeps the caller-supplied cursor on the first auto-paging request', () => {
    // The runtime calls the closure with `None` first. An unconditional
    // `params.after = after` erased the `after` that the caller set, so the
    // stream started at the top of the list.
    const services: Service[] = [
      {
        name: 'Memberships',
        operations: [
          {
            name: 'listMemberships',
            httpMethod: 'get',
            path: '/memberships',
            pathParams: [],
            queryParams: [{ name: 'after', type: { kind: 'primitive', type: 'string' }, required: false }],
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'Membership' } },
            errors: [],
            injectIdempotencyKey: false,
            pagination: {
              strategy: 'cursor',
              param: 'after',
              dataPath: 'data',
              itemType: { kind: 'model', name: 'Membership' },
            },
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: { ...baseCtx.spec, models: [{ name: 'Membership', fields: [] }] },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find(
      (x) => x.path === 'src/resources/memberships.rs',
    )!;
    // The operation has no `before`, so the guard holds the cursor alone.
    expect(f.content).toContain(
      '            let mut params = params.clone();\n            if after.is_some() {\n                params.after = after;\n            }\n            async move {',
    );
  });

  it('keeps Vec<T> for true bare-array responses without an envelope', () => {
    // A response that really is a JSON array (e.g. /users/{id}/identities)
    // has no pagination dataPath — it must keep decoding into Vec<T>.
    const services: Service[] = [
      {
        name: 'Identities',
        operations: [
          {
            name: 'getUserIdentities',
            httpMethod: 'get',
            path: '/users/{id}/identities',
            pathParams: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
            queryParams: [],
            headerParams: [],
            response: { kind: 'array', items: { kind: 'model', name: 'Identity' } },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const baseCtx = ctxWithResolved(services);
    const ctx: EmitterContext = {
      ...baseCtx,
      spec: { ...baseCtx.spec, models: [{ name: 'Identity', fields: [] }] },
    };
    const f = generateResources(services, ctx, new UnionRegistry()).find(
      (x) => x.path === 'src/resources/identities.rs',
    )!;
    expect(f.content).toContain('Result<Vec<Identity>, Error>');
    expect(f.content).not.toContain('crate::pagination::Page');
  });

  it('adds serialize_with attribute on Vec query params with explode=false', () => {
    const services: Service[] = [
      {
        name: 'Events',
        operations: [
          {
            name: 'listEvents',
            httpMethod: 'get',
            path: '/events',
            pathParams: [],
            queryParams: [
              {
                name: 'events',
                type: {
                  kind: 'array',
                  items: { kind: 'primitive', type: 'string' },
                },
                required: false,
                style: 'form',
                explode: false,
              },
              {
                name: 'tags',
                type: {
                  kind: 'array',
                  items: { kind: 'primitive', type: 'string' },
                },
                required: false,
                style: 'form',
                explode: true,
              },
            ],
            headerParams: [],
            response: { kind: 'model', name: 'EventList' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/events.rs',
    )!;
    // explode=false → comma-joined serializer; explode=true (default) leaves
    // the field alone so the runtime query encoder unrolls it to repeated keys.
    expect(f.content).toContain(
      '#[serde(serialize_with = "crate::query::serialize_comma_separated_opt")]\n    pub events:',
    );
    expect(f.content).not.toContain('"crate::query::serialize_comma_separated_opt")]\n    pub tags:');
  });

  it('iterates cookieParams alongside path/query/header params', () => {
    // Forward-compatibility: ensure the iteration site picks up cookie
    // params so a future spec doesn't silently drop them.
    const services: Service[] = [
      {
        name: 'Widgets',
        operations: [
          {
            name: 'getWidget',
            httpMethod: 'get',
            path: '/widgets/{id}',
            pathParams: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
            queryParams: [],
            headerParams: [],
            cookieParams: [
              {
                name: 'session_id',
                type: { kind: 'primitive', type: 'string' },
                required: false,
                description: 'Tracking cookie.',
              },
            ],
            response: { kind: 'model', name: 'Widget' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const f = generateResources(services, ctxWithResolved(services), new UnionRegistry()).find(
      (x) => x.path === 'src/resources/widgets.rs',
    )!;
    expect(f.content).toContain('pub session_id: Option<String>,');
  });
});

// ---------------------------------------------------------------------------
// Constructor stability across requiredness changes (issue #239)
// ---------------------------------------------------------------------------

/**
 * `SSO.get_profile_and_token` with `code` required, then optional. Taking only
 * the currently-required fields dropped `code` from `new()` on the flip, so
 * `GetProfileAndTokenParams::new(code)` stopped compiling and the surviving
 * arguments renumbered.
 */
function ssoService(codeRequired: boolean): Service {
  return {
    name: 'SSO',
    operations: [
      {
        name: 'get_profile_and_token',
        httpMethod: 'get',
        path: '/sso/token',
        pathParams: [],
        queryParams: [
          { name: 'code', type: { kind: 'primitive', type: 'string' }, required: codeRequired },
          { name: 'client_id', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
        headerParams: [],
        response: { kind: 'array', items: { kind: 'primitive', type: 'string' } },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  };
}

/** An extracted baseline in which `new` took `code` then `client_id`. */
const baselineSurface = {
  language: 'rust',
  extractedFrom: '',
  extractedAt: '',
  classes: {
    GetProfileAndTokenParams: {
      name: 'GetProfileAndTokenParams',
      methods: {
        new: [
          {
            name: 'new',
            params: [
              { name: 'code', type: 'impl Into<String>', optional: false },
              { name: 'client_id', type: 'impl Into<String>', optional: false },
            ],
            returnType: 'Self',
            async: false,
          },
        ],
      },
      properties: {},
      constructorParams: [],
    },
  },
  interfaces: {},
  typeAliases: {},
  enums: {},
  exports: {},
};

/** The generated `pub fn new(...)` signature line. */
function ctorSignature(service: Service, apiSurface?: unknown): string {
  const base = ctxWithResolved([service]);
  const withSurface = { ...base, apiSurface: apiSurface as EmitterContext['apiSurface'] };
  const content = generateResources([service], withSurface, new UnionRegistry()).find((f) =>
    f.path.endsWith('sso.rs'),
  )!.content;
  return content
    .split('\n')
    .find((l) => l.includes('pub fn new('))!
    .trim();
}

describe('rust constructor stability', () => {
  it('takes only required fields when no baseline surface is available', () => {
    expect(ctorSignature(ssoService(true))).toBe(
      'pub fn new(code: impl Into<String>, client_id: impl Into<String>) -> Self {',
    );
    // Without a baseline this is the pre-existing (breaking) behaviour: the
    // flip silently drops `code`. Documented so the baseline case below is
    // clearly the thing that fixes it.
    expect(ctorSignature(ssoService(false))).toBe('pub fn new(client_id: impl Into<String>) -> Self {');
  });

  it('keeps a now-optional field in new() with its baseline type', () => {
    // Byte-identical to the required-field signature. A retained parameter must
    // keep `impl Into<String>` rather than widening to `impl Into<Option<String>>`:
    // std has no `From<&str> for Option<String>`, so widening would reject the
    // `new("code", "client_id")` that compiled against the baseline.
    expect(ctorSignature(ssoService(false), baselineSurface)).toBe(
      'pub fn new(code: impl Into<String>, client_id: impl Into<String>) -> Self {',
    );
    expect(ctorSignature(ssoService(false), baselineSurface)).toBe(ctorSignature(ssoService(true), baselineSurface));
  });

  it('wraps a retained field in Some(), since the struct field is now Option<T>', () => {
    const base = ctxWithResolved([ssoService(false)]);
    const content = generateResources(
      [ssoService(false)],
      { ...base, apiSurface: baselineSurface as EmitterContext['apiSurface'] },
      new UnionRegistry(),
    ).find((f) => f.path.endsWith('sso.rs'))!.content;
    expect(content).toContain('code: Some(code.into()),');
  });

  it('leaves a still-required field exactly as before', () => {
    expect(ctorSignature(ssoService(true), baselineSurface)).toBe(
      'pub fn new(code: impl Into<String>, client_id: impl Into<String>) -> Self {',
    );
  });

  it('appends a newly-required field after the baseline ones rather than interleaving', () => {
    const withExtra = ssoService(true);
    withExtra.operations[0].queryParams!.unshift({
      name: 'audience',
      type: { kind: 'primitive', type: 'string' },
      required: true,
    });
    // `audience` sorts first in the struct but must come last in `new()`:
    // inserting it at position 0 would renumber every baseline call site.
    expect(ctorSignature(withExtra, baselineSurface)).toBe(
      'pub fn new(code: impl Into<String>, client_id: impl Into<String>, audience: impl Into<String>) -> Self {',
    );
  });
});
