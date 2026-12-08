import { describe, it, expect } from 'vitest';
import type { ApiSpec, Emitter, EmitterContext, Model, Service, UnionType } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { androidEmitter, goEmitter, iosEmitter, kotlinEmitter, nodeEmitter } from '../../src/index.js';

/**
 * A discriminated union whose `value` field has a different type in each
 * variant, keyed on `value_type`. Every emitter that merges a discriminated
 * union into one flat model must still generate for it: the merge once threw
 * here, which stopped generation for the whole SDK.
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

function variant(name: string, literal: string, type: 'boolean' | 'string' | 'number'): Model {
  return {
    name,
    fields: [
      { name: 'value_type', type: { kind: 'literal', value: literal }, required: true },
      { name: 'value', type: { kind: 'primitive', type }, required: true },
    ],
  };
}

function models(): Model[] {
  return [
    { name: 'FeatureFlag', fields: [{ name: 'value', type: flagValueUnion(), required: true }] },
    variant('FlagValue', 'boolean', 'boolean'),
    variant('StringFlagValue', 'string', 'string'),
    variant('NumberFlagValue', 'number', 'number'),
  ];
}

/** An operation that returns the model, so emitters that prune by reachability keep it. */
const services: Service[] = [
  {
    name: 'FeatureFlags',
    operations: [
      {
        name: 'getFeatureFlag',
        httpMethod: 'get',
        path: '/feature-flags/{slug}',
        pathParams: [{ name: 'slug', type: { kind: 'primitive', type: 'string' }, required: true }],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'FeatureFlag' },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  },
];

function emit(emitter: Emitter): string {
  const all = models();
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models: all,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };
  return emitter
    .generateModels(all, ctx)
    .map((f) => f.content)
    .join('\n');
}

describe('a discriminated union whose shared field differs in type across variants', () => {
  // The four emitters that merge the union into its first variant give the
  // merged field the union of the variant types.
  it.each<[string, Emitter, RegExp]>([
    ['node', nodeEmitter, /\bvalue: boolean \| string \| number;/],
    ['kotlin', kotlinEmitter, /\bval value: Any\b/],
    ['ios', iosEmitter, /\bpublic let value: AnyCodable\b/],
    ['android', androidEmitter, /\bpublic val value: JsonElement\b/],
  ])('%s generates one merged model with the union of the types', (_language, emitter, mergedField) => {
    const output = emit(emitter);
    expect(output).toMatch(mergedField);
  });

  // Go keeps every variant in its own struct behind a wrapper, so each
  // variant's `value` keeps its exact type.
  it('go generates a wrapper and keeps the type of each variant', () => {
    const output = emit(goEmitter);
    expect(output).toContain('Value *FlagValueUnion `json:"value"`');
    expect(output).toContain('Value bool `json:"value"`');
    expect(output).toContain('Value string `json:"value"`');
    expect(output).toContain('Value float64 `json:"value"`');
  });
});
