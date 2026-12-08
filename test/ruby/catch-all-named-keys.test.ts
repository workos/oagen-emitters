import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { spawnSync } from 'node:child_process';
import { generateModels } from '../../src/ruby/models.js';
import { generateTests } from '../../src/ruby/tests.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

/**
 * An entry of the catch-all map never takes the wire key of a named field:
 * not when the named field is set, and not when it is nil. The generated
 * `to_h` holds that rule itself; it does not rely on what the hand-maintained
 * HashProvider writes for a nil field. The written object thus has no key
 * twice, and no key that reads back into another member.
 */

const hasRuby = spawnSync('ruby', ['--version'], { timeout: 5000 }).status === 0;

const str: TypeRef = { kind: 'primitive', type: 'string' };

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
  fields: [{ name: 'name', type: str, required: true }, { name: 'label', type: str, required: false }, catchAll(str)],
};
// A wire name that is no identifier is a String key in HASH_ATTRS, not a Symbol.
const odd: Model = {
  name: 'VaultOdd',
  fields: [
    { name: 'odd-key', type: str, required: false },
    { name: 'plain', type: str, required: false },
    catchAll(str),
  ],
};
const declared: Model = { name: 'VaultDeclared', fields: [{ name: 'id', type: str, required: true }, declaredMap] };
// The property and the keyword in one schema: the class keeps one accessor per name, the first.
const both: Model = {
  name: 'VaultBoth',
  fields: [{ name: 'id', type: str, required: true }, declaredMap, catchAll(str)],
};
const models = [tagBox, odd, declared, both];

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
    operations: models.map((m) => op(`get${m.name}`, `/vault/v1/${m.name}`, m.name)),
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
 * A stand-in for the hand-maintained runtime of the Ruby SDK
 * (`lib/workos/hash_provider.rb` and `lib/workos/types/base_model.rb`).
 * `to_h` writes each HASH_ATTRS key, also for a nil value, as the SDK does.
 * With `COMPACT=1` it leaves a nil value out: the generated `to_h` must hold
 * the rule for that runtime too.
 */
const RUNTIME = `
require "json"
module WorkOS
  module HashProvider
    def to_h
      self.class::HASH_ATTRS.each_with_object({}) do |(raw_key, attr_name), hash|
        value = serialize_field(instance_variable_get(:"@#{attr_name}"))
        hash[raw_key] = value unless value.nil? && ENV["COMPACT"] == "1"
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

describe('ruby catch-all map field: an entry never takes the key of a named field', () => {
  it('takes the named keys out of the entries in `to_h`, as `initialize` does', () => {
    const rb = content('vault_tag_box');
    expect(rb).toContain('      @additional_properties = hash.except(:name, :label).transform_keys(&:to_s)');
    expect(rb).toContain(
      [
        '    def to_h',
        '      hash = super',
        '      entries = hash.delete(:additionalProperties) || {}',
        '      entries.transform_keys(&:to_sym).except(:name, :label).merge(hash)',
        '    end',
      ].join('\n'),
    );
  });

  it('names a wire key that is no identifier by its Symbol, though HASH_ATTRS holds a String', () => {
    const rb = content('vault_odd');
    expect(rb).toContain('      "odd-key" => :odd_key,');
    expect(rb).toContain('      @additional_properties = hash.except(:"odd-key", :plain).transform_keys(&:to_s)');
    expect(rb).toContain('      entries.transform_keys(&:to_sym).except(:"odd-key", :plain).merge(hash)');
  });

  const program = `${RUNTIME}
${files.map((f) => f.content).join('\n')}
def keys_once?(model)
  model.to_h.keys.map(&:to_s).tally.values.all? { |count| count == 1 }
end
absent = WorkOS::VaultTagBox.new({name: "n"})
absent.additional_properties = {"label" => "hijack", :label => "hijack", "name" => "hijack", "ok" => "v"}
set = WorkOS::VaultTagBox.new({name: "n", label: "set"})
set.additional_properties = {"label" => "hijack", "name" => "hijack", "ok" => "v"}
again = WorkOS::VaultTagBox.new(set.to_json)
cased = WorkOS::VaultTagBox.new('{"name":"n","Name":"entry","LABEL":"entry"}')
odd = WorkOS::VaultOdd.new({})
odd.additional_properties = {"odd-key" => "hijack", "plain" => "hijack", "ok" => "v"}
odd_read = WorkOS::VaultOdd.new('{"odd-key":"named","other":"entry"}')
declared = WorkOS::VaultDeclared.new('{"id":"x","additionalProperties":{"a":"1"},"other":"dropped"}')
puts JSON.generate({
  absent: JSON.parse(absent.to_json),
  absent_keys_once: keys_once?(absent),
  set: JSON.parse(set.to_json),
  again: [again.name, again.label, again.additional_properties],
  round_trip: JSON.parse(again.to_json),
  cased: [cased.name, cased.label, cased.additional_properties],
  odd: JSON.parse(odd.to_json),
  odd_keys_once: keys_once?(odd),
  odd_read: [odd_read.odd_key, odd_read.additional_properties],
  declared: JSON.parse(declared.to_json),
  declared_has_own_to_h: WorkOS::VaultDeclared.instance_methods(false).include?(:to_h)
})
`;
  const run = (env: Record<string, string>) =>
    spawnSync('ruby', [], { input: program, encoding: 'utf8', timeout: 15000, env: { ...process.env, ...env } });

  it.skipIf(!hasRuby)('writes no entry under a named key, set or nil, and reads each key into one member', () => {
    const result = run({});
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout);
    // The named field is nil: its key holds null, and the entry with that key is not written.
    expect(out.absent).toEqual({ name: 'n', label: null, ok: 'v' });
    expect(out.absent_keys_once).toBe(true);
    // A normal entry is still written, beside the named values.
    expect(out.set).toEqual({ name: 'n', label: 'set', ok: 'v' });
    // Each key reads back into the member that wrote it, and the round trip is equal.
    expect(out.again).toEqual(['n', 'set', { ok: 'v' }]);
    expect(out.round_trip).toEqual(out.set);
    // A key that differs from a named key by case is an entry.
    expect(out.cased).toEqual(['n', null, { Name: 'entry', LABEL: 'entry' }]);
    // A String key of HASH_ATTRS does not come a second time as a Symbol.
    expect(out.odd).toEqual({ 'odd-key': null, plain: null, ok: 'v' });
    expect(out.odd_keys_once).toBe(true);
    expect(out.odd_read).toEqual(['named', { other: 'entry' }]);
    // A declared property keeps its wire key; the class has no `to_h` of its own.
    expect(out.declared).toEqual({ id: 'x', additionalProperties: { a: '1' } });
    expect(out.declared_has_own_to_h).toBe(false);
  });

  it.skipIf(!hasRuby)('holds the rule when the runtime leaves a nil field out', () => {
    const result = run({ COMPACT: '1' });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout);
    // No `label` key from the named field, and none from the entry.
    expect(out.absent).toEqual({ name: 'n', ok: 'v' });
    expect(out.odd).toEqual({ ok: 'v' });
    expect(out.set).toEqual({ name: 'n', label: 'set', ok: 'v' });
  });
});

describe('ruby catch-all map field: a property that the document names additionalProperties', () => {
  it('is a normal attribute with that wire key, and the class gets no catch-all code', () => {
    for (const file of ['vault_declared', 'vault_both']) {
      const rb = content(file);
      expect(rb).toContain('      additionalProperties: :additional_properties');
      expect(rb).toContain('      @additional_properties = hash[:additionalProperties] || {}');
      expect(rb).not.toContain('def to_h');
      expect(rb).not.toContain('.except(');
    }
  });

  it('keeps its wire key in the round-trip fixture and gets no catch-all assertion', () => {
    const roundTrip = generateTests(spec, ctx).find(
      (f) => f.path === 'test/workos/test_vault_model_round_trip.rb',
    )!.content;
    const method = (name: string) =>
      roundTrip.slice(roundTrip.indexOf(`  def test_${name}_round_trip`)).split('\n  end\n')[0];
    for (const name of ['vault_declared', 'vault_both']) {
      const test = method(name);
      expect(test).toContain('    "id" => "stub",\n    "additionalProperties" => {},\n    }');
      expect(test).not.toContain('model.additional_properties');
      expect(test).not.toContain('refute json.key?');
    }
  });
});
