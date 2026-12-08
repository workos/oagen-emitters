import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/dotnet/models.js';
import { generateFixtures, generateModelFixture } from '../../src/dotnet/fixtures.js';
import { generateTests } from '../../src/dotnet/tests.js';
import { primeEnumAliases } from '../../src/dotnet/enums.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

/**
 * An entry of the catch-all map never takes the wire key of a named
 * property: not when the property is set, and not when the serializer leaves
 * it out (null, or a required enum at its default). A property claims its
 * own key and no other. The written object thus has no key twice, and no key
 * that reads back into another member.
 *
 * These tests pin the generated C#. The C# itself runs in the probe project
 * of the end-to-end check, with Newtonsoft.Json and System.Text.Json.
 */

const str: TypeRef = { kind: 'primitive', type: 'string' };
const stateEnum: TypeRef = { kind: 'enum', name: 'VaultState', values: ['enabled', 'disabled'] };

const catchAll = (valueType: TypeRef): Model['fields'][number] => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: CATCH_ALL_FIELD_DESCRIPTION,
});
// A property that the document itself names `additionalProperties`.
const declaredMap: Model['fields'][number] = {
  name: 'additionalProperties',
  type: { kind: 'map', valueType: str },
  required: false,
  description: 'The labels of the vault.',
};

const tagBox: Model = {
  name: 'VaultTagBox',
  fields: [
    { name: 'id', type: str, required: true },
    { name: 'label', type: str, required: false },
    { name: 'tags', type: { kind: 'array', items: str }, required: false },
    { name: 'state', type: stateEnum, required: true },
    catchAll(str),
  ],
};
const declared: Model = { name: 'VaultDeclared', fields: [{ name: 'id', type: str, required: true }, declaredMap] };
// The property and the keyword in one schema: the class keeps one property per C# name, the first.
const both: Model = {
  name: 'VaultBoth',
  fields: [{ name: 'id', type: str, required: true }, declaredMap, catchAll(str)],
};
const models = [tagBox, declared, both];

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
const services: Service[] = [{ name: 'Vault', operations: [op('getDeclared', '/vault/v1/declared', 'VaultDeclared')] }];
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

// Every named wire key, in declaration order: the optional ones and the required enum too.
const namedKeyCases = (indent: string) =>
  ['id', 'label', 'tags', 'state'].map((key) => `${indent}case "${key}":`).join('\n');

describe('dotnet catch-all map field: an entry never takes the key of a named property', () => {
  it('leaves an entry out of what Newtonsoft.Json writes by the list of named keys, set or not', () => {
    const cs = content('Entities/VaultTagBox.cs');
    // `label` and `tags` are left out when null, and `state` at its default.
    expect(cs).toContain('        public string? Label { get; set; }');
    expect(cs).toContain('        public List<string>? Tags { get; set; }');
    expect(cs).toContain('        [JsonProperty(DefaultValueHandling = DefaultValueHandling.Ignore)]');
    // The list does not depend on the values.
    expect(cs).toContain(
      [
        '                foreach (var entry in this.AdditionalProperties)',
        '                {',
        '                    switch (entry.Key)',
        '                    {',
        namedKeyCases('                        '),
        '                            break;',
        '                        default:',
        '                            entries[entry.Key] = entry.Value;',
        '                            break;',
        '                    }',
        '                }',
      ].join('\n'),
    );
  });

  it('leaves an entry out of what System.Text.Json writes by the same list', () => {
    const cs = content('Client/Utilities/VaultTagBoxAdditionalPropertiesStjConverter.cs');
    expect(cs).toContain(
      [
        '                foreach (var entry in value.AdditionalProperties)',
        '                {',
        '                    switch (entry.Key)',
        '                    {',
        namedKeyCases('                        '),
        '                            break;',
        '                        default:',
        '                            writer.WritePropertyName(entry.Key);',
        '                            JsonSerializer.Serialize(writer, entry.Value, options);',
        '                            break;',
        '                    }',
        '                }',
      ].join('\n'),
    );
    // The named properties that the options or the attribute can leave out.
    expect(cs).toContain('            WriteProperty(writer, "label", value.Label, options);');
    expect(cs).toContain('            WriteProperty(writer, "tags", value.Tags, options);');
    expect(cs).toContain('            WriteProperty(writer, "state", value.State, options, ignoreDefault: true);');
  });

  it('gives a property its own key and no other when Newtonsoft.Json reads', () => {
    const cs = content('Client/Utilities/VaultTagBoxAdditionalPropertiesConverter.cs');
    expect(cs).toContain(
      [
        '                var named = contract.Properties.GetProperty(property.Name, StringComparison.Ordinal);',
        '                if (named != null && !named.Ignored)',
        '                {',
        '                    continue;',
        '                }',
        '',
        '                entries[property.Name] = property.Value.ToObject<string>(serializer)!;',
        '                property.Remove();',
      ].join('\n'),
    );
    // The closest match also takes a key that differs by case.
    expect(cs).not.toContain('GetClosestMatchProperty');
  });

  it('gives a property its own key and no other when System.Text.Json reads', () => {
    const cs = content('Client/Utilities/VaultTagBoxAdditionalPropertiesStjConverter.cs');
    expect(cs).toContain(
      [
        '                switch (name)',
        '                {',
        '                    case "id":',
        '                        result.Id = JsonSerializer.Deserialize<string>(ref reader, options)!;',
        '                        break;',
        '                    case "label":',
        '                        result.Label = JsonSerializer.Deserialize<string?>(ref reader, options)!;',
        '                        break;',
      ].join('\n'),
    );
    expect(cs).toContain(
      [
        '                    default:',
        '                        entries[name] = JsonSerializer.Deserialize<string>(ref reader, options)!;',
      ].join('\n'),
    );
  });
});

describe('dotnet catch-all map field: a property that the document names additionalProperties', () => {
  it('is a normal property with that wire key, and the class gets no catch-all code', () => {
    for (const name of ['VaultDeclared', 'VaultBoth']) {
      const cs = content(`Entities/${name}.cs`);
      expect(cs).toContain(
        [
          '        [JsonProperty("additionalProperties")]',
          '        [STJS.JsonPropertyName("additionalProperties")]',
          '        public Dictionary<string, string>? AdditionalProperties { get; set; }',
        ].join('\n'),
      );
      expect(cs).not.toContain('JsonConverter');
      expect(cs).not.toContain('JsonExtensionData');
      expect(cs).not.toContain('[JsonIgnore]');
    }
    // Converters only for the model that holds a catch-all map.
    expect(files.map((f) => f.path).filter((p) => p.startsWith('Client/Utilities/'))).toEqual([
      'Client/Utilities/VaultTagBoxAdditionalPropertiesConverter.cs',
      'Client/Utilities/VaultTagBoxAdditionalPropertiesStjConverter.cs',
    ]);
  });

  it('keeps its wire key in the fixtures and gets no catch-all assertion in the test', () => {
    const modelMap = new Map(models.map((m) => [m.name, m]));
    const enumMap = new Map(spec.enums.map((e) => [e.name, e]));
    for (const model of [declared, both]) {
      expect(generateModelFixture(model, modelMap, enumMap)).toEqual({
        id: '01234',
        additionalProperties: { key: 'test_value' },
      });
    }
    const fixtures = generateFixtures(spec, ctx);
    const nulls = fixtures.find((f) => f.path === 'testdata/vault_declared_nulls.json')!;
    expect(JSON.parse(nulls.content)).toEqual({ id: '01234', additionalProperties: null });
    const test = generateTests(spec, ctx).find((f) => f.path === 'Tests/VaultServiceTest.cs')!.content;
    expect(test).toContain('Assert.NotNull(result);');
    expect(test).not.toContain('result.AdditionalProperties');
    expect(test).not.toContain('stjModel');
  });
});
