import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { spawnSync } from 'node:child_process';
import { generateModels } from '../../src/ruby/models.js';
import { generateRbiFiles } from '../../src/ruby/rbi.js';
import { generateTests } from '../../src/ruby/tests.js';

const hasRuby = spawnSync('ruby', ['--version'], { timeout: 5000 }).status === 0;

const str: TypeRef = { kind: 'primitive', type: 'string' };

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
    { name: 'name', type: str, required: true },
    { name: 'key', type: str, required: false },
    catchAll({ kind: 'model', name: 'VaultKey' }),
  ],
};
const labels: Model = { name: 'VaultLabels', fields: [{ name: 'name', type: str, required: false }, catchAll(str)] };
const models = [vaultKey, keyMap, keyBox, labels];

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
      op('getLabels', '/vault/v1/labels', 'VaultLabels'),
    ],
  },
];

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services,
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

const files = generateModels(models, ctx);
const content = (file: string) => files.find((f) => f.path.endsWith(`/${file}.rb`))!.content;

/**
 * A stand-in for the hand-maintained runtime of the Ruby SDK that the
 * generated models build on (`lib/workos/hash_provider.rb` and
 * `lib/workos/types/base_model.rb`): `to_h` writes each HASH_ATTRS key.
 */
const RUNTIME = `
require "json"
module WorkOS
  module HashProvider
    def to_h
      self.class::HASH_ATTRS.each_with_object({}) do |(raw_key, attr_name), hash|
        hash[raw_key] = serialize_field(instance_variable_get(:"@#{attr_name}"))
      end
    end

    def to_json(*args)
      to_h.to_json(*args)
    end

    private

    def serialize_field(value)
      case value
      when nil then nil
      when Array then value.map { |item| serialize_field(item) }
      when Hash then value.each_with_object({}) { |(key, item), hash| hash[key] = serialize_field(item) }
      else (value.respond_to?(:to_h) && !value.is_a?(Hash)) ? value.to_h : value
      end
    end
  end

  module Types
    class BaseModel
      include HashProvider

      def self.normalize(json)
        hash = json.is_a?(Hash) ? json : JSON.parse(json, symbolize_names: true)
        hash.transform_keys(&:to_sym)
      end
    end
  end
end
`;

describe('ruby catch-all map field: models', () => {
  it('reads the entries of a map-only model from the top level, each value as a model', () => {
    const rb = content('vault_key_metadata_response');
    // The accessor and the HASH_ATTRS line stay; `inspect` reads HASH_ATTRS.
    expect(rb).toContain('      additionalProperties: :additional_properties');
    expect(rb).toContain('    attr_accessor :additional_properties');
    expect(rb).toContain(
      '      @additional_properties = hash.to_h { |key, value| [key.to_s, value ? WorkOS::VaultKey.new(value) : nil] }',
    );
    expect(rb).not.toContain('hash[:additionalProperties]');
  });

  it('writes the entries at the top level, where a named field wins its own key', () => {
    const rb = content('vault_key_metadata_response');
    expect(rb).toContain(
      [
        '    def to_h',
        '      hash = super',
        '      entries = hash.delete(:additionalProperties) || {}',
        '      entries.transform_keys(&:to_sym).merge(hash)',
        '    end',
      ].join('\n'),
    );
  });

  it('keeps the named fields out of the entries', () => {
    const rb = content('vault_key_box');
    expect(rb).toContain('      @name = hash[:name]');
    expect(rb).toContain(
      '      @additional_properties = hash.except(:name, :key).to_h { |key, value| [key.to_s, value ? WorkOS::VaultKey.new(value) : nil] }',
    );
    // A value that needs no conversion keeps its key change only.
    expect(content('vault_labels')).toContain(
      '      @additional_properties = hash.except(:name).transform_keys(&:to_s)',
    );
  });

  it('leaves a model with no catch-all as it was, and the type signatures as they were', () => {
    expect(content('vault_key')).not.toContain('def to_h');
    const rbi = generateRbiFiles(spec, ctx).find((f) => f.path === 'rbi/workos/vault_key_metadata_response.rbi')!;
    expect(rbi.content).toContain('sig { returns(T.nilable(T::Hash[String, WorkOS::VaultKey])) }');
    expect(rbi.content).toContain('def additional_properties; end');
  });

  it.skipIf(!hasRuby)('round-trips the entries at the top level in Ruby', () => {
    const program = `${RUNTIME}
${files.map((f) => f.content).join('\n')}
map = WorkOS::VaultKeyMetadataResponse.new('{"key_1":{"id":"k1","ready":true},"additionalProperties":{"id":"k2","ready":false}}')
box = WorkOS::VaultKeyBox.new('{"name":"n","key":"named","extra_key":{"id":"k1","ready":true}}')
collide = WorkOS::VaultKeyBox.new({name: "n"})
collide.additional_properties["name"] = WorkOS::VaultKey.new({id: "c", ready: true})
collide.additional_properties["ok"] = WorkOS::VaultKey.new({id: "k", ready: true})
puts JSON.generate({
  map_classes: map.additional_properties.transform_values { |value| value.class.name },
  map: JSON.parse(map.to_json),
  map_from_hash: JSON.parse(WorkOS::VaultKeyMetadataResponse.new(map.to_h).to_json),
  box_named: [box.name, box.key],
  box_keys: box.additional_properties.keys,
  box: JSON.parse(box.to_json),
  collide: JSON.parse(collide.to_json),
  labels: JSON.parse(WorkOS::VaultLabels.new('{"name":"n","a":"1"}').to_json),
  empty: WorkOS::VaultKeyMetadataResponse.new("{}").to_h
})
`;
    const run = spawnSync('ruby', [], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout);
    // String keys, as the type signature says, and a model for each value.
    expect(out.map_classes).toEqual({ key_1: 'WorkOS::VaultKey', additionalProperties: 'WorkOS::VaultKey' });
    expect(out.map).toEqual({ key_1: { id: 'k1', ready: true }, additionalProperties: { id: 'k2', ready: false } });
    expect(out.map_from_hash).toEqual(out.map);
    expect(out.box_named).toEqual(['n', 'named']);
    expect(out.box_keys).toEqual(['extra_key']);
    expect(out.box).toEqual({ name: 'n', key: 'named', extra_key: { id: 'k1', ready: true } });
    // A named field wins its own key.
    expect(out.collide).toEqual({ name: 'n', key: null, ok: { id: 'k', ready: true } });
    expect(out.labels).toEqual({ name: 'n', a: '1' });
    expect(out.empty).toEqual({});
  });
});

describe('ruby catch-all map field: round-trip tests', () => {
  const tests = generateTests(spec, ctx);
  const roundTrip = tests.find((f) => f.path === 'test/workos/test_vault_model_round_trip.rb')!.content;
  const method = (name: string) =>
    roundTrip.slice(roundTrip.indexOf(`  def test_${name}_round_trip`)).split('\n  end\n')[0];

  it('puts the sample entry of a map-only model at the top level of the fixture', () => {
    const test = method('vault_key_metadata_response');
    expect(test).toContain('    fixture = {\n    "key" => {},\n    }');
    expect(test).not.toContain('"additionalProperties" =>');
    expect(test).toContain('    assert_equal ["key"], model.additional_properties.keys');
    expect(test).toContain('    assert_kind_of WorkOS::VaultKey, model.additional_properties["key"]');
    expect(test).toContain('    refute json.key?(:additionalProperties), ');
    expect(test).toContain('    assert_equal json, WorkOS::VaultKeyMetadataResponse.new(json).to_h');
  });

  it('moves the sample entry off a key that a named field claims', () => {
    const test = method('vault_key_box');
    expect(test).toContain('    "name" => "stub",\n    "key" => "stub",\n    "extra_key" => {},');
    expect(test).toContain('    assert_equal ["extra_key"], model.additional_properties.keys');
    // A scalar value has no class to assert.
    expect(method('vault_labels')).not.toContain('assert_kind_of WorkOS::');
    expect(method('vault_labels')).toContain('    assert_equal ["key"], model.additional_properties.keys');
  });

  it.skipIf(!hasRuby)('passes in Ruby against the generated models', () => {
    const program = `${RUNTIME}
require "minitest/autorun"
${files.map((f) => f.content).join('\n')}
${roundTrip.replace("require 'test_helper'", '')}
`;
    const run = spawnSync('ruby', [], { input: program, encoding: 'utf8', timeout: 30000 });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toMatch(/4 runs, \d+ assertions, 0 failures, 0 errors, 0 skips/);
  });
});
