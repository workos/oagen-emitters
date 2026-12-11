import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Service, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateTests } from '../../src/android/tests.js';

const organizationModel: Model = {
  name: 'Organization',
  fields: [
    { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
    { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
  ],
};

const createBody: Model = {
  name: 'CreateOrganizationOptions',
  fields: [{ name: 'name', type: { kind: 'primitive', type: 'string' }, required: true }],
};

const service: Service = {
  name: 'Organizations',
  operations: [
    {
      name: 'create_organization',
      httpMethod: 'post',
      path: '/organizations',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      requestBody: { kind: 'model', name: 'CreateOrganizationOptions' },
      response: { kind: 'model', name: 'Organization' },
      errors: [],
      injectIdempotencyKey: false,
    },
    {
      name: 'get_organization',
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
};

function makeCtx(services: Service[], models: Model[]): EmitterContext {
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec };
}

describe('android/tests', () => {
  it('generates one JUnit suite per mount group plus the round-trip suite', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const files = generateTests(ctx.spec, ctx);
    const paths = files.map((f) => f.path);
    expect(paths).toContain('src/test/kotlin/com/workos/android/OrganizationsTest.kt');
    expect(paths).toContain('src/test/kotlin/com/workos/android/ModelRoundTripTest.kt');
    const content = files[0].content;
    expect(content).toContain('package com.workos.android');
    expect(content).toContain('class OrganizationsTest {');
    expect(content).toContain('import org.junit.jupiter.api.Test');
    expect(content).toContain('import kotlinx.coroutines.test.runTest');
    expect(content).toContain('import com.workos.android.support.testClient');
  });

  it('emits no existence-only test (runtime contract §6 anti-pattern)', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';
    // Reachability is proven by the per-operation calls, not by asserting a symbol exists.
    expect(content).not.toContain('resource is reachable');
    expect(content).not.toMatch(/assertNotNull\(client\.\w+\)/);
  });

  it('asserts a real field value on responses with no string id (§6)', () => {
    // Every response shape that used to degrade to `assertNotNull(result)`, which §6
    // lists as an anti-pattern: the scalar must be found wherever it actually lives.
    const models: Model[] = [
      // no `id`, but a required string
      {
        name: 'TokenResponse',
        fields: [{ name: 'access_token', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      // no scalar at all — the value is one level down, behind a required model
      {
        name: 'UserEnvelope',
        fields: [{ name: 'user', type: { kind: 'model', name: 'Organization' }, required: true }],
      },
      // a non-paginated list envelope
      {
        name: 'RoleList',
        fields: [
          { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'Organization' } }, required: true },
        ],
      },
      // required boolean, and an optional nested payload behind a safe call
      {
        name: 'CheckResponse',
        fields: [{ name: 'authorized', type: { kind: 'primitive', type: 'boolean' }, required: true }],
      },
      {
        name: 'OptionalPayload',
        fields: [{ name: 'token', type: { kind: 'model', name: 'TokenResponse' }, required: false }],
      },
      organizationModel,
    ];
    const ops = models
      .filter((m) => m.name !== 'Organization')
      .map((m, i) => ({
        name: `get_thing_${i}`,
        httpMethod: 'get' as const,
        path: `/things/${i}`,
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model' as const, name: m.name },
        errors: [],
        injectIdempotencyKey: false,
      }));
    const ctx = makeCtx([{ name: 'Things', operations: ops }], models);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';

    expect(content).toContain('assertEquals("test_access_token", result.accessToken)');
    expect(content).toContain('assertEquals("org_01234", result.user.id)');
    expect(content).toContain('assertEquals(1, result.data.size)');
    expect(content).toContain('assertEquals("org_01234", result.data.first().id)');
    expect(content).toContain('assertEquals(true, result.authorized)');
    // optional hop must use a safe call, or the Kotlin will not compile
    expect(content).toContain('assertEquals("test_access_token", result.token?.accessToken)');
    // and none of them fall back to the anti-pattern
    expect(content).not.toMatch(/assertNotNull\(result\)/);
  });

  it('emits numeric literals typed to match the property (§6)', () => {
    // `assertEquals(1, aLong)` compiles — both widen to Any — and then fails at
    // runtime, so the literal has to carry the Kotlin type's suffix.
    const models: Model[] = [
      {
        name: 'Counts',
        fields: [
          { name: 'total', type: { kind: 'primitive', type: 'integer' }, required: true },
          { name: 'ratio', type: { kind: 'primitive', type: 'number' }, required: true },
        ],
      },
      {
        name: 'Small',
        fields: [{ name: 'n', type: { kind: 'primitive', type: 'integer', format: 'int32' }, required: true }],
      },
      // no spec field reaches the Double branch today, so pin it here rather than
      // discover it the first time one does.
      {
        name: 'Ratio',
        fields: [{ name: 'ratio', type: { kind: 'primitive', type: 'number' }, required: true }],
      },
    ];
    const ops = models.map((m, i) => ({
      name: `get_thing_${i}`,
      httpMethod: 'get' as const,
      path: `/things/${i}`,
      pathParams: [],
      queryParams: [],
      headerParams: [],
      response: { kind: 'model' as const, name: m.name },
      errors: [],
      injectIdempotencyKey: false,
    }));
    const ctx = makeCtx([{ name: 'Things', operations: ops }], models);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';
    expect(content).toContain('assertEquals(1L, result.total)'); // Long
    expect(content).toContain('assertEquals(1, result.n)'); // Int (format int32)
    expect(content).toContain('assertEquals(1.5, result.ratio)'); // Double
    expect(content).not.toContain('assertEquals(1, result.total)');
  });

  it('samples date fields as String and date-time as the standard library Instant (§6)', () => {
    // `mapPrimitive` maps `format: date-time` to `Instant` and keeps
    // `format: date` a `String`. The sample must match, or the generated test
    // would not compile: an `Instant` cannot be passed to a `String` parameter.
    // The WorkOS spec has no `date` field, so this pins the branch here.
    const datedBody: Model = {
      name: 'ScheduleOptions',
      fields: [
        { name: 'start_date', type: { kind: 'primitive', type: 'string', format: 'date' }, required: true },
        { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
      ],
    };
    const datedService: Service = {
      name: 'Schedules',
      operations: [
        {
          name: 'create_schedule',
          httpMethod: 'post',
          path: '/schedules',
          pathParams: [],
          queryParams: [],
          headerParams: [],
          requestBody: { kind: 'model', name: 'ScheduleOptions' },
          response: { kind: 'model', name: 'Organization' },
          errors: [],
          injectIdempotencyKey: false,
        },
      ],
    };
    const ctx = makeCtx([datedService], [organizationModel, datedBody]);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';
    expect(content).toContain('startDate = "test_start_date"');
    expect(content).toContain('createdAt = Instant.parse("2023-01-01T00:00:00Z")');
    expect(content).toContain('import kotlin.time.Instant');
    // the regression: a `date` field must not sample as an `Instant`
    expect(content).not.toContain('startDate = Instant.parse(');
    // The SDK has no date library: no generated test names kotlinx-datetime.
    expect(content).not.toContain('kotlinx.datetime');
    expect(content).not.toContain('LocalDate');
  });

  it('emits §6 error-path tests derived from the spec error policy', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';
    // names come from ErrorPolicy.statusCodeMap, not hardcoded
    for (const [status, exc] of [
      [401, 'AuthenticationException'],
      [404, 'NotFoundException'],
      [429, 'RateLimitExceededException'],
      [400, 'BadRequestException'],
      [422, 'UnprocessableEntityException'],
      [500, 'ServerException'],
    ] as const) {
      expect(content, `missing ${status} test`).toContain(`assertFailsWith<${exc}>`);
      expect(content).toContain(`assertEquals(${status}, error.statusCode)`);
    }
    // a 429 must exercise the Retry-After path
    expect(content).toContain('mapOf("Retry-After" to "0")');
  });

  it('emits a §6 per-request-options test that asserts the header reached the wire', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';
    expect(content).toContain('fun `request options are honored on the wire`()');
    expect(content).toContain('RequestOptions(headers = mapOf("X-Custom" to "value"))');
    expect(content).toContain('assertEquals("value", request.headerValue("X-Custom"))');
  });

  it('emits §6 model round-trip tests that assert equality after encode+decode', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const rt = generateTests(ctx.spec, ctx).find((f) => f.path.endsWith('ModelRoundTripTest.kt'));
    const content = rt?.content ?? '';
    expect(content).toContain('class ModelRoundTripTest {');
    expect(content).toContain('fun `Organization round-trips through JSON`()');
    expect(content).toContain('json.encodeToString(Organization.serializer(), original)');
    expect(content).toContain('assertEquals(original, decoded)');
  });

  it('asserts the HTTP method, path, and decoded response per operation', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content;
    // backtick test names are the Kotlin convention
    expect(content).toContain('fun `create sends expected request`() =');
    expect(content).toContain('runTest {');
    expect(content).toContain('assertEquals("POST", request.method)');
    expect(content).toContain('assertEquals("/organizations", request.pathOnly())');
    // required body field is passed with a named argument
    expect(content).toContain('client.organizations.create(name = "test_name")');
    expect(content).toContain('assertTrue(request.bodyJson().containsKey("name"))');
    // the fixture id decodes back out
    expect(content).toContain('assertEquals("org_01234", result.id)');
  });

  it('substitutes a sample value for path params and asserts the rendered path', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content;
    expect(content).toContain('client.organizations.get(id = "sample-id")');
    expect(content).toContain('assertEquals("/organizations/sample-id", request.pathOnly())');
  });

  it('escapes the fixture JSON as a Kotlin string literal', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content;
    // quotes are escaped rather than emitted raw; a raw string would also
    // interpolate `$`, so an escaped literal is the safe form
    expect(content).toContain('testClient(responding = "{\\"id\\":');
    expect(content).not.toContain('"""');
  });

  it('skips an operation whose required body cannot be sample-constructed', () => {
    const unionService: Service = {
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
    };
    const unionBody: Model = {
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
    };
    const ctx = makeCtx([unionService], [organizationModel, unionBody]);
    const suites = generateTests(ctx.spec, ctx).filter((f) => f.path.endsWith('WeirdTest.kt'));
    // No sampleable operation means no tests — emit no file rather than an empty
    // class, which would read as coverage while asserting nothing.
    expect(suites).toHaveLength(0);
  });

  it('suppresses the deprecation warning when calling a deprecated operation', () => {
    const deprecatedService: Service = {
      name: 'Organizations',
      operations: [
        {
          name: 'get_organization',
          httpMethod: 'get',
          path: '/organizations/{id}',
          pathParams: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
          queryParams: [],
          headerParams: [],
          response: { kind: 'model', name: 'Organization' },
          errors: [],
          injectIdempotencyKey: false,
          deprecated: true,
        },
      ],
    };
    const ctx = makeCtx([deprecatedService], [organizationModel]);
    expect(generateTests(ctx.spec, ctx)[0].content).toContain('@Suppress("DEPRECATION")');
  });

  it('imports every test-support extension it calls', () => {
    // pathOnly/bodyJson/queryParam are extension functions on RecordedRequest.
    // Kotlin only resolves an extension that is explicitly imported, so calling
    // one without its import is a compile error in every generated suite.
    const ctx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(ctx.spec, ctx)[0].content ?? '';
    const support = 'com.workos.android.support';
    for (const helper of ['pathOnly', 'bodyJson']) {
      if (content.includes(`.${helper}()`)) {
        expect(content, `${helper} is called but not imported`).toContain(`import ${support}.${helper}`);
      }
    }
    if (content.includes('.queryParam(')) {
      expect(content).toContain(`import ${support}.queryParam`);
    }
    expect(content).toContain(`import ${support}.testClient`);
  });

  it('is deterministic across runs', () => {
    const ctx = makeCtx([service], [organizationModel, createBody]);
    expect(generateTests(ctx.spec, ctx)[0].content).toBe(generateTests(ctx.spec, ctx)[0].content);
  });
});

describe('android/tests: catch-all map field', () => {
  const str = { kind: 'primitive', type: 'string' } as const;
  const catchAll = (valueType: Model['fields'][number]['type']): Model['fields'][number] => ({
    name: 'additionalProperties',
    type: { kind: 'map', valueType },
    required: false,
    description: 'Additional properties not captured by named fields',
  });
  const models: Model[] = [
    { name: 'VaultKey', fields: [{ name: 'id', type: str, required: true }] },
    { name: 'VaultKeyMap', fields: [catchAll({ kind: 'model', name: 'VaultKey' })] },
    { name: 'Mixed', fields: [{ name: 'key', type: str, required: true }, catchAll(str)] },
    // A required named field and an optional one: the sample sets `id` only.
    {
      name: 'Labeled',
      fields: [
        { name: 'id', type: str, required: true },
        { name: 'connection_type', type: str, required: false },
        catchAll(str),
      ],
    },
    { name: 'Tree', fields: [{ name: 'id', type: str, required: true }, catchAll({ kind: 'model', name: 'Tree' })] },
  ];
  const get = (name: string, path: string, model: string): Service['operations'][number] => ({
    name,
    httpMethod: 'get',
    path,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'model', name: model },
    errors: [],
    injectIdempotencyKey: false,
  });
  const vault: Service = {
    name: 'Vault',
    operations: [
      get('list_keys', '/vault/keys', 'VaultKeyMap'),
      get('get_mixed', '/vault/mixed', 'Mixed'),
      get('get_tree', '/vault/tree', 'Tree'),
    ],
  };
  const ctx = makeCtx([vault], models);
  const files = generateTests(ctx.spec, ctx);
  const file = (name: string) => files.find((f) => f.path.endsWith(`/${name}.kt`))!.content;

  it('answers with the sample entry at the top level and asserts it is in the decoded map', () => {
    const content = file('VaultTest');
    expect(content).toContain('testClient(responding = "{\\"key\\":{\\"id\\":\\"01234\\"}}")');
    expect(content).toContain('            assertEquals(setOf("key"), result.additionalProperties?.keys)');
    // `key` is a named field of Mixed, so its entry takes the next free key.
    expect(content).toContain('testClient(responding = "{\\"key\\":\\"test_key\\",\\"extra_key\\":\\"test_value\\"}")');
    expect(content).toContain('            assertEquals("test_key", result.key)');
    expect(content).toContain('            assertEquals(setOf("extra_key"), result.additionalProperties?.keys)');
    expect(content).not.toContain('additionalProperties\\"');
    // A fixture with no entry (`Tree` leads back to itself) gets no map assertion.
    expect(content.match(/additionalProperties\?\.keys/g)).toHaveLength(2);
  });

  it('round-trips an entry and reads the JSON itself for the top-level key', () => {
    const content = file('ModelRoundTripTest');
    expect(content).toContain('import kotlin.test.assertFalse');
    expect(content).toContain('import kotlin.test.assertTrue');
    expect(content).toContain('import kotlinx.serialization.json.jsonObject');
    expect(content).toContain(
      [
        '    fun `VaultKeyMap round-trips through JSON`() {',
        '        val original = VaultKeyMap(additionalProperties = mapOf("key" to VaultKey(id = "test_id")))',
        '',
        '        val encoded = json.encodeToString(VaultKeyMap.serializer(), original)',
        '        val decoded = json.decodeFromString(VaultKeyMap.serializer(), encoded)',
        '',
        '        assertEquals(original, decoded)',
        '        val wire = json.parseToJsonElement(encoded).jsonObject',
        '        assertTrue("key" in wire)',
        '        assertFalse("additionalProperties" in wire)',
        '    }',
      ].join('\n'),
    );
    expect(content).toContain(
      '        val original = Mixed(key = "test_key", additionalProperties = mapOf("extra_key" to "test_value"))',
    );
    expect(content).toContain('        assertTrue("extra_key" in wire)');
    // A map inside the sample gets the value a read gives, so the sample is
    // equal to its own round trip.
    expect(content).toContain(
      '        val original = Tree(id = "test_id", additionalProperties = mapOf("key" to Tree(id = "test_id", additionalProperties = emptyMap())))',
    );
  });

  it('asserts that an entry does not take the wire key of a named property, set or null', () => {
    // The test puts the sample entry under each named wire key of a copy:
    // `id`, which the sample sets, and `connection_type`, which is null. The
    // JSON of the copy must be the JSON of the sample, and a read of it must
    // give the sample back.
    const content = file('ModelRoundTripTest');
    expect(content).toContain(
      [
        '    fun `Labeled round-trips through JSON`() {',
        '        val original = Labeled(id = "test_id", additionalProperties = mapOf("key" to "test_value"))',
        '',
        '        val encoded = json.encodeToString(Labeled.serializer(), original)',
        '        val decoded = json.decodeFromString(Labeled.serializer(), encoded)',
        '',
        '        assertEquals(original, decoded)',
        '        val wire = json.parseToJsonElement(encoded).jsonObject',
        '        assertTrue("key" in wire)',
        '        assertFalse("additionalProperties" in wire)',
        '',
        '        val entry = original.additionalProperties.orEmpty().getValue("key")',
        '        val clashing = original.copy(additionalProperties = original.additionalProperties.orEmpty() + listOf("id", "connection_type").associateWith { entry })',
        '        val encodedClashing = json.encodeToString(Labeled.serializer(), clashing)',
        '        assertEquals(encoded, encodedClashing)',
        '        assertEquals(original, json.decodeFromString(Labeled.serializer(), encodedClashing))',
        '    }',
      ].join('\n'),
    );
    // A model that is only the map has no named key: its test does not change
    // (see the VaultKeyMap test above).
    expect(content.match(/val clashing = /g)).toHaveLength(3);
  });

  it('covers a model with a catch-all map beyond the 40-model limit of the suite', () => {
    const plain: Model[] = Array.from({ length: 45 }, (_, i) => ({
      name: `Plain${String(i).padStart(2, '0')}`,
      fields: [{ name: 'id', type: str, required: true }],
    }));
    // Sorted after each `Plain` model.
    const last: Model = { name: 'ZLastMap', fields: [catchAll(str)] };
    const bigCtx = makeCtx([], [...plain, last]);
    const content = generateTests(bigCtx.spec, bigCtx).find((f) => f.path.endsWith('/ModelRoundTripTest.kt'))!.content;
    expect(content.match(/round-trips through JSON/g)).toHaveLength(41);
    expect(content).toContain('fun `Plain39 round-trips through JSON`()');
    expect(content).not.toContain('fun `Plain40 round-trips through JSON`()');
    expect(content).toContain('fun `ZLastMap round-trips through JSON`()');
  });

  it('imports no wire assertion when no model has a catch-all map', () => {
    const plainCtx = makeCtx([service], [organizationModel, createBody]);
    const content = generateTests(plainCtx.spec, plainCtx).find((f) =>
      f.path.endsWith('/ModelRoundTripTest.kt'),
    )!.content;
    expect(content).not.toContain('assertTrue');
    expect(content).not.toContain('assertFalse');
    expect(content).not.toContain('jsonObject');
  });
});
