import { describe, it, expect } from 'vitest';
import type { Field, Model, Service, TypeRef } from '@workos/oagen';
import { generateModels } from '../../src/elixir/models.js';
import { generateTests } from '../../src/elixir/tests.js';
import { roundTripSample } from '../../src/elixir/fixtures.js';
import { makeSpec, makeCtx, makeOp } from './helpers.js';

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
    { name: 'ready', type: { kind: 'primitive', type: 'boolean' }, required: true },
  ],
};
const keyMap: Model = {
  name: 'VaultKeyMetadataResponse',
  description: 'The keys found for the key context, keyed by key ID.',
  fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
};
const mixed: Model = {
  name: 'VaultLabels',
  fields: [{ name: 'name', type: str, required: true }, { name: 'label', type: str, required: false }, catchAll(str)],
};
// A named field claims `key`, and the map's values are nullable models.
const claimed: Model = {
  name: 'VaultKeysByName',
  fields: [
    { name: 'key', type: str, required: true },
    catchAll({ kind: 'nullable', inner: { kind: 'model', name: 'VaultKey' } }),
  ],
};
const models = [vaultKey, keyMap, mixed, claimed];

const services: Service[] = [
  {
    name: 'Vault',
    operations: [
      makeOp({
        name: 'keyMetadata',
        httpMethod: 'put',
        path: '/vault/v1/keys/metadata',
        response: { kind: 'model', name: 'VaultKeyMetadataResponse' },
      }),
      makeOp({ name: 'getLabels', path: '/vault/v1/labels', response: { kind: 'model', name: 'VaultLabels' } }),
      makeOp({
        name: 'keysByName',
        path: '/vault/v1/keys_by_name',
        response: { kind: 'model', name: 'VaultKeysByName' },
      }),
    ],
  },
];
const spec = makeSpec({ models, services });
const ctx = makeCtx(spec);

const moduleFile = (name: string): string =>
  generateModels(models, ctx).find((f) => f.path === `lib/acme/${name}.ex`)!.content;

describe('elixir/models: catch-all map field', () => {
  it('reads every key of a map-only model into the map and writes the entries at the top level', () => {
    const ex = moduleFile('vault_key_metadata_response');
    // The struct key and its type stay as they were.
    expect(ex).toContain('  defstruct [\n    :additional_properties\n  ]');
    expect(ex).toContain('          additional_properties: %{optional(String.t()) => Acme.VaultKey.t()} | nil');
    expect(ex).toContain(
      [
        '  def from_map(map) when is_map(map) do',
        '    %__MODULE__{',
        '      additional_properties: Acme.Cast.map_values(map, fn value -> Acme.Cast.nested(value, &Acme.VaultKey.from_map/1) end)',
        '    }',
        '  end',
      ].join('\n'),
    );
    expect(ex).toContain(
      [
        '  def to_map(%__MODULE__{} = struct) do',
        '    Acme.Cast.map_values(struct.additional_properties || %{}, fn value -> Acme.Cast.dump_struct(value, &Acme.VaultKey.to_map/1) end)',
        '  end',
      ].join('\n'),
    );
    // The catch-all is no wire key.
    expect(ex).not.toContain('"additionalProperties"');
  });

  it('keeps the named fields out of the map and lets them win their own keys', () => {
    const ex = moduleFile('vault_labels');
    expect(ex).toContain(
      [
        '    %__MODULE__{',
        '      name: map["name"],',
        '      label: map["label"],',
        '      additional_properties: Map.drop(map, ["name", "label"])',
        '    }',
      ].join('\n'),
    );
    // `Map.merge/2` keeps the second map's value for a key both hold.
    expect(ex).toContain(
      [
        '  def to_map(%__MODULE__{} = struct) do',
        '    Map.merge(',
        '      struct.additional_properties || %{},',
        '      Acme.Cast.drop_nils(%{',
        '        "name" => struct.name,',
        '        "label" => struct.label',
        '      })',
        '    )',
        '  end',
      ].join('\n'),
    );
    expect(ex).not.toContain('"additionalProperties"');
  });

  it('casts the values of the map beside named fields, leniently', () => {
    const ex = moduleFile('vault_keys_by_name');
    expect(ex).toContain(
      '      additional_properties: Acme.Cast.map_values(Map.drop(map, ["key"]), fn value -> Acme.Cast.nested(value, &Acme.VaultKey.from_map/1) end)',
    );
    expect(ex).toContain(
      [
        '    Map.merge(',
        '      Acme.Cast.map_values(struct.additional_properties || %{}, fn value -> Acme.Cast.dump_struct(value, &Acme.VaultKey.to_map/1) end),',
        '      Acme.Cast.drop_nils(%{',
        '        "key" => struct.key',
        '      })',
        '    )',
      ].join('\n'),
    );
  });

  it('keeps a real property of the same name as a wire key and drops the catch-all it shadows', () => {
    // A spec can declare a property named `additional_properties` beside the keyword.
    const shadowed: Model = {
      name: 'Shadowed',
      fields: [{ name: 'additional_properties', type: { kind: 'map', valueType: str }, required: true }, catchAll(str)],
    };
    const ex = generateModels([shadowed], ctx)[0].content;
    expect(ex).toContain('      additional_properties: map["additional_properties"]\n');
    expect(ex).toContain('      "additional_properties" => struct.additional_properties\n');
    expect(ex).not.toContain('Map.drop');
    expect(ex).not.toContain('Map.merge');
    expect(roundTripSample(shadowed, new Map([['Shadowed', shadowed]]), new Map())).toEqual({
      additional_properties: {},
    });
  });

  it('leaves a model with no catch-all as it was', () => {
    const ex = moduleFile('vault_key');
    expect(ex).toContain(
      [
        '  def to_map(%__MODULE__{} = struct) do',
        '    Acme.Cast.drop_nils(%{',
        '      "id" => struct.id,',
        '      "ready" => struct.ready',
        '    })',
        '  end',
      ].join('\n'),
    );
    expect(ex).not.toContain('Map.merge');
    expect(ex).not.toContain('Map.drop');
  });
});

describe('elixir/fixtures: catch-all map field', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const enumMap = new Map();

  it('writes the sample entry at the top level, under a key no named field claims', () => {
    expect(roundTripSample(keyMap, modelMap, enumMap)).toEqual({ key: { id: 'id', ready: true } });
    expect(roundTripSample(mixed, modelMap, enumMap)).toEqual({ name: 'name', label: 'label', key: 'value' });
    expect(roundTripSample(claimed, modelMap, enumMap)).toEqual({ key: 'key', extra_key: { id: 'id', ready: true } });
  });
});

describe('elixir/tests: catch-all map field', () => {
  const files = generateTests(spec, ctx);
  const content = (path: string): string => files.find((f) => f.path === path)!.content;

  it('writes the response fixtures in the wire shape', () => {
    expect(JSON.parse(content('test/support/fixtures/vault/key_metadata.json'))).toEqual({
      key: { id: 'id', ready: true },
    });
    expect(JSON.parse(content('test/support/fixtures/vault/get_labels.json'))).toEqual({
      name: 'name',
      label: 'label',
      key: 'value',
    });
    expect(JSON.parse(content('test/support/fixtures/vault/keys_by_name.json'))).toEqual({
      key: 'key',
      extra_key: { id: 'id', ready: true },
    });
  });

  it('matches the fixture entry inside the catch-all map of the returned struct', () => {
    const tests = content('test/acme/vault_test.exs');
    // A model value is matched as the struct it is cast to.
    expect(tests).toContain(
      'assert {:ok, %Acme.VaultKeyMetadataResponse{additional_properties: %{"key" => %Acme.VaultKey{}}}} = Acme.Vault.key_metadata(client)',
    );
    // A scalar value is matched by its literal, beside the named fields.
    expect(tests).toContain(
      'assert {:ok, %Acme.VaultLabels{name: "name", label: "label", additional_properties: %{"key" => "value"}}} = Acme.Vault.get_labels(client)',
    );
    expect(tests).toContain(
      'assert {:ok, %Acme.VaultKeysByName{key: "key", additional_properties: %{"extra_key" => %Acme.VaultKey{}}}} = Acme.Vault.keys_by_name(client)',
    );
  });

  it('round-trips a non-empty catch-all between the wire map and the struct', () => {
    const roundTrip = content('test/acme/vault_round_trip_test.exs');
    expect(roundTrip).toContain(
      [
        '  test "VaultKeyMetadataResponse round-trips between wire and struct" do',
        '    data = %{"key" => %{"id" => "id", "ready" => true}}',
        '',
        '    assert %{"key" => _} = Acme.VaultKeyMetadataResponse.from_map(data).additional_properties',
        '',
        '    serialized = data |> Acme.VaultKeyMetadataResponse.from_map() |> Acme.VaultKeyMetadataResponse.to_map()',
        '    assert serialized == data',
      ].join('\n'),
    );
    expect(roundTrip).toContain(
      [
        '    data = %{"name" => "name", "label" => "label", "key" => "value"}',
        '',
        '    assert %{"key" => _} = Acme.VaultLabels.from_map(data).additional_properties',
      ].join('\n'),
    );
    expect(roundTrip).not.toContain('"additionalProperties"');
  });
});
