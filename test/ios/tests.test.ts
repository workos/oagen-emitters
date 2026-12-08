import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateTests } from '../../src/ios/tests.js';
import { constructorSurface, stringModel } from '../shared/constructor-baseline-fixture.js';

const spec: ApiSpec = {
  name: 'WorkOS',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services: [
    {
      name: 'Organizations',
      operations: [
        {
          name: 'list_organizations',
          httpMethod: 'get',
          path: '/organizations',
          pathParams: [],
          queryParams: [],
          headerParams: [],
          response: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
          errors: [],
          injectIdempotencyKey: false,
        },
      ],
    },
  ],
  models: [
    { name: 'Organization', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
  ],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const ctx: EmitterContext = {
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec,
};

function fileByPath(files: { path: string; content: string }[], path: string): string {
  const f = files.find((f) => f.path === path);
  if (!f) throw new Error(`missing generated file: ${path}`);
  return f.content;
}

describe('ios/tests', () => {
  it('does not emit the hand-maintained test support or transport suite', () => {
    const paths = generateTests(spec, ctx).map((f) => f.path);
    expect(paths).not.toContain('Tests/WorkOSTests/Support/MockURLProtocol.swift');
    expect(paths).not.toContain('Tests/WorkOSTests/Support/TestClient.swift');
    expect(paths).not.toContain('Tests/WorkOSTests/TransportBehaviorTests.swift');
  });

  it('emits no existence-only reachability test and asserts no API key', () => {
    // The runtime contract forbids a test that only asserts a symbol exists, and
    // a public client holds no API key, so no suite may assert one in either mode.
    for (const mode of [ctx, { ...ctx, publicClient: true }]) {
      const suite = fileByPath(generateTests(spec, mode), 'Tests/WorkOSTests/OrganizationsTests.swift');
      expect(suite).not.toContain('resourceIsReachable');
      expect(suite).not.toContain('configuration.apiKey');
    }
  });

  it('emits no file for a mount group whose every operation is unsampleable', () => {
    const weird: ApiSpec = {
      ...spec,
      services: [
        {
          name: 'Weird',
          operations: [
            {
              name: 'do_thing',
              httpMethod: 'post',
              path: '/weird',
              pathParams: [],
              queryParams: [],
              headerParams: [],
              requestBody: { kind: 'model', name: 'UnionBody' },
              response: { kind: 'model', name: 'Organization' },
              errors: [],
              injectIdempotencyKey: false,
            },
          ],
        },
      ],
      models: [
        ...spec.models,
        {
          name: 'UnionBody',
          fields: [
            {
              name: 'payload',
              type: {
                kind: 'union',
                variants: [
                  { kind: 'model', name: 'A' },
                  { kind: 'model', name: 'B' },
                ],
              },
              required: true,
            },
          ],
        },
      ],
    };
    const paths = generateTests(weird, { ...ctx, spec: weird }).map((f) => f.path);
    // No sampleable operation means no tests: emit no file rather than an empty
    // suite, which would read as coverage while asserting nothing.
    expect(paths).not.toContain('Tests/WorkOSTests/WeirdTests.swift');
  });

  it('emits a wire-level test per operation in each mount-group suite', () => {
    const files = generateTests(spec, ctx);
    const suite = fileByPath(files, 'Tests/WorkOSTests/OrganizationsTests.swift');
    expect(suite).toContain('import Testing');
    expect(suite).toContain('@Suite struct OrganizationsTests {');
    // Behavioral test: performs the call and asserts the outgoing request
    // and the decoded response, not just type existence.
    expect(suite).toContain('SendsExpectedRequest() async throws {');
    expect(suite).toContain('#expect(request.httpMethod == "GET")');
    expect(suite).toContain('#expect(request.url?.path == "/organizations")');
    expect(suite).toContain('#expect(result.count == 1)');
  });

  it('emits a multi-page auto-pagination test for a paginated operation', () => {
    const paginatedSpec: ApiSpec = {
      ...spec,
      services: [
        {
          name: 'Organizations',
          operations: [
            {
              name: 'list_organizations',
              httpMethod: 'get',
              path: '/organizations',
              pathParams: [],
              queryParams: [
                { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
                { name: 'limit', type: { kind: 'primitive', type: 'integer' }, required: false },
              ],
              headerParams: [],
              response: { kind: 'model', name: 'OrganizationList' },
              pagination: {
                strategy: 'cursor',
                param: 'after',
                limitParam: 'limit',
                itemType: { kind: 'model', name: 'Organization' },
              },
              errors: [],
              injectIdempotencyKey: false,
            },
          ],
        },
      ],
    };
    const files = generateTests(paginatedSpec, { ...ctx, spec: paginatedSpec });
    const suite = fileByPath(files, 'Tests/WorkOSTests/OrganizationsTests.swift');
    expect(suite).toContain('AutoPagingFetchesAllPages() async throws {');
    expect(suite).toContain('"list_metadata":{"before":null,"after":"cursor_2"}');
    expect(suite).toContain('#expect(items.count == 2)');
    expect(suite).toContain('#expect(recorder.allRequests.count == 2)');
    expect(suite).toContain('#expect(query.contains(URLQueryItem(name: "after", value: "cursor_2")))');
  });
});

describe('ios/tests date-time query assertions', () => {
  // oagen-emitters#293: the generated Swift test pins the exact wire value the
  // resource renders for a `Date` (UTC ISO 8601 with a `Z` suffix), so a
  // regression to `"\(date)"` interpolation fails the SDK's own suite.
  it('asserts the ISO 8601 UTC value of a required date-time query param', () => {
    const dateSpec: ApiSpec = {
      ...spec,
      services: [
        {
          name: 'Events',
          operations: [
            {
              name: 'list_events',
              httpMethod: 'get',
              path: '/events',
              pathParams: [],
              queryParams: [
                { name: 'range_end', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
              ],
              headerParams: [],
              response: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
              errors: [],
              injectIdempotencyKey: false,
            },
          ],
        },
      ],
    };
    const files = generateTests(dateSpec, { ...ctx, spec: dateSpec });
    const suite = fileByPath(files, 'Tests/WorkOSTests/EventsTests.swift');
    expect(suite).toContain('rangeEnd: Date(timeIntervalSince1970: 1_672_531_200)');
    expect(suite).toContain(
      '#expect(query.contains(URLQueryItem(name: "range_end", value: "2023-01-01T00:00:00.000Z")))',
    );
  });
});

describe('ios/tests model arguments', () => {
  // Swift takes the labels of a call in declaration order, so the sample of a
  // model argument must follow the `public init` that the model emitter writes.
  const bodySpec: ApiSpec = {
    ...spec,
    services: [
      {
        name: 'Organizations',
        operations: [
          {
            name: 'create_organization',
            httpMethod: 'post',
            path: '/organizations',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            requestBody: { kind: 'model', name: 'CreateOrganization' },
            response: { kind: 'model', name: 'Organization' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ],
    models: [
      ...spec.models,
      {
        name: 'CreateOrganization',
        fields: [{ name: 'settings', type: { kind: 'model', name: 'Settings' }, required: true }],
      },
      stringModel('Settings', ['region', 'plan']),
    ],
  };
  const suiteFor = (baseline?: EmitterContext['apiSurface']): string =>
    fileByPath(
      generateTests(bodySpec, { ...ctx, spec: bodySpec, apiSurface: baseline }),
      'Tests/WorkOSTests/OrganizationsTests.swift',
    );

  it('passes the labels in schema order without a baseline', () => {
    expect(suiteFor()).toContain('Settings(region: "test_region", plan: "test_plan")');
  });

  it('passes the labels in the order of the initializer that the baseline states', () => {
    expect(suiteFor(constructorSurface('ios', 'Settings', ['plan', 'region']))).toContain(
      'Settings(plan: "test_plan", region: "test_region")',
    );
  });
});
