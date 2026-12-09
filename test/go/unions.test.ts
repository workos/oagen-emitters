import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ApiSpec, EmitterContext, Model, TypeRef, UnionType } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { goEmitter } from '../../src/index.js';
import {
  emittableModelPredicate,
  hasUnionWrapper,
  isWrappableDiscriminatedUnion,
  prepareGoUnions,
  unionWrapperName,
} from '../../src/go/unions.js';
import { mapTypeRef } from '../../src/go/type-map.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

/**
 * A `value` field whose type differs per variant (`boolean | string | number`,
 * keyed on `value_type`). The flat-superset flatten cannot represent this — it
 * throws — so it is the shape that forces a real wrapper.
 */
function flagValueUnion(): UnionType {
  return {
    kind: 'union',
    compositionKind: 'oneOf',
    discriminator: {
      property: 'value_type',
      mapping: { boolean: 'FlagValue', string: 'StringFlagValue', number: 'NumberFlagValue' },
    },
    variants: [
      { kind: 'model', name: 'FlagValue' },
      { kind: 'model', name: 'StringFlagValue' },
      { kind: 'model', name: 'NumberFlagValue' },
    ],
  };
}

/** A discriminated oneOf with exactly one member. */
function singleMemberUnion(): UnionType {
  return {
    kind: 'union',
    compositionKind: 'oneOf',
    discriminator: { property: 'type', mapping: { organization: 'SettingTarget' } },
    variants: [{ kind: 'model', name: 'SettingTarget' }],
  };
}

function variantModels(): Model[] {
  return [
    {
      name: 'FlagValue',
      fields: [
        { name: 'value_type', type: { kind: 'literal', value: 'boolean' }, required: true },
        { name: 'value', type: { kind: 'primitive', type: 'boolean' }, required: true },
      ],
    },
    {
      name: 'StringFlagValue',
      fields: [
        { name: 'value_type', type: { kind: 'literal', value: 'string' }, required: true },
        { name: 'value', type: { kind: 'primitive', type: 'string' }, required: true },
      ],
    },
    {
      name: 'NumberFlagValue',
      fields: [
        { name: 'value_type', type: { kind: 'literal', value: 'number' }, required: true },
        { name: 'value', type: { kind: 'primitive', type: 'number' }, required: true },
      ],
    },
    {
      name: 'SettingTarget',
      fields: [
        { name: 'type', type: { kind: 'literal', value: 'organization' }, required: true },
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
      ],
    },
  ];
}

function modelsWith(fieldType: TypeRef, extra: Model[] = variantModels()): Model[] {
  return [{ name: 'FeatureFlag', fields: [{ name: 'value', type: fieldType, required: true }] }, ...extra];
}

function contextFor(models: Model[], overrides: Partial<EmitterContext> = {}): EmitterContext {
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services: [],
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec, ...overrides };
}

/** Run the emitter end to end and return the generated files by path. */
function emit(models: Model[], overrides: Partial<EmitterContext> = {}): Map<string, string> {
  const ctx = contextFor(models, overrides);
  return new Map(goEmitter.generateModels(models, ctx).map((f) => [f.path, f.content]));
}

/** Prime the per-run registry the way the emitter does, then return the names. */
function prime(models: Model[]): string[] {
  const ctx = contextFor(models);
  return prepareGoUnions(models, ctx.spec.enums, emittableModelPredicate(models, ctx)).map((u) => u.name);
}

describe('go/unions — wrappable detection', () => {
  it('accepts a discriminated oneOf of named variants', () => {
    expect(isWrappableDiscriminatedUnion(flagValueUnion())).toBe(true);
    prime(modelsWith(flagValueUnion()));
    expect(unionWrapperName(flagValueUnion())).toBe('FlagValueUnion');
  });

  it('accepts a single-member discriminated oneOf', () => {
    expect(isWrappableDiscriminatedUnion(singleMemberUnion())).toBe(true);
    prime(modelsWith(singleMemberUnion()));
    expect(unionWrapperName(singleMemberUnion())).toBe('SettingTargetUnion');
  });

  it('rejects a union with no discriminator', () => {
    const union: UnionType = {
      kind: 'union',
      compositionKind: 'oneOf',
      variants: [
        { kind: 'primitive', type: 'string' },
        { kind: 'primitive', type: 'boolean' },
      ],
    };
    expect(isWrappableDiscriminatedUnion(union)).toBe(false);
    expect(unionWrapperName(union)).toBeNull();
    expect(hasUnionWrapper(union)).toBe(false);
  });

  it('reports hasUnionWrapper only for unions this run actually wrapped', () => {
    // This is the flatten opt-out: a union that shape-qualifies but got no
    // wrapper must still be flattened, or its later-variant fields vanish.
    prime([]);
    expect(isWrappableDiscriminatedUnion(flagValueUnion())).toBe(true);
    expect(hasUnionWrapper(flagValueUnion())).toBe(false);

    prime(modelsWith(flagValueUnion()));
    expect(hasUnionWrapper(flagValueUnion())).toBe(true);
  });

  it('rejects an allOf composition', () => {
    const union = { ...flagValueUnion(), compositionKind: 'allOf' as const };
    expect(isWrappableDiscriminatedUnion(union)).toBe(false);
  });

  it('rejects a discriminator with an empty mapping', () => {
    const union: UnionType = { ...flagValueUnion(), discriminator: { property: 'value_type', mapping: {} } };
    expect(isWrappableDiscriminatedUnion(union)).toBe(false);
  });

  it('rejects a union whose variants are not all named models', () => {
    const union: UnionType = {
      ...flagValueUnion(),
      variants: [
        { kind: 'model', name: 'FlagValue' },
        { kind: 'primitive', type: 'string' },
      ],
    };
    expect(isWrappableDiscriminatedUnion(union)).toBe(false);
  });
});

describe('go/type-map — union references', () => {
  it('points a discriminated-union field at the wrapper', () => {
    prime(modelsWith(flagValueUnion()));
    expect(mapTypeRef(flagValueUnion())).toBe('*FlagValueUnion');
  });

  it('points a single-member discriminated union at the wrapper too', () => {
    // Not collapsed to the lone variant: adding a second member later must be
    // additive rather than a type replacement.
    prime(modelsWith(singleMemberUnion()));
    expect(mapTypeRef(singleMemberUnion())).toBe('*SettingTargetUnion');
  });

  it('leaves a non-discriminated heterogeneous union as interface{}', () => {
    const union: UnionType = {
      kind: 'union',
      compositionKind: 'oneOf',
      variants: [
        { kind: 'primitive', type: 'string' },
        { kind: 'primitive', type: 'boolean' },
      ],
    };
    expect(mapTypeRef(union)).toBe('interface{}');
  });

  it('falls back to the first model variant when the mapping is empty', () => {
    const union: UnionType = { ...flagValueUnion(), discriminator: { property: 'value_type', mapping: {} } };
    prime(modelsWith(union));
    expect(mapTypeRef(union)).toBe('*FlagValue');
  });

  it('falls back to the first model variant when no wrapper was generated', () => {
    // An emitter entry point that runs without prepareGoUnions must not name a
    // wrapper type that was never written to unions.go.
    prime([]);
    expect(mapTypeRef(flagValueUnion())).toBe('*FlagValue');
  });
});

describe('go/unions — emitted wrapper', () => {
  it('emits a wrapper instead of throwing when a shared field conflicts across variants', () => {
    // `value` is boolean | string | number — the flat-superset flatten rejects
    // this outright, so reaching a wrapper at all is the regression guard.
    const files = emit(modelsWith(flagValueUnion()));
    expect(files.has('unions.go')).toBe(true);
    expect(files.get('models.go')).toContain('Value *FlagValueUnion `json:"value"`');
  });

  it('gives every variant its own typed field', () => {
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).toContain('type FlagValueUnion struct {');
    expect(go).toContain('ValueType FlagValueUnionValueType `json:"value_type"`');
    expect(go).toContain('Boolean *FlagValue `json:"-"`');
    expect(go).toContain('String *StringFlagValue `json:"-"`');
    expect(go).toContain('Number *NumberFlagValue `json:"-"`');
  });

  it('emits discriminator constants for every mapped value', () => {
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).toContain('type FlagValueUnionValueType string');
    expect(go).toContain('FlagValueUnionValueTypeBoolean FlagValueUnionValueType = "boolean"');
    expect(go).toContain('FlagValueUnionValueTypeString FlagValueUnionValueType = "string"');
    expect(go).toContain('FlagValueUnionValueTypeNumber FlagValueUnionValueType = "number"');
  });

  it('emits a typed accessor per variant', () => {
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).toContain('func (u *FlagValueUnion) AsBoolean() (*FlagValue, bool) {');
    expect(go).toContain('func (u *FlagValueUnion) AsString() (*StringFlagValue, bool) {');
    expect(go).toContain('func (u *FlagValueUnion) AsNumber() (*NumberFlagValue, bool) {');
  });

  it('makes every accessor safe on a nil union', () => {
    // A union field is a pointer: it is nil when the API omits the field or
    // the caller holds a zero value. A value receiver panics there.
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).not.toMatch(/func \(u FlagValueUnion\) As/);
    expect(go).toContain(
      [
        'func (u *FlagValueUnion) AsString() (*StringFlagValue, bool) {',
        '\tif u == nil {',
        '\t\treturn nil, false',
        '\t}',
        '\treturn u.String, u.String != nil',
        '}',
      ].join('\n'),
    );
  });

  it('dispatches UnmarshalJSON on the discriminator', () => {
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).toContain('func (u *FlagValueUnion) UnmarshalJSON(data []byte) error {');
    expect(go).toContain('Value FlagValueUnionValueType `json:"value_type"`');
    expect(go).toContain('switch discriminator.Value {');
    // Each arm decodes into its own variant struct, so a string payload can
    // never be decoded into the boolean variant.
    expect(go).toContain('case FlagValueUnionValueTypeString:\n\t\tvar v StringFlagValue');
    expect(go).toContain('case FlagValueUnionValueTypeNumber:\n\t\tvar v NumberFlagValue');
  });

  it('keeps the raw payload only for an unrecognized discriminator', () => {
    // A retained copy of a known variant would be replayed as stale data after
    // the caller changes or clears the typed field.
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).toContain('\t*u = FlagValueUnion{ValueType: discriminator.Value}\n');
    expect(go).toContain('\tdefault:\n\t\tu.raw = append(json.RawMessage(nil), data...)\n\t}');
    expect(go.match(/u\.raw = /g)).toHaveLength(1);
  });

  it('emits a MarshalJSON that encodes the selected variant', () => {
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go).toContain('func (u FlagValueUnion) MarshalJSON() ([]byte, error) {');
    expect(go).toContain('return marshalUnionVariant(u.String, "value_type", string(FlagValueUnionValueTypeString))');
    // An unrecognized discriminator replays the original payload rather than
    // silently dropping it.
    expect(go).toContain('if len(u.raw) > 0 {');
  });

  it('encodes the variant that is set when the discriminator does not select it', () => {
    // `FlagValueUnion{String: &v}` has no discriminator. Without this fallback
    // it encodes as `null`, and a variant swapped in after a decode is ignored.
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    const fallback = [
      '\tif u.Boolean != nil {',
      '\t\treturn marshalUnionVariant(u.Boolean, "value_type", string(FlagValueUnionValueTypeBoolean))',
      '\t}',
      '\tif u.String != nil {',
      '\t\treturn marshalUnionVariant(u.String, "value_type", string(FlagValueUnionValueTypeString))',
      '\t}',
      '\tif u.Number != nil {',
      '\t\treturn marshalUnionVariant(u.Number, "value_type", string(FlagValueUnionValueTypeNumber))',
      '\t}',
    ].join('\n');
    expect(go).toContain(fallback);
    // The typed switch comes first, and the raw replay comes last.
    expect(go.indexOf('switch u.ValueType {')).toBeLessThan(go.indexOf(fallback));
    expect(go.indexOf(fallback)).toBeLessThan(go.indexOf('if len(u.raw) > 0 {'));
  });

  it('writes the discriminator of the variant it encodes', () => {
    // A variant struct holds its discriminator in a plain string field. A
    // caller who builds `FlagValueUnion{ValueType: ..., String: &StringFlagValue{Value: "hello"}}`
    // leaves that field empty, and the payload would decode to no variant.
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go.match(/^func marshalUnionVariant\(/gm)).toHaveLength(1);
    expect(go).toContain('\tfields[property] = discriminator\n\treturn json.Marshal(fields)\n}');
    // No path encodes a variant without it.
    expect(go).not.toMatch(/return json\.Marshal\(u\.\w+\)/);
  });

  it('imports encoding/json exactly once', () => {
    const go = emit(modelsWith(flagValueUnion())).get('unions.go')!;
    expect(go.match(/import "encoding\/json"/g)).toHaveLength(1);
    expect(go.startsWith('package workos\n')).toBe(true);
  });

  it('emits the wrapper shape for a single-member union', () => {
    const go = emit(modelsWith(singleMemberUnion())).get('unions.go')!;
    expect(go).toContain('type SettingTargetUnion struct {');
    expect(go).toContain('Organization *SettingTarget `json:"-"`');
    expect(go).toContain('SettingTargetUnionTypeOrganization SettingTargetUnionType = "organization"');
    expect(go).toContain('func (u *SettingTargetUnion) AsOrganization() (*SettingTarget, bool) {');
    expect(go).toContain('func (u *SettingTargetUnion) UnmarshalJSON(data []byte) error {');
  });

  it('still emits every variant model as its own struct', () => {
    const models = emit(modelsWith(flagValueUnion())).get('models.go')!;
    expect(models).toContain('type FlagValue struct {');
    expect(models).toContain('type StringFlagValue struct {');
    expect(models).toContain('type NumberFlagValue struct {');
    // The variant-specific field types survive — the whole point of the wrapper.
    expect(models).toContain('Value bool `json:"value"`');
    expect(models).toContain('Value string `json:"value"`');
    expect(models).toContain('Value float64 `json:"value"`');
  });

  it('emits no unions.go when the spec has no discriminated unions', () => {
    const files = emit([
      { name: 'Organization', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
    ]);
    expect(files.has('unions.go')).toBe(false);
    expect(files.has('models.go')).toBe(true);
  });
});

describe('go/unions — collection', () => {
  it('deduplicates a union referenced from several fields', () => {
    const models: Model[] = [
      { name: 'A', fields: [{ name: 'value', type: flagValueUnion(), required: true }] },
      { name: 'B', fields: [{ name: 'value', type: flagValueUnion(), required: true }] },
      ...variantModels(),
    ];
    expect(prime(models)).toEqual(['FlagValueUnion']);
  });

  it('finds unions nested in arrays and nullables', () => {
    const nested: TypeRef = { kind: 'array', items: { kind: 'nullable', inner: flagValueUnion() } };
    expect(prime(modelsWith(nested))).toEqual(['FlagValueUnion']);
  });

  it('drops an arm whose variant model will not be emitted', () => {
    const models = modelsWith(flagValueUnion()).filter((m) => m.name !== 'NumberFlagValue');
    const ctx = contextFor(models);
    const unions = prepareGoUnions(models, ctx.spec.enums, emittableModelPredicate(models, ctx));
    expect(unions[0].arms.map((a) => a.value)).toEqual(['boolean', 'string']);
  });

  it('ignores a mapping entry that is not one of the union variants', () => {
    const union: UnionType = {
      ...flagValueUnion(),
      discriminator: {
        property: 'value_type',
        mapping: { boolean: 'FlagValue', elsewhere: 'SomeUnrelatedModel' },
      },
    };
    const models = modelsWith(union);
    const ctx = contextFor(models);
    const unions = prepareGoUnions(models, ctx.spec.enums, emittableModelPredicate(models, ctx));
    expect(unions[0].arms.map((a) => a.goType)).toEqual(['FlagValue']);
  });

  it('wraps neither union when two distinct ones would claim the same name', () => {
    // The per-operation `Error400` shape: many unrelated unions whose leading
    // variant shares a name. Picking a winner would give the loser the wrong
    // variants, so both keep the first-variant collapse.
    const other: UnionType = {
      kind: 'union',
      compositionKind: 'oneOf',
      discriminator: { property: 'value_type', mapping: { boolean: 'FlagValue' } },
      variants: [{ kind: 'model', name: 'FlagValue' }],
    };
    const models: Model[] = [
      { name: 'A', fields: [{ name: 'value', type: flagValueUnion(), required: true }] },
      { name: 'B', fields: [{ name: 'value', type: other, required: true }] },
      ...variantModels(),
    ];
    expect(prime(models)).toEqual([]);
    expect(mapTypeRef(flagValueUnion())).toBe('*FlagValue');
  });

  it('skips a wrapper whose name collides with an existing model', () => {
    const models = [...modelsWith(flagValueUnion()), { name: 'FlagValueUnion', fields: [] }];
    expect(prime(models)).toEqual([]);
  });

  it('skips a wrapper whose discriminator type or constant collides with an existing model', () => {
    // Every package-level name the wrapper declares must be free, not only
    // the name of the struct.
    expect(prime([...modelsWith(flagValueUnion()), { name: 'FlagValueUnionValueType', fields: [] }])).toEqual([]);
    expect(prime([...modelsWith(flagValueUnion()), { name: 'FlagValueUnionValueTypeString', fields: [] }])).toEqual([]);
  });

  it('keeps an arm field clear of the methods and accessors of the wrapper', () => {
    // `marshal_json` would become a field `MarshalJSON` beside the method, and
    // `as_boolean` a field `AsBoolean` beside the accessor of `boolean`.
    const union: UnionType = {
      ...flagValueUnion(),
      discriminator: {
        property: 'value_type',
        mapping: { boolean: 'FlagValue', as_boolean: 'StringFlagValue', marshal_json: 'NumberFlagValue' },
      },
    };
    const models = modelsWith(union);
    const ctx = contextFor(models);
    const [wrapper] = prepareGoUnions(models, ctx.spec.enums, emittableModelPredicate(models, ctx));
    expect(wrapper.arms.map((a) => a.field)).toEqual(['Boolean', 'AsBoolean2', 'MarshalJSON2']);
    const go = emit(models).get('unions.go')!;
    expect(go).toContain('func (u *FlagValueUnion) AsBoolean() (*FlagValue, bool) {');
    expect(go).toContain('func (u *FlagValueUnion) AsAsBoolean2() (*StringFlagValue, bool) {');
    expect(go).toContain('MarshalJSON2 *NumberFlagValue `json:"-"`');
  });

  it('wraps no union whose discriminator has the name of a wrapper method', () => {
    const union: UnionType = {
      ...flagValueUnion(),
      discriminator: { property: 'marshal_json', mapping: flagValueUnion().discriminator!.mapping },
    };
    expect(prime(modelsWith(union))).toEqual([]);
  });

  it('drops an arm whose variant model models.go does not declare', () => {
    // A list envelope (`data` + `list_metadata`) that no operation returns by
    // name is replaced by the pagination iterator, so models.go skips it. An
    // arm that names it would refer to a type that does not exist.
    const envelope: Model = {
      name: 'NumberFlagValue',
      fields: [
        { name: 'value_type', type: { kind: 'literal', value: 'number' }, required: true },
        { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'FlagValue' } }, required: true },
        { name: 'list_metadata', type: { kind: 'model', name: 'ListMetadata' }, required: true },
      ],
    };
    const models = [
      ...modelsWith(flagValueUnion()).map((m) => (m.name === 'NumberFlagValue' ? envelope : m)),
      {
        name: 'ListMetadata',
        fields: [
          { name: 'before', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: true },
          { name: 'after', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: true },
        ],
      },
    ] as Model[];
    const files = emit(models);
    expect(files.get('models.go')).not.toContain('type NumberFlagValue struct');
    const go = files.get('unions.go')!;
    expect(go).not.toContain('NumberFlagValue');
    expect(go).toContain('String *StringFlagValue `json:"-"`');
  });

  it('ignores discriminated unions that are not on a model field', () => {
    // Operation-level error unions keep collapsing to their first variant.
    const models = variantModels();
    const ctx = contextFor(models);
    ctx.spec.services = [
      {
        name: 'Flags',
        operations: [
          {
            name: 'get',
            httpMethod: 'get',
            path: '/flags',
            pathParams: [],
            queryParams: [],
            headerParams: [],
            response: flagValueUnion(),
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    expect(prepareGoUnions(models, ctx.spec.enums, emittableModelPredicate(models, ctx))).toEqual([]);
  });
});

describe('go/unions — golden output', () => {
  it('renders the full wrapper for a multi-member union with a conflicting shared field', () => {
    expect(emit(modelsWith(flagValueUnion())).get('unions.go')).toMatchInlineSnapshot(`
      "package workos

      import "encoding/json"

      // marshalUnionVariant encodes a union variant and sets its discriminator, so that
      // the payload decodes to the same variant.
      func marshalUnionVariant(variant interface{}, property, value string) ([]byte, error) {
      	data, err := json.Marshal(variant)
      	if err != nil {
      		return nil, err
      	}
      	var fields map[string]json.RawMessage
      	if err := json.Unmarshal(data, &fields); err != nil {
      		return nil, err
      	}
      	discriminator, err := json.Marshal(value)
      	if err != nil {
      		return nil, err
      	}
      	fields[property] = discriminator
      	return json.Marshal(fields)
      }

      // FlagValueUnion is a discriminated union: exactly one variant pointer is set,
      // and ValueType says which. Use the As* accessors to read a variant safely.
      type FlagValueUnion struct {
      	// ValueType identifies which variant this union holds.
      	ValueType FlagValueUnionValueType \`json:"value_type"\`
      	// Boolean is set when ValueType is FlagValueUnionValueTypeBoolean.
      	Boolean *FlagValue \`json:"-"\`
      	// String is set when ValueType is FlagValueUnionValueTypeString.
      	String *StringFlagValue \`json:"-"\`
      	// Number is set when ValueType is FlagValueUnionValueTypeNumber.
      	Number *NumberFlagValue \`json:"-"\`

      	// raw retains the payload of an unrecognized discriminator value, so that
      	// it survives an unmarshal/marshal round trip instead of being dropped.
      	raw json.RawMessage
      }

      // FlagValueUnionValueType identifies the variant held by a FlagValueUnion.
      type FlagValueUnionValueType string

      const (
      	// FlagValueUnionValueTypeBoolean selects the FlagValue variant.
      	FlagValueUnionValueTypeBoolean FlagValueUnionValueType = "boolean"
      	// FlagValueUnionValueTypeString selects the StringFlagValue variant.
      	FlagValueUnionValueTypeString FlagValueUnionValueType = "string"
      	// FlagValueUnionValueTypeNumber selects the NumberFlagValue variant.
      	FlagValueUnionValueTypeNumber FlagValueUnionValueType = "number"
      )

      // AsBoolean returns the FlagValue variant and reports whether it is set.
      // It is safe to call on a nil FlagValueUnion.
      func (u *FlagValueUnion) AsBoolean() (*FlagValue, bool) {
      	if u == nil {
      		return nil, false
      	}
      	return u.Boolean, u.Boolean != nil
      }

      // AsString returns the StringFlagValue variant and reports whether it is set.
      // It is safe to call on a nil FlagValueUnion.
      func (u *FlagValueUnion) AsString() (*StringFlagValue, bool) {
      	if u == nil {
      		return nil, false
      	}
      	return u.String, u.String != nil
      }

      // AsNumber returns the NumberFlagValue variant and reports whether it is set.
      // It is safe to call on a nil FlagValueUnion.
      func (u *FlagValueUnion) AsNumber() (*NumberFlagValue, bool) {
      	if u == nil {
      		return nil, false
      	}
      	return u.Number, u.Number != nil
      }

      // UnmarshalJSON decodes the payload into the variant selected by the
      // "value_type" discriminator. An unrecognized value leaves every
      // variant nil; ValueType still reports what the wire said.
      func (u *FlagValueUnion) UnmarshalJSON(data []byte) error {
      	var discriminator struct {
      		Value FlagValueUnionValueType \`json:"value_type"\`
      	}
      	if err := json.Unmarshal(data, &discriminator); err != nil {
      		return err
      	}

      	*u = FlagValueUnion{ValueType: discriminator.Value}

      	switch discriminator.Value {
      	case FlagValueUnionValueTypeBoolean:
      		var v FlagValue
      		if err := json.Unmarshal(data, &v); err != nil {
      			return err
      		}
      		u.Boolean = &v
      	case FlagValueUnionValueTypeString:
      		var v StringFlagValue
      		if err := json.Unmarshal(data, &v); err != nil {
      			return err
      		}
      		u.String = &v
      	case FlagValueUnionValueTypeNumber:
      		var v NumberFlagValue
      		if err := json.Unmarshal(data, &v); err != nil {
      			return err
      		}
      		u.Number = &v
      	default:
      		u.raw = append(json.RawMessage(nil), data...)
      	}

      	return nil
      }

      // MarshalJSON encodes the variant that is set, and writes the discriminator
      // value of that variant. ValueType selects the variant when more than one is set.
      func (u FlagValueUnion) MarshalJSON() ([]byte, error) {
      	switch u.ValueType {
      	case FlagValueUnionValueTypeBoolean:
      		if u.Boolean != nil {
      			return marshalUnionVariant(u.Boolean, "value_type", string(FlagValueUnionValueTypeBoolean))
      		}
      	case FlagValueUnionValueTypeString:
      		if u.String != nil {
      			return marshalUnionVariant(u.String, "value_type", string(FlagValueUnionValueTypeString))
      		}
      	case FlagValueUnionValueTypeNumber:
      		if u.Number != nil {
      			return marshalUnionVariant(u.Number, "value_type", string(FlagValueUnionValueTypeNumber))
      		}
      	}

      	// ValueType is empty or names a variant that is not set: encode the one that is.
      	if u.Boolean != nil {
      		return marshalUnionVariant(u.Boolean, "value_type", string(FlagValueUnionValueTypeBoolean))
      	}
      	if u.String != nil {
      		return marshalUnionVariant(u.String, "value_type", string(FlagValueUnionValueTypeString))
      	}
      	if u.Number != nil {
      		return marshalUnionVariant(u.Number, "value_type", string(FlagValueUnionValueTypeNumber))
      	}

      	// No variant is set: replay the payload of an unrecognized discriminator.
      	if len(u.raw) > 0 {
      		return u.raw, nil
      	}
      	if u.ValueType == "" {
      		return []byte("null"), nil
      	}
      	return json.Marshal(map[string]string{"value_type": string(u.ValueType)})
      }
      "
    `);
  });

  it('renders the full wrapper for a single-member union', () => {
    expect(emit(modelsWith(singleMemberUnion())).get('unions.go')).toMatchInlineSnapshot(`
      "package workos

      import "encoding/json"

      // marshalUnionVariant encodes a union variant and sets its discriminator, so that
      // the payload decodes to the same variant.
      func marshalUnionVariant(variant interface{}, property, value string) ([]byte, error) {
      	data, err := json.Marshal(variant)
      	if err != nil {
      		return nil, err
      	}
      	var fields map[string]json.RawMessage
      	if err := json.Unmarshal(data, &fields); err != nil {
      		return nil, err
      	}
      	discriminator, err := json.Marshal(value)
      	if err != nil {
      		return nil, err
      	}
      	fields[property] = discriminator
      	return json.Marshal(fields)
      }

      // SettingTargetUnion is a discriminated union: exactly one variant pointer is set,
      // and Type says which. Use the As* accessors to read a variant safely.
      type SettingTargetUnion struct {
      	// Type identifies which variant this union holds.
      	Type SettingTargetUnionType \`json:"type"\`
      	// Organization is set when Type is SettingTargetUnionTypeOrganization.
      	Organization *SettingTarget \`json:"-"\`

      	// raw retains the payload of an unrecognized discriminator value, so that
      	// it survives an unmarshal/marshal round trip instead of being dropped.
      	raw json.RawMessage
      }

      // SettingTargetUnionType identifies the variant held by a SettingTargetUnion.
      type SettingTargetUnionType string

      const (
      	// SettingTargetUnionTypeOrganization selects the SettingTarget variant.
      	SettingTargetUnionTypeOrganization SettingTargetUnionType = "organization"
      )

      // AsOrganization returns the SettingTarget variant and reports whether it is set.
      // It is safe to call on a nil SettingTargetUnion.
      func (u *SettingTargetUnion) AsOrganization() (*SettingTarget, bool) {
      	if u == nil {
      		return nil, false
      	}
      	return u.Organization, u.Organization != nil
      }

      // UnmarshalJSON decodes the payload into the variant selected by the
      // "type" discriminator. An unrecognized value leaves every
      // variant nil; Type still reports what the wire said.
      func (u *SettingTargetUnion) UnmarshalJSON(data []byte) error {
      	var discriminator struct {
      		Value SettingTargetUnionType \`json:"type"\`
      	}
      	if err := json.Unmarshal(data, &discriminator); err != nil {
      		return err
      	}

      	*u = SettingTargetUnion{Type: discriminator.Value}

      	switch discriminator.Value {
      	case SettingTargetUnionTypeOrganization:
      		var v SettingTarget
      		if err := json.Unmarshal(data, &v); err != nil {
      			return err
      		}
      		u.Organization = &v
      	default:
      		u.raw = append(json.RawMessage(nil), data...)
      	}

      	return nil
      }

      // MarshalJSON encodes the variant that is set, and writes the discriminator
      // value of that variant. Type selects the variant when more than one is set.
      func (u SettingTargetUnion) MarshalJSON() ([]byte, error) {
      	switch u.Type {
      	case SettingTargetUnionTypeOrganization:
      		if u.Organization != nil {
      			return marshalUnionVariant(u.Organization, "type", string(SettingTargetUnionTypeOrganization))
      		}
      	}

      	// Type is empty or names a variant that is not set: encode the one that is.
      	if u.Organization != nil {
      		return marshalUnionVariant(u.Organization, "type", string(SettingTargetUnionTypeOrganization))
      	}

      	// No variant is set: replay the payload of an unrecognized discriminator.
      	if len(u.raw) > 0 {
      		return u.raw, nil
      	}
      	if u.Type == "" {
      		return []byte("null"), nil
      	}
      	return json.Marshal(map[string]string{"type": string(u.Type)})
      }
      "
    `);
  });
});

/**
 * The owner of a key, stated twice under different names: once on the key, and
 * once on the event that reports the key. The two unions have the same
 * discriminator and the same variant fields.
 */
function ownerUnion(prefix: string): UnionType {
  return {
    kind: 'union',
    compositionKind: 'oneOf',
    discriminator: {
      property: 'type',
      mapping: { organization: `${prefix}Owner`, user: `User${prefix}Owner` },
    },
    variants: [
      { kind: 'model', name: `${prefix}Owner` },
      { kind: 'model', name: `User${prefix}Owner` },
    ],
  };
}

function ownerVariants(prefix: string): Model[] {
  return [
    {
      name: `${prefix}Owner`,
      fields: [
        { name: 'type', type: { kind: 'literal', value: 'organization' }, required: true },
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
      ],
    },
    {
      name: `User${prefix}Owner`,
      fields: [
        { name: 'type', type: { kind: 'literal', value: 'user' }, required: true },
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'organization_id', type: { kind: 'primitive', type: 'string' }, required: true },
      ],
    },
  ];
}

/** `Key.owner` and `KeyCreatedData.owner`: one union, two names. */
function keyModels(): Model[] {
  return [
    { name: 'Key', fields: [{ name: 'owner', type: ownerUnion('Key'), required: true }] },
    { name: 'KeyCreatedData', fields: [{ name: 'owner', type: ownerUnion('KeyCreatedData'), required: true }] },
    ...ownerVariants('Key'),
    ...ownerVariants('KeyCreatedData'),
  ];
}

describe('go/unions — a union the spec states more than once', () => {
  it('declares the repeat as an alias of the first wrapper', () => {
    // Without the alias the two wrappers hold the same structs (models.go
    // makes the variants aliases of each other) but cannot be assigned to
    // each other.
    const files = emit(keyModels());
    const go = files.get('unions.go')!;
    expect(go).toContain('type KeyOwnerUnion struct {');
    expect(go).toContain(
      '// KeyCreatedDataOwnerUnion is an alias for KeyOwnerUnion.\ntype KeyCreatedDataOwnerUnion = KeyOwnerUnion\n',
    );
    // One struct, one discriminator type, one set of methods.
    expect(go.match(/^type \w+Union struct \{$/gm)).toHaveLength(1);
    expect(go.match(/^type \w+UnionType string$/gm)).toHaveLength(1);
    expect(go.match(/UnmarshalJSON\(data \[\]byte\) error \{$/gm)).toHaveLength(1);
    // Each field keeps the name of its own union.
    const models = files.get('models.go')!;
    expect(models).toContain('Owner *KeyOwnerUnion `json:"owner"`');
    expect(models).toContain('Owner *KeyCreatedDataOwnerUnion `json:"owner"`');
  });

  it('keeps two unions apart when a variant has different fields', () => {
    const models = keyModels().map((m) =>
      m.name === 'UserKeyCreatedDataOwner'
        ? {
            ...m,
            fields: [...m.fields, { name: 'email', type: { kind: 'primitive', type: 'string' }, required: true }],
          }
        : m,
    ) as Model[];
    const go = emit(models).get('unions.go')!;
    expect(go).toContain('type KeyOwnerUnion struct {');
    expect(go).toContain('type KeyCreatedDataOwnerUnion struct {');
    expect(go).not.toContain('is an alias for');
  });

  it('keeps two unions apart when one variant has a map property and the other has the catch-all', () => {
    // The two variants have the same field names, types and `required`
    // values. The property has the wire key `additionalProperties`, and the
    // entries of the catch-all are top-level keys.
    const map = (description: string): Model['fields'][number] => ({
      name: 'additionalProperties',
      type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
      required: false,
      description,
    });
    const models = keyModels().map((m) => {
      if (m.name === 'UserKeyOwner') return { ...m, fields: [...m.fields, map('The labels of the owner.')] };
      if (m.name === 'UserKeyCreatedDataOwner') {
        return { ...m, fields: [...m.fields, map(CATCH_ALL_FIELD_DESCRIPTION)] };
      }
      return m;
    });
    const go = emit(models).get('unions.go')!;
    expect(go).toContain('type KeyOwnerUnion struct {');
    expect(go).toContain('type KeyCreatedDataOwnerUnion struct {');
    expect(go).not.toContain('is an alias for');
  });
});

describe('go/unions — generated test', () => {
  /** Run models and tests with one context, as a generation run does. */
  function emitWithTests(models: Model[]): Map<string, string> {
    const ctx = contextFor(models);
    goEmitter.generateModels(models, ctx);
    return new Map(goEmitter.generateTests(ctx.spec, ctx).map((f) => [f.path, f.content]));
  }

  it('writes a test for each wrapper into unions_test.go', () => {
    const test = emitWithTests(modelsWith(flagValueUnion())).get('unions_test.go')!;
    expect(test.startsWith('package workos_test\n')).toBe(true);
    expect(test).toContain('"github.com/workos/workos-go/v6"');
    expect(test).toContain('func TestFlagValueUnion(t *testing.T) {');
    // Each discriminator value decodes into its own variant, and no other.
    expect(test).toContain('json.Unmarshal([]byte("{\\"value_type\\":\\"string\\"}"), &u)');
    expect(test).toContain('require.Equal(t, workos.FlagValueUnionValueTypeString, u.ValueType)');
    expect(test).toContain('variant, ok := u.AsString()');
    // A variant the caller built without a discriminator decodes to itself.
    expect(test).toContain(
      [
        '\t\tencoded, err := json.Marshal(workos.FlagValueUnion{String: &workos.StringFlagValue{}})',
        '\t\trequire.NoError(t, err)',
        '\t\tvar decoded workos.FlagValueUnion',
        '\t\trequire.NoError(t, json.Unmarshal(encoded, &decoded))',
        '\t\trequire.Equal(t, workos.FlagValueUnionValueTypeString, decoded.ValueType)',
        '\t\t_, ok := decoded.AsString()',
        '\t\trequire.True(t, ok)',
      ].join('\n'),
    );
    // An unrecognized discriminator keeps its payload.
    expect(test).toContain('payload := "{\\"value_type\\":\\"unknown_variant\\",\\"extra\\":true}"');
    expect(test).toContain('require.JSONEq(t, payload, string(encoded))');
    // An accessor on a nil union must not panic.
    expect(test).toContain('var u *workos.FlagValueUnion');
  });

  it('writes no test for an alias wrapper', () => {
    const test = emitWithTests(keyModels()).get('unions_test.go')!;
    expect(test).toContain('func TestKeyOwnerUnion(t *testing.T) {');
    expect(test).not.toContain('KeyCreatedDataOwnerUnion');
  });

  it('writes no unions_test.go when the spec has no wrapper', () => {
    const files = emitWithTests([
      { name: 'Organization', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
    ]);
    expect(files.has('unions_test.go')).toBe(false);
  });

  it('writes no unions_test.go from the wrappers of another run', () => {
    // generateTests without generateModels for the same context: the registry
    // still holds the previous run's wrappers, and they belong to another spec.
    emitWithTests(modelsWith(flagValueUnion()));
    const other = contextFor([]);
    const files = new Map(goEmitter.generateTests(other.spec, other).map((f) => [f.path, f.content]));
    expect(files.has('unions_test.go')).toBe(false);
  });
});

describe('go/unions — scoped runs', () => {
  let outputDir: string;
  beforeEach(() => {
    outputDir = mkdtempSync(join(tmpdir(), 'oagen-go-unions-'));
  });
  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  /** A scoped run that reaches only the given models. */
  function scopedEmit(models: Model[], inScope: string[]): Map<string, string> {
    const ctx = contextFor(models, {
      outputDir,
      scopedServices: new Set(['Keys']),
      scopedModelNames: new Set(inScope),
    });
    const files = new Map(goEmitter.generateModels(models, ctx).map((f) => [f.path, f.content]));
    for (const f of goEmitter.generateTests(ctx.spec, ctx)) files.set(f.path, f.content);
    return files;
  }

  /** models.go as the emitter wrote it before the wrapper existed. */
  const PRIOR_MODELS = [
    'package workos',
    '',
    '// Key represents a key.',
    'type Key struct {',
    '\tOwner *KeyOwner `json:"owner"`',
    '}',
    '',
    '// KeyCreatedData represents a key created data.',
    'type KeyCreatedData struct {',
    '\tOwner *KeyCreatedDataOwner `json:"owner"`',
    '}',
    '',
    '// KeyCreatedDataOwner represents a key created data owner.',
    'type KeyCreatedDataOwner struct {',
    '\tType string `json:"type"`',
    '\tID string `json:"id"`',
    '\tOrganizationID *string `json:"organization_id,omitempty"`',
    '}',
    '',
    '// KeyOwner is an alias for KeyCreatedDataOwner.',
    'type KeyOwner = KeyCreatedDataOwner',
    '',
    '// UserKeyCreatedDataOwner represents a user key created data owner.',
    'type UserKeyCreatedDataOwner struct {',
    '\tType string `json:"type"`',
    '\tID string `json:"id"`',
    '\tOrganizationID string `json:"organization_id"`',
    '}',
    '',
    '// UserKeyOwner is an alias for UserKeyCreatedDataOwner.',
    'type UserKeyOwner = UserKeyCreatedDataOwner',
    '',
  ].join('\n');

  /** The struct block of one type in a generated models.go. */
  function structOf(models: string, name: string): string {
    const match = models.match(new RegExp(`type ${name} struct \\{[^}]*\\}`));
    return match ? match[0] : '';
  }

  it('keeps the merged first variant for a frozen model that still names it', () => {
    // Only the key is in scope. The event model is frozen with
    // `Owner *KeyCreatedDataOwner`, the merged struct. A wrapper for the
    // event's union would write that struct without `OrganizationID`, and the
    // frozen event would lose the field for a user-owned key.
    writeFileSync(join(outputDir, 'models.go'), PRIOR_MODELS);
    const files = scopedEmit(keyModels(), ['Key', 'KeyOwner', 'UserKeyOwner']);

    const models = files.get('models.go')!;
    expect(structOf(models, 'KeyCreatedData')).toContain('Owner *KeyCreatedDataOwner `json:"owner"`');
    expect(structOf(models, 'KeyCreatedDataOwner')).toContain(
      'OrganizationID *string `json:"organization_id,omitempty"`',
    );

    // The key is rewritten, so its union takes the wrapper in this run.
    expect(structOf(models, 'Key')).toContain('Owner *KeyOwnerUnion `json:"owner"`');
    const go = files.get('unions.go')!;
    expect(go).toContain('type KeyOwnerUnion struct {');
    expect(go).not.toContain('KeyCreatedDataOwnerUnion');
    expect(files.get('unions_test.go')).toContain('func TestKeyOwnerUnion(t *testing.T) {');
  });

  it('keeps the merged first variant for a frozen model that names it through an alias', () => {
    // The reverse selection: only the event is in scope. The key is frozen
    // with `Owner *KeyOwner`, and on disk `KeyOwner` is an alias for
    // `KeyCreatedDataOwner`, the merged struct. A wrapper for the event's
    // union would write that struct without `OrganizationID`, and the frozen
    // key would lose the field through the alias.
    writeFileSync(join(outputDir, 'models.go'), PRIOR_MODELS);
    const files = scopedEmit(keyModels(), ['KeyCreatedData', 'KeyCreatedDataOwner', 'UserKeyCreatedDataOwner']);

    expect(files.has('unions.go')).toBe(false);
    const models = files.get('models.go')!;
    expect(structOf(models, 'Key')).toContain('Owner *KeyOwner `json:"owner"`');
    expect(models).toContain('type KeyOwner = KeyCreatedDataOwner');
    expect(structOf(models, 'KeyCreatedData')).toContain('Owner *KeyCreatedDataOwner `json:"owner"`');
    expect(structOf(models, 'KeyCreatedDataOwner')).toContain(
      'OrganizationID *string `json:"organization_id,omitempty"`',
    );
  });

  it('adopts no wrapper while a frozen model shares the union with a model in scope', () => {
    // `KeyList` is frozen and names `KeyOwner` as the merged struct.
    const models: Model[] = [
      { name: 'Key', fields: [{ name: 'owner', type: ownerUnion('Key'), required: true }] },
      { name: 'KeyList', fields: [{ name: 'owner', type: ownerUnion('Key'), required: true }] },
      ...ownerVariants('Key'),
    ];
    writeFileSync(
      join(outputDir, 'models.go'),
      [
        'package workos',
        '',
        '// Key represents a key.',
        'type Key struct {',
        '\tOwner *KeyOwner `json:"owner"`',
        '}',
        '',
        '// KeyList represents a key list.',
        'type KeyList struct {',
        '\tOwner *KeyOwner `json:"owner"`',
        '}',
        '',
        '// KeyOwner represents a key owner.',
        'type KeyOwner struct {',
        '\tType string `json:"type"`',
        '\tID string `json:"id"`',
        '\tOrganizationID *string `json:"organization_id,omitempty"`',
        '}',
        '',
        '// UserKeyOwner represents a user key owner.',
        'type UserKeyOwner struct {',
        '\tType string `json:"type"`',
        '\tID string `json:"id"`',
        '\tOrganizationID string `json:"organization_id"`',
        '}',
        '',
      ].join('\n'),
    );
    const files = scopedEmit(models, ['Key', 'KeyOwner', 'UserKeyOwner']);

    expect(files.has('unions.go')).toBe(false);
    expect(files.has('unions_test.go')).toBe(false);
    const go = files.get('models.go')!;
    expect(structOf(go, 'Key')).toContain('Owner *KeyOwner `json:"owner"`');
    expect(structOf(go, 'KeyOwner')).toContain('OrganizationID *string `json:"organization_id,omitempty"`');
  });

  it('keeps a wrapper that is on disk, and its text, when no selected service reaches it', () => {
    // After a full run every model names the wrapper. A later scoped run for
    // another service must not take the wrapper away, and must not rewrite it.
    writeFileSync(
      join(outputDir, 'models.go'),
      PRIOR_MODELS.replace('Owner *KeyOwner `json', 'Owner *KeyOwnerUnion `json').replace(
        'Owner *KeyCreatedDataOwner `json',
        'Owner *KeyCreatedDataOwnerUnion `json',
      ),
    );
    const priorUnions = emit(keyModels())
      .get('unions.go')!
      .replace(
        '// KeyOwnerUnion is a discriminated union:',
        '// KeyOwnerUnion is a discriminated union (text from the prior run):',
      );
    writeFileSync(join(outputDir, 'unions.go'), priorUnions);
    writeFileSync(
      join(outputDir, 'unions_test.go'),
      [
        'package workos_test',
        '',
        'func TestKeyOwnerUnion(t *testing.T) {',
        '\t// test from the prior run',
        '}',
        '',
      ].join('\n'),
    );

    const files = scopedEmit(keyModels(), []);
    const go = files.get('unions.go')!;
    expect(go).toContain('// KeyOwnerUnion is a discriminated union (text from the prior run):');
    expect(go).toContain('type KeyCreatedDataOwnerUnion = KeyOwnerUnion');
    expect(go.match(/^type KeyOwnerUnion struct \{$/gm)).toHaveLength(1);
    expect(files.get('unions_test.go')).toContain('\t// test from the prior run');
  });

  it('drops the prior test of a wrapper that this run writes as an alias', () => {
    // On disk the two unions differ, so each has a struct and a test. Now the
    // spec makes them identical: the second becomes `type B = A` and has no
    // constants of its own, so its old test would not compile.
    writeFileSync(
      join(outputDir, 'models.go'),
      PRIOR_MODELS.replace('Owner *KeyOwner `json', 'Owner *KeyOwnerUnion `json').replace(
        'Owner *KeyCreatedDataOwner `json',
        'Owner *KeyCreatedDataOwnerUnion `json',
      ),
    );
    const distinct = keyModels().map((m) =>
      m.name === 'UserKeyCreatedDataOwner'
        ? {
            ...m,
            fields: [...m.fields, { name: 'email', type: { kind: 'primitive', type: 'string' }, required: true }],
          }
        : m,
    ) as Model[];
    const prior = contextFor(distinct);
    const priorFiles = new Map(
      [...goEmitter.generateModels(distinct, prior), ...goEmitter.generateTests(prior.spec, prior)].map((f) => [
        f.path,
        f.content,
      ]),
    );
    expect(priorFiles.get('unions_test.go')).toContain('func TestKeyCreatedDataOwnerUnion(t *testing.T) {');
    writeFileSync(join(outputDir, 'unions.go'), priorFiles.get('unions.go')!);
    writeFileSync(join(outputDir, 'unions_test.go'), priorFiles.get('unions_test.go')!);

    const files = scopedEmit(keyModels(), [
      'Key',
      'KeyOwner',
      'UserKeyOwner',
      'KeyCreatedData',
      'KeyCreatedDataOwner',
      'UserKeyCreatedDataOwner',
    ]);
    expect(files.get('unions.go')).toContain('type KeyCreatedDataOwnerUnion = KeyOwnerUnion');
    const test = files.get('unions_test.go')!;
    expect(test).toContain('func TestKeyOwnerUnion(t *testing.T) {');
    expect(test).not.toContain('KeyCreatedDataOwnerUnion');
  });

  it('carries over a wrapper that the spec no longer produces', () => {
    // A frozen model can still name it.
    writeFileSync(join(outputDir, 'models.go'), PRIOR_MODELS);
    writeFileSync(
      join(outputDir, 'unions.go'),
      [
        'package workos',
        '',
        'import "encoding/json"',
        '',
        '// RetiredUnion is a discriminated union: exactly one variant pointer is set,',
        '// and Type says which. Use the As* accessors to read a variant safely.',
        'type RetiredUnion struct {',
        '\traw json.RawMessage',
        '}',
        '',
      ].join('\n'),
    );
    const go = scopedEmit(keyModels(), ['Key', 'KeyOwner', 'UserKeyOwner']).get('unions.go')!;
    expect(go).toContain('type RetiredUnion struct {\n\traw json.RawMessage\n}');
    expect(go).toContain('type KeyOwnerUnion struct {');
    expect(go.match(/^import "encoding\/json"$/gm)).toHaveLength(1);
  });

  it('writes every wrapper in the full run that follows', () => {
    const files = emit(keyModels());
    expect(files.get('models.go')).toContain('Owner *KeyCreatedDataOwnerUnion `json:"owner"`');
    expect(files.get('unions.go')).toContain('type KeyCreatedDataOwnerUnion = KeyOwnerUnion');
    // No wrapped union is merged, so no variant carries another variant's field.
    expect(structOf(files.get('models.go')!, 'KeyOwner')).not.toContain('OrganizationID');
  });
});
