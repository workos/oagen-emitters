import { describe, it, expect } from 'vitest';
import type { ApiSpec, EmitterContext, Field, Model, Operation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/ios/models.js';
import { generateResources } from '../../src/ios/resources.js';
import { generateTests } from '../../src/ios/tests.js';
import { generateModelFixture } from '../../src/ios/fixtures.js';

// oagen's `extractModel` pushes the `additionalProperties` map last: alone for
// a component that declares no properties, beside them otherwise. It names no
// wire key: on the wire its entries are every key no named field claims.
const catchAll = (valueType: TypeRef): Field => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: 'Additional properties not captured by named fields',
});
const str: TypeRef = { kind: 'primitive', type: 'string' };

const vaultKey: Model = {
  name: 'VaultKey',
  fields: [
    { name: 'id', type: str, required: true },
    { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
  ],
};
const keyMap: Model = {
  name: 'VaultKeyMetadataResponse',
  description: 'The keys found for the key context, keyed by key ID.',
  fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
};
const mixed: Model = {
  name: 'VaultLabels',
  fields: [
    { name: 'name', type: str, required: true },
    { name: 'display_label', type: { kind: 'nullable', inner: str }, required: false },
    { name: 'default', type: str, required: false },
    catchAll(str),
  ],
};
const models = [vaultKey, keyMap, mixed];

const op = (overrides: Partial<Operation>): Operation => ({
  name: 'keyMetadata',
  httpMethod: 'put',
  path: '/vault/v1/keys/metadata',
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: 'VaultKeyMetadataResponse' },
  errors: [],
  injectIdempotencyKey: false,
  ...overrides,
});
const services: Service[] = [
  {
    name: 'Vault',
    operations: [
      op({}),
      op({
        name: 'updateLabels',
        path: '/vault/v1/labels',
        requestBody: { kind: 'model', name: 'VaultLabels' },
        response: { kind: 'model', name: 'VaultLabels' },
      }),
    ],
  },
];
const spec: ApiSpec = {
  name: 'WorkOS',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services,
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'WorkOS', namespacePascal: 'WorkOS', spec };

const modelFile = (name: string): string =>
  generateModels(models, ctx).find((f) => f.path === `Sources/WorkOS/Models/${name}.swift`)!.content;

describe('ios/models: catch-all map field', () => {
  it('decodes every key of a map-only model into the map and encodes the entries at the top level', () => {
    const swift = modelFile('VaultKeyMetadataResponse');
    // The public member keeps its name and type.
    expect(swift).toContain('    public let additionalProperties: [String: VaultKey]?\n');
    expect(swift).toContain('        additionalProperties: [String: VaultKey]? = nil\n');
    // No wire key stands for the map, and a map-only model declares no key at all.
    expect(swift).not.toContain('CodingKeys');
    expect(swift).not.toContain('case additionalProperties');
    expect(swift).toContain(
      [
        '    /// Decodes every key as an entry of `additionalProperties`.',
        '    public init(from decoder: Decoder) throws {',
        '        let entryContainer = try decoder.container(keyedBy: DynamicCodingKey.self)',
        '        var entries: [String: VaultKey] = [:]',
        '        for key in entryContainer.allKeys {',
        '            entries[key.stringValue] = try entryContainer.decode(VaultKey.self, forKey: key)',
        '        }',
        '        self.additionalProperties = entries',
        '    }',
      ].join('\n'),
    );
    expect(swift).toContain(
      [
        '    /// Encodes the entries of `additionalProperties` at the top level.',
        '    public func encode(to encoder: Encoder) throws {',
        '        var entryContainer = encoder.container(keyedBy: DynamicCodingKey.self)',
        '        for (key, value) in self.additionalProperties ?? [:] {',
        '            try entryContainer.encode(value, forKey: DynamicCodingKey(stringValue: key))',
        '        }',
        '    }',
      ].join('\n'),
    );
  });

  it('keeps the named fields out of the map when it decodes', () => {
    const swift = modelFile('VaultLabels');
    expect(swift).toContain('    public let additionalProperties: [String: String]?\n');
    // Only the named fields are coding keys.
    expect(swift).toContain(
      [
        '    private enum CodingKeys: String, CodingKey {',
        '        case name',
        '        case displayLabel = "display_label"',
        '        case `default`',
        '    }',
      ].join('\n'),
    );
    // The named fields decode as the synthesized conformance decodes them.
    expect(swift).toContain(
      [
        '    public init(from decoder: Decoder) throws {',
        '        let container = try decoder.container(keyedBy: CodingKeys.self)',
        '        self.name = try container.decode(String.self, forKey: .name)',
        '        self.displayLabel = try container.decodeIfPresent(String.self, forKey: .displayLabel)',
        '        self.`default` = try container.decodeIfPresent(String.self, forKey: .`default`)',
        '        let entryContainer = try decoder.container(keyedBy: DynamicCodingKey.self)',
        '        var entries: [String: String] = [:]',
        '        for key in entryContainer.allKeys where CodingKeys(stringValue: key.stringValue) == nil {',
        '            entries[key.stringValue] = try entryContainer.decode(String.self, forKey: key)',
        '        }',
        '        self.additionalProperties = entries',
        '    }',
      ].join('\n'),
    );
  });

  it('never encodes an entry under the key of a named field, set or absent', () => {
    // `encodeIfPresent` writes nothing for a named value of `nil`. Without the
    // `where` clause, `VaultLabels(name: "n", additionalProperties: ["default": "x"])`
    // would write `"default": "x"`, and the next decode would read it as the
    // named `default` property. The clause skips each entry whose key is a
    // coding key, so the order of the writes does not matter.
    const swift = modelFile('VaultLabels');
    expect(swift).toContain(
      [
        '    public func encode(to encoder: Encoder) throws {',
        '        var entryContainer = encoder.container(keyedBy: DynamicCodingKey.self)',
        '        for (key, value) in self.additionalProperties ?? [:] where CodingKeys(stringValue: key) == nil {',
        '            try entryContainer.encode(value, forKey: DynamicCodingKey(stringValue: key))',
        '        }',
        '        var container = encoder.container(keyedBy: CodingKeys.self)',
        '        try container.encode(self.name, forKey: .name)',
        '        try container.encodeIfPresent(self.displayLabel, forKey: .displayLabel)',
        '        try container.encodeIfPresent(self.`default`, forKey: .`default`)',
        '    }',
      ].join('\n'),
    );
    // The same test keeps a named key out of the map on the way in.
    expect(swift).toContain(
      'for key in entryContainer.allKeys where CodingKeys(stringValue: key.stringValue) == nil {',
    );
    // A model that is only the map has no named key to keep out.
    expect(modelFile('VaultKeyMetadataResponse')).toContain(
      '        for (key, value) in self.additionalProperties ?? [:] {\n',
    );
  });

  it('decodes a nullable value type as an optional entry', () => {
    const nullable: Model = {
      name: 'VaultKeysByName',
      fields: [catchAll({ kind: 'nullable', inner: { kind: 'model', name: 'VaultKey' } })],
    };
    const swift = generateModels([vaultKey, nullable], ctx).find((f) => f.path.endsWith('VaultKeysByName.swift'))!;
    expect(swift.content).toContain('    public let additionalProperties: [String: VaultKey?]?\n');
    expect(swift.content).toContain('        var entries: [String: VaultKey?] = [:]\n');
    expect(swift.content).toContain('try entryContainer.decode(VaultKey?.self, forKey: key)');
  });

  it('keeps a real property of the same name as a wire key and drops the catch-all it shadows', () => {
    // A spec can declare a property named `additionalProperties` beside the keyword.
    const shadowed: Model = {
      name: 'Shadowed',
      fields: [{ name: 'additionalProperties', type: { kind: 'map', valueType: str }, required: true }, catchAll(str)],
    };
    const swift = generateModels([shadowed], ctx)[0].content;
    expect(swift).toContain('    public let additionalProperties: [String: String]\n');
    expect(swift).toContain('        case additionalProperties\n');
    expect(swift).not.toContain('init(from decoder');
    expect(generateModelFixture(shadowed, new Map([['Shadowed', shadowed]]), new Map())).toEqual({
      additionalProperties: { key: 'test_value' },
    });
  });

  it('leaves a model with no catch-all on the synthesized conformance', () => {
    const swift = modelFile('VaultKey');
    expect(swift).not.toContain('init(from decoder');
    expect(swift).not.toContain('func encode(to encoder');
    expect(swift).not.toContain('DynamicCodingKey');
  });
});

describe('ios/fixtures: catch-all map field', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const enumMap = new Map();

  it('writes the sample entry of a map-only model at the top level, never under additionalProperties', () => {
    const fixture = generateModelFixture(keyMap, modelMap, enumMap);
    expect(Object.keys(fixture)).toEqual(['key']);
    expect(fixture.key).toEqual(generateModelFixture(vaultKey, modelMap, enumMap));
  });

  it('spreads the entry beside the named fields, under a key no named field claims', () => {
    const fixture = generateModelFixture(mixed, modelMap, enumMap);
    expect(fixture).toEqual({
      name: 'Test',
      display_label: 'test_display_label',
      default: 'test_default',
      key: 'test_value',
    });

    const claimed: Model = {
      name: 'Claimed',
      fields: [
        { name: 'key', type: str, required: true },
        { name: 'extra_key', type: str, required: true },
        catchAll(str),
      ],
    };
    expect(Object.keys(generateModelFixture(claimed, new Map([['Claimed', claimed]]), enumMap))).toEqual([
      'key',
      'extra_key',
      'extra_key_2',
    ]);
  });
});

describe('ios/resources: catch-all map field of a request body', () => {
  it('sets the entries at the top level of the body, never under the key of a named parameter', () => {
    // `body.set` writes nothing for a parameter of `nil`, so the loop skips
    // each entry whose key the method sets by name.
    const vault = generateResources(services, ctx).find((f) => f.path === 'Sources/WorkOS/Resources/Vault.swift')!;
    expect(vault.content).toContain('        additionalProperties: [String: String]? = nil,\n');
    expect(vault.content).toContain(
      [
        '        var body = EncodableBody()',
        '        for (key, value) in additionalProperties ?? [:] where !["name", "display_label", "default"].contains(key) {',
        '            body.set(key, value)',
        '        }',
        '        body.set("name", name)',
        '        body.set("display_label", displayLabel)',
        '        body.set("default", `default`)',
      ].join('\n'),
    );
    expect(vault.content).not.toContain('body.set("additionalProperties"');
  });

  it('also keeps an entry out of a key that the method sets from a default or from the client', () => {
    const resolved = [
      {
        operation: services[0].operations[1],
        service: services[0],
        methodName: 'updateLabels',
        mountOn: 'Vault',
        defaults: { grant_type: 'labels' },
        inferFromClient: ['client_id'],
        urlBuilder: false,
      },
    ];
    const vault = generateResources(services, { ...ctx, resolvedOperations: resolved } as EmitterContext).find(
      (f) => f.path === 'Sources/WorkOS/Resources/Vault.swift',
    )!;
    expect(vault.content).toContain(
      'where !["name", "display_label", "default", "grant_type", "client_id"].contains(key) {',
    );
  });

  it('needs no filter for a body that is only the map', () => {
    const tags: Model = { name: 'VaultTags', fields: [catchAll(str)] };
    const tagServices: Service[] = [
      {
        name: 'Vault',
        operations: [
          op({
            name: 'updateTags',
            path: '/vault/v1/tags',
            requestBody: { kind: 'model', name: 'VaultTags' },
            response: { kind: 'model', name: 'VaultTags' },
          }),
        ],
      },
    ];
    const tagSpec: ApiSpec = { ...spec, services: tagServices, models: [tags] };
    const vault = generateResources(tagServices, { ...ctx, spec: tagSpec }).find(
      (f) => f.path === 'Sources/WorkOS/Resources/Vault.swift',
    )!;
    expect(vault.content).toContain('        for (key, value) in additionalProperties ?? [:] {\n');
  });
});

describe('ios/tests: catch-all map field', () => {
  const suite = generateTests(spec, ctx).find((f) => f.path === 'Tests/WorkOSTests/VaultTests.swift')!.content;
  const testBody = (method: string): string =>
    suite.split(`@Test func ${method}SendsExpectedRequest`)[1].split('@Test')[0];

  it('responds with the wire shape and asserts the map-only model round-trips a non-empty map', () => {
    const body = testBody('updateMetadata');
    expect(body).toContain(
      'makeTestClient(responding: #"{"key":{"id":"01234","created_at":"2023-01-01T00:00:00.000Z"}}"#)',
    );
    expect(body).toContain(
      [
        '        #expect(result.additionalProperties?["key"]?.id == "01234")',
        '        let encoded = try Coding.makeEncoder().encode(result)',
        '        let wire = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]',
        '        #expect(wire?["key"] != nil)',
        '        #expect(wire?["additionalProperties"] == nil)',
        '        #expect(try Coding.makeDecoder().decode(VaultKeyMetadataResponse.self, from: encoded) == result)',
      ].join('\n'),
    );
    // The catch-all assertions read `result`, so no placeholder is needed.
    expect(body).not.toContain('_ = result');
  });

  it('passes an entry in the request body and asserts it lands at the top level', () => {
    const body = testBody('updateLabels');
    expect(body).toContain('client.vault.updateLabels(name: "test_name", additionalProperties: ["key": "test_key"])');
    expect(body).toContain(
      [
        '        #expect(json?["name"] != nil)',
        '        #expect(json?["key"] != nil)',
        '        #expect(json?["additionalProperties"] == nil)',
      ].join('\n'),
    );
    expect(body).toContain('        #expect(result.additionalProperties?["key"] == "test_value")\n');
    expect(body).toContain('#expect(try Coding.makeDecoder().decode(VaultLabels.self, from: encoded) == result)');
  });
});
