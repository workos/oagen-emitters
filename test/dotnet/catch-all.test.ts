import { describe, it, expect, vi } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/dotnet/models.js';
import { generateFixtures, generateModelFixture } from '../../src/dotnet/fixtures.js';
import { generateTests } from '../../src/dotnet/tests.js';
import { primeEnumAliases } from '../../src/dotnet/enums.js';

const str: TypeRef = { kind: 'primitive', type: 'string' };
const stateEnum: TypeRef = { kind: 'enum', name: 'VaultState', values: ['enabled', 'disabled'] };

// oagen's `extractModel` pushes the `additionalProperties` map last: alone for
// a component that declares no properties, beside them otherwise.
const catchAll = (valueType: TypeRef): Model['fields'][number] => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: 'Additional properties not captured by named fields',
});

const vaultKey: Model = {
  name: 'VaultKey',
  fields: [
    { name: 'id', type: str, required: true },
    { name: 'ready', type: { kind: 'primitive', type: 'boolean' }, required: true },
  ],
};
const keyMap: Model = {
  name: 'VaultKeyMetadataResponse',
  fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
};
const keyBox: Model = {
  name: 'VaultKeyBox',
  fields: [
    { name: 'id', type: str, required: true },
    { name: 'object', type: { kind: 'literal', value: 'key_box' }, required: true },
    { name: 'display_name', type: str, required: false },
    { name: 'key', type: str, required: false },
    { name: 'state', type: stateEnum, required: true },
    { name: 'old_label', type: str, required: false, deprecated: true },
    catchAll({ kind: 'model', name: 'VaultKey' }),
  ],
};
const counters: Model = {
  name: 'VaultCounters',
  fields: [catchAll({ kind: 'primitive', type: 'integer' })],
};
const models = [vaultKey, keyMap, keyBox, counters];

const op = (name: string, path: string, response: string): Service['operations'][number] => ({
  name,
  httpMethod: 'get',
  path,
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: response },
  errors: [],
  injectIdempotencyKey: false,
});
const services: Service[] = [
  {
    name: 'Vault',
    operations: [
      op('keyMetadata', '/vault/v1/keys/metadata', 'VaultKeyMetadataResponse'),
      op('getKeyBox', '/vault/v1/key_box', 'VaultKeyBox'),
      op('getCounters', '/vault/v1/counters', 'VaultCounters'),
    ],
  },
];

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services,
  models,
  enums: [
    {
      name: 'VaultState',
      values: [
        { name: 'ENABLED', value: 'enabled' },
        { name: 'DISABLED', value: 'disabled' },
      ],
    },
  ],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

primeEnumAliases(spec.enums);
const files = generateModels(models, ctx);
const content = (path: string) => files.find((f) => f.path === path)!.content;

describe('dotnet catch-all map field: model', () => {
  it('keeps the property of a map-only model and takes it off the wire keys of both serializers', () => {
    const cs = content('Entities/VaultKeyMetadataResponse.cs');
    expect(cs).toContain(
      [
        '    [Newtonsoft.Json.JsonConverter(typeof(VaultKeyMetadataResponseAdditionalPropertiesConverter))]',
        '    [STJS.JsonConverter(typeof(VaultKeyMetadataResponseAdditionalPropertiesStjConverter))]',
        '    public class VaultKeyMetadataResponse',
      ].join('\n'),
    );
    // The public member keeps its name and type.
    expect(cs).toContain(
      [
        '        [JsonIgnore]',
        '        [STJS.JsonIgnore]',
        '        public Dictionary<string, VaultKey>? AdditionalProperties { get; set; }',
      ].join('\n'),
    );
    expect(cs).not.toContain('"additionalProperties"');
    expect(cs).toContain('    using Newtonsoft.Json;\n    using STJS = System.Text.Json.Serialization;');
  });

  it('hands the entries to Newtonsoft.Json as extension data, which it writes at the top level', () => {
    const cs = content('Entities/VaultKeyMetadataResponse.cs');
    expect(cs).toContain(
      [
        '        [JsonIgnore]',
        '        [JsonExtensionData(ReadData = false)]',
        '        private IDictionary<string, object?>? AdditionalPropertiesEntries',
      ].join('\n'),
    );
    expect(cs).toContain('                    entries[entry.Key] = entry.Value;');
    // With named properties, an entry never takes the key of one.
    const box = content('Entities/VaultKeyBox.cs');
    expect(box).toContain(
      [
        '                    switch (entry.Key)',
        '                    {',
        '                        case "id":',
        '                        case "object":',
        '                        case "display_name":',
        '                        case "key":',
        '                        case "state":',
        '                        case "old_label":',
        '                            break;',
        '                        default:',
        '                            entries[entry.Key] = entry.Value;',
        '                            break;',
        '                    }',
      ].join('\n'),
    );
    // The named properties stay as they were.
    expect(box).toContain('        public string Id { get; set; } = default!;');
    expect(box).toContain('        public string Object { get; internal set; } = "key_box";');
  });

  it('leaves a model with no catch-all as it was', () => {
    const cs = content('Entities/VaultKey.cs');
    expect(cs).not.toContain('JsonConverter');
    expect(cs).not.toContain('JsonExtensionData');
    expect(files.map((f) => f.path).filter((p) => p.includes('VaultKeyAdditionalProperties'))).toEqual([]);
  });
});

describe('dotnet catch-all map field: Newtonsoft.Json converter', () => {
  const cs = content('Client/Utilities/VaultKeyBoxAdditionalPropertiesConverter.cs');

  it('reads only, and leaves the writing to the serializer', () => {
    expect(cs).toContain('    public class VaultKeyBoxAdditionalPropertiesConverter : Newtonsoft.Json.JsonConverter');
    expect(cs).toContain('        public override bool CanWrite => false;');
    expect(cs).toContain(
      '        public override bool CanConvert(Type objectType) => typeof(VaultKeyBox).IsAssignableFrom(objectType);',
    );
  });

  it('loads the object with its date-shaped strings left as text', () => {
    expect(cs).toContain(
      [
        '            var dateParseHandling = reader.DateParseHandling;',
        '            reader.DateParseHandling = DateParseHandling.None;',
        '            JObject jObject;',
        '            try',
        '            {',
        '                jObject = JObject.Load(reader);',
        '            }',
        '            finally',
        '            {',
        '                reader.DateParseHandling = dateParseHandling;',
        '            }',
      ].join('\n'),
    );
  });

  it('moves each key the contract names no property for into the map, then populates the rest', () => {
    expect(cs).toContain(
      [
        '            var entries = new Dictionary<string, VaultKey>();',
        '            foreach (var property in new List<JProperty>(jObject.Properties()))',
        '            {',
        '                var named = contract.Properties.GetProperty(property.Name, StringComparison.Ordinal);',
        '                if (named != null && !named.Ignored)',
        '                {',
        '                    continue;',
        '                }',
        '',
        '                entries[property.Name] = property.Value.ToObject<VaultKey>(serializer)!;',
        '                property.Remove();',
        '            }',
        '',
        '            serializer.Populate(jObject.CreateReader(), target);',
        '            target.AdditionalProperties = entries;',
        '            return target;',
      ].join('\n'),
    );
    expect(content('Client/Utilities/VaultCountersAdditionalPropertiesConverter.cs')).toContain(
      'entries[property.Name] = property.Value.ToObject<long>(serializer)!;',
    );
  });
});

describe('dotnet catch-all map field: System.Text.Json converter', () => {
  it('reads every key of a map-only model into the map and writes the entries at the top level', () => {
    const cs = content('Client/Utilities/VaultKeyMetadataResponseAdditionalPropertiesStjConverter.cs');
    expect(cs).toContain(
      '    public class VaultKeyMetadataResponseAdditionalPropertiesStjConverter : JsonConverter<VaultKeyMetadataResponse>',
    );
    expect(cs).toContain(
      [
        '                var name = reader.GetString()!;',
        '                reader.Read();',
        '                entries[name] = JsonSerializer.Deserialize<VaultKey>(ref reader, options)!;',
      ].join('\n'),
    );
    expect(cs).toContain(
      [
        '            writer.WriteStartObject();',
        '            if (value.AdditionalProperties != null)',
        '            {',
        '                foreach (var entry in value.AdditionalProperties)',
        '                {',
        '                    writer.WritePropertyName(entry.Key);',
        '                    JsonSerializer.Serialize(writer, entry.Value, options);',
        '                }',
        '            }',
        '',
        '            writer.WriteEndObject();',
      ].join('\n'),
    );
    // No named property: no helper for one.
    expect(cs).not.toContain('private static void WriteProperty');
  });

  it('reads and writes each named property by its wire key, as the serializer treats that property', () => {
    const cs = content('Client/Utilities/VaultKeyBoxAdditionalPropertiesStjConverter.cs');
    expect(cs).toContain(
      [
        '                    case "id":',
        '                        result.Id = JsonSerializer.Deserialize<string>(ref reader, options)!;',
        '                        break;',
      ].join('\n'),
    );
    // A property with no public setter keeps its value; its key is no entry.
    expect(cs).toContain(['                    case "object":', '                        reader.Skip();'].join('\n'));
    expect(cs).toContain('result.DisplayName = JsonSerializer.Deserialize<string?>(ref reader, options)!;');
    expect(cs).toContain(
      [
        '                    default:',
        '                        entries[name] = JsonSerializer.Deserialize<VaultKey>(ref reader, options)!;',
      ].join('\n'),
    );
    expect(cs).toContain('            WriteProperty(writer, "id", value.Id, options);');
    expect(cs).toContain('            WriteProperty(writer, "object", value.Object, options);');
    // A required enum is left out at its default, as its attribute says.
    expect(cs).toContain('            WriteProperty(writer, "state", value.State, options, ignoreDefault: true);');
    // An entry never takes the key of a named property.
    expect(cs).toContain(
      [
        '                        case "old_label":',
        '                            break;',
        '                        default:',
        '                            writer.WritePropertyName(entry.Key);',
      ].join('\n'),
    );
    // The converter names a deprecated property.
    expect(cs).toContain('#pragma warning disable CS0618');
    expect(cs).toContain('#pragma warning restore CS0618');
  });
});

describe('dotnet catch-all map field: a model that a discriminator dispatches', () => {
  it('keeps the map as a named property and says so', () => {
    const base = {
      name: 'Shape',
      fields: [{ name: 'kind', type: str, required: true }, catchAll(str)],
      discriminator: { property: 'kind', mapping: { circle: 'Circle' } },
    } as Model;
    const circle: Model = {
      name: 'Circle',
      fields: [
        { name: 'kind', type: str, required: true },
        { name: 'radius', type: { kind: 'primitive', type: 'number' }, required: true },
        catchAll(str),
      ],
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = generateModels([base, circle], { ...ctx, spec: { ...spec, models: [base, circle] } });
      expect(out.map((f) => f.path).sort()).toEqual(['Entities/Circle.cs', 'Entities/Shape.cs']);
      for (const file of out) {
        expect(file.content).toContain('[JsonProperty("additionalProperties")]');
        expect(file.content).not.toContain('JsonExtensionData');
      }
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0][0]).toContain('Shape has an additionalProperties map and a discriminator');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('dotnet catch-all map field: fixtures and tests', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const enumMap = new Map(spec.enums.map((e) => [e.name, e]));

  it('writes the sample entry at the top level, under a key no named field claims', () => {
    expect(generateModelFixture(keyMap, modelMap, enumMap)).toEqual({ key: { id: '01234', ready: true } });
    const fixture = generateModelFixture(keyBox, modelMap, enumMap);
    expect(Object.keys(fixture)).toEqual(['id', 'object', 'display_name', 'key', 'state', 'old_label', 'extra_key']);
    expect(fixture.extra_key).toEqual({ id: '01234', ready: true });
  });

  it('leaves the map out of the null-field fixture', () => {
    const fixtures = generateFixtures(spec, ctx);
    const nulls = (name: string) => JSON.parse(fixtures.find((f) => f.path === `testdata/${name}_nulls.json`)!.content);
    expect(nulls('vault_key_metadata_response')).toEqual({});
    expect(Object.keys(nulls('vault_key_box'))).toEqual(['id', 'object', 'display_name', 'key', 'state', 'old_label']);
  });

  it('asserts the entry, the wire shape and the round trip for both serializers in the response test', () => {
    const test = generateTests(spec, ctx).find((f) => f.path === 'Tests/VaultServiceTest.cs')!.content;
    expect(test).toContain(
      [
        '            Assert.Single(result.AdditionalProperties);',
        '            Assert.True(result.AdditionalProperties.ContainsKey("key"));',
        '            Assert.NotNull(result.AdditionalProperties["key"]);',
        '            var wire = Newtonsoft.Json.Linq.JObject.Parse(RequestUtilities.ToJsonString(result));',
        '            Assert.NotNull(wire["key"]);',
        '            Assert.Null(wire["additional_properties"]);',
        '            Assert.Null(wire["additionalProperties"]);',
        '            var decoded = RequestUtilities.FromJson<VaultKeyMetadataResponse>(wire.ToString());',
        '            Assert.True(Newtonsoft.Json.Linq.JToken.DeepEquals(wire, Newtonsoft.Json.Linq.JObject.Parse(RequestUtilities.ToJsonString(decoded))));',
      ].join('\n'),
    );
    expect(test).toContain(
      [
        '            var stjModel = System.Text.Json.JsonSerializer.Deserialize<VaultKeyMetadataResponse>(fixture, stjOptions);',
        '            Assert.Single(stjModel.AdditionalProperties);',
        '            Assert.True(stjModel.AdditionalProperties.ContainsKey("key"));',
        '            Assert.NotNull(stjModel.AdditionalProperties["key"]);',
        '            var stjWire = Newtonsoft.Json.Linq.JObject.Parse(System.Text.Json.JsonSerializer.Serialize(stjModel, stjOptions));',
        '            Assert.NotNull(stjWire["key"]);',
        '            Assert.Null(stjWire["additional_properties"]);',
        '            Assert.Null(stjWire["additionalProperties"]);',
      ].join('\n'),
    );
    // A named field `key` moves the sample entry to `extra_key`.
    expect(test).toContain('            Assert.True(result.AdditionalProperties.ContainsKey("extra_key"));');
    // A value type has no null to assert.
    const countersTest = test.slice(test.indexOf('RequestUtilities.FromJson<VaultCounters>') - 600);
    expect(countersTest).toContain('Assert.True(result.AdditionalProperties.ContainsKey("key"));');
    expect(countersTest.split('RequestUtilities.FromJson<VaultCounters>')[0]).not.toContain(
      'Assert.NotNull(result.AdditionalProperties["key"]);',
    );
  });
});
