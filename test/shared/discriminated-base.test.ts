import { describe, expect, it } from 'vitest';
import type { EmitterContext, Model, Operation, ResolvedOperation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import {
  discriminatedBaseName,
  findLossyDiscriminatedBases,
  rewriteLossyBaseFields,
  rewriteLossyBaseOperation,
  rewriteLossyBaseRef,
  rewriteLossyBasesInContext,
} from '../../src/shared/discriminated-base.js';

const string: TypeRef = { kind: 'primitive', type: 'string' };
const literal = (value: string): TypeRef => ({ kind: 'literal', value });
const ref = (name: string): TypeRef => ({ kind: 'model', name });

/** `allOf [{ summary }, { discriminator: kind, oneOf: [cat, dog] }]`: the base has the shared field only. */
const pet: Model = {
  name: 'Pet',
  fields: [{ name: 'summary', type: string, required: true }],
  discriminator: { property: 'kind', mapping: { cat: 'Cat', dog: 'Dog', puppy: 'Dog' } },
};
const cat: Model = {
  name: 'Cat',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'kind', type: literal('cat'), required: true },
    { name: 'lives', type: { kind: 'primitive', type: 'integer' }, required: true },
  ],
};
const dog: Model = {
  name: 'Dog',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'kind', type: literal('dog'), required: true },
    { name: 'toy', type: ref('Toy'), required: false },
  ],
};
/** A base with no field of its own, referred to by a field of a variant of `Pet`. */
const toy: Model = {
  name: 'Toy',
  fields: [],
  discriminator: { property: 'type', mapping: { ball: 'Ball', rope: 'Rope' } },
};
const ball: Model = { name: 'Ball', fields: [{ name: 'type', type: literal('ball'), required: true }] };
const rope: Model = {
  name: 'Rope',
  fields: [
    { name: 'type', type: literal('rope'), required: true },
    { name: 'length', type: { kind: 'primitive', type: 'integer' }, required: true },
  ],
};
/** A base that has each field of its variants: the type of the base loses nothing. */
const event: Model = {
  name: 'Event',
  fields: [
    { name: 'event', type: string, required: true },
    { name: 'data', type: { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } }, required: true },
  ],
  discriminator: { property: 'event', mapping: { 'user.created': 'UserCreated' } },
};
const userCreated: Model = {
  name: 'UserCreated',
  fields: [
    { name: 'event', type: literal('user.created'), required: true },
    { name: 'data', type: ref('Owner'), required: true },
  ],
};
const owner: Model = {
  name: 'Owner',
  fields: [
    { name: 'pet', type: { kind: 'nullable', inner: ref('Pet') }, required: true },
    { name: 'pets', type: { kind: 'array', items: ref('Pet') }, required: true },
    { name: 'pets_by_name', type: { kind: 'map', valueType: ref('Pet') }, required: false },
    { name: 'name', type: string, required: true },
  ],
};

const models: Model[] = [pet, cat, dog, toy, ball, rope, event, userCreated, owner];

function names(found: ReadonlyMap<string, unknown>): string[] {
  return [...found.keys()];
}

/** The lossy bases of `models`, with no raw spec. */
const lossy = findLossyDiscriminatedBases(models);

describe('findLossyDiscriminatedBases', () => {
  it('finds a base whose variants have a field that the base does not have', () => {
    expect(names(lossy)).toEqual(['Pet', 'Toy']);
  });

  it('does not find a base that has each field of its variants', () => {
    expect(lossy.has('Event')).toBe(false);
  });

  it('does not find a model that has no discriminator', () => {
    expect(lossy.has('Owner')).toBe(false);
    expect(lossy.has('Cat')).toBe(false);
  });

  it('does not find a base whose mapping is empty', () => {
    const empty: Model = { name: 'Empty', fields: [], discriminator: { property: 'kind', mapping: {} } };
    expect(names(findLossyDiscriminatedBases([empty, cat]))).toEqual([]);
  });

  it('does not find a base whose mapping names a model that the list does not have', () => {
    expect(names(findLossyDiscriminatedBases([pet, cat]))).toEqual([]);
  });

  it('does not find a base whose mapping names the base itself', () => {
    const self: Model = {
      name: 'Self',
      fields: [],
      discriminator: { property: 'kind', mapping: { self: 'Self', cat: 'Cat' } },
    };
    expect(names(findLossyDiscriminatedBases([self, cat]))).toEqual([]);
  });

  it('does not find a base whose variants the enrichment reads', () => {
    const found = findLossyDiscriminatedBases(models, { enrichmentReadsVariants: (base) => base.name === 'Pet' });
    expect(names(found)).toEqual(['Toy']);
  });

  it('gives the same result when the enrichment gave the variant fields to a base', () => {
    // The enrichment flattens `Pet`: the base gets `kind`, `lives` and `toy`.
    const flattened: Model = {
      ...pet,
      fields: [...pet.fields, ...cat.fields.slice(1), dog.fields[2]!],
    };
    const options = { enrichmentReadsVariants: (base: Model) => base.name === 'Pet' };
    const fromIr = findLossyDiscriminatedBases(models, options);
    const fromEnriched = findLossyDiscriminatedBases(
      models.map((model) => (model === pet ? flattened : model)),
      options,
    );
    expect(names(fromEnriched)).toEqual(names(fromIr));
  });

  it('makes a union of the variants, each one time, in the sequence of the mapping', () => {
    expect(lossy.get('Pet')).toEqual({
      kind: 'union',
      compositionKind: 'oneOf',
      variants: [ref('Cat'), ref('Dog')],
      discriminator: { property: 'kind', mapping: { cat: 'Cat', dog: 'Dog', puppy: 'Dog' } },
      baseModel: 'Pet',
    });
  });

  it('does not share the mapping object with the base model', () => {
    expect(lossy.get('Pet')!.discriminator.mapping).not.toBe(pet.discriminator!.mapping);
  });
});

describe('discriminatedBaseName', () => {
  it('gives the name of the base for a union of the rewrite', () => {
    const rewritten = rewriteLossyBaseRef(ref('Pet'), lossy);
    expect(rewritten.kind).toBe('union');
    expect(discriminatedBaseName(rewritten as Extract<TypeRef, { kind: 'union' }>)).toBe('Pet');
  });

  it('gives undefined for a union of the IR', () => {
    expect(discriminatedBaseName({ kind: 'union', variants: [ref('Cat'), ref('Dog')] })).toBeUndefined();
  });
});

describe('rewriteLossyBaseRef', () => {
  const petUnion = lossy.get('Pet')!;

  it('changes a reference to a lossy base into the union', () => {
    expect(rewriteLossyBaseRef(ref('Pet'), lossy)).toEqual(petUnion);
  });

  it('changes the inner type of a nullable', () => {
    expect(rewriteLossyBaseRef({ kind: 'nullable', inner: ref('Pet') }, lossy)).toEqual({
      kind: 'nullable',
      inner: petUnion,
    });
  });

  it('changes the items of an array', () => {
    expect(rewriteLossyBaseRef({ kind: 'array', items: ref('Pet') }, lossy)).toEqual({
      kind: 'array',
      items: petUnion,
    });
  });

  it('changes the values and the keys of a map', () => {
    expect(rewriteLossyBaseRef({ kind: 'map', valueType: ref('Pet') }, lossy)).toEqual({
      kind: 'map',
      valueType: petUnion,
    });
    expect(rewriteLossyBaseRef({ kind: 'map', valueType: string, keyType: ref('Toy') }, lossy)).toEqual({
      kind: 'map',
      valueType: string,
      keyType: lossy.get('Toy'),
    });
  });

  it('changes a variant of a union, and keeps the other properties of that union', () => {
    const union: TypeRef = {
      kind: 'union',
      compositionKind: 'anyOf',
      variants: [string, ref('Pet')],
    };
    expect(rewriteLossyBaseRef(union, lossy)).toEqual({
      kind: 'union',
      compositionKind: 'anyOf',
      variants: [string, petUnion],
    });
  });

  it('changes a reference at each depth', () => {
    const deep: TypeRef = {
      kind: 'nullable',
      inner: { kind: 'array', items: { kind: 'map', valueType: { kind: 'nullable', inner: ref('Toy') } } },
    };
    expect(rewriteLossyBaseRef(deep, lossy)).toEqual({
      kind: 'nullable',
      inner: {
        kind: 'array',
        items: { kind: 'map', valueType: { kind: 'nullable', inner: lossy.get('Toy') } },
      },
    });
  });

  it('returns the same object when there is no reference to a lossy base', () => {
    const untouched: TypeRef[] = [
      string,
      ref('Cat'),
      ref('Event'),
      { kind: 'nullable', inner: ref('Event') },
      { kind: 'array', items: ref('Owner') },
      { kind: 'map', valueType: string },
      { kind: 'union', variants: [ref('Cat'), ref('Dog')] },
      { kind: 'enum', name: 'Color' },
    ];
    for (const type of untouched) expect(rewriteLossyBaseRef(type, lossy)).toBe(type);
  });

  it('returns the same object when there is no lossy base', () => {
    const type = ref('Pet');
    expect(rewriteLossyBaseRef(type, new Map())).toBe(type);
  });

  it('gives each reference its own union', () => {
    const first = rewriteLossyBaseRef(ref('Pet'), lossy) as Extract<TypeRef, { kind: 'union' }>;
    const second = rewriteLossyBaseRef(ref('Pet'), lossy) as Extract<TypeRef, { kind: 'union' }>;
    expect(first).not.toBe(second);
    expect(first.variants).not.toBe(second.variants);
    expect(first.discriminator!.mapping).not.toBe(second.discriminator!.mapping);
    expect(first).not.toBe(petUnion);
  });

  it('does not change its input', () => {
    const input: TypeRef = { kind: 'nullable', inner: { kind: 'array', items: ref('Pet') } };
    const before = structuredClone(input);
    rewriteLossyBaseRef(input, lossy);
    expect(input).toEqual(before);
  });
});

describe('rewriteLossyBaseFields', () => {
  const rewritten = rewriteLossyBaseFields(models, lossy);
  const byName = new Map(rewritten.map((model) => [model.name, model]));

  it('changes each field that refers to a lossy base', () => {
    const fields = byName.get('Owner')!.fields;
    expect(fields.map((field) => field.type)).toEqual([
      { kind: 'nullable', inner: lossy.get('Pet') },
      { kind: 'array', items: lossy.get('Pet') },
      { kind: 'map', valueType: lossy.get('Pet') },
      string,
    ]);
  });

  it('changes a field of a variant that refers to a second lossy base', () => {
    expect(byName.get('Dog')!.fields[2]).toEqual({ name: 'toy', type: lossy.get('Toy'), required: false });
  });

  it('keeps the other properties of a field', () => {
    expect(byName.get('Owner')!.fields[2]).toMatchObject({ name: 'pets_by_name', required: false });
  });

  it('keeps each model, the lossy bases also, in the same sequence', () => {
    expect(rewritten.map((model) => model.name)).toEqual(models.map((model) => model.name));
    expect(byName.get('Pet')).toBe(pet);
  });

  it('keeps the same object for a model that has no reference to a lossy base', () => {
    for (const model of [pet, cat, toy, ball, rope, event, userCreated]) expect(byName.get(model.name)).toBe(model);
    expect(byName.get('Owner')).not.toBe(owner);
    expect(byName.get('Owner')!.fields[3]).toBe(owner.fields[3]);
  });

  it('does not change its input', () => {
    const input = structuredClone(models);
    const before = structuredClone(input);
    rewriteLossyBaseFields(input, findLossyDiscriminatedBases(input));
    expect(input).toEqual(before);
  });
});

function operation(overrides: Partial<Operation> = {}): Operation {
  return {
    name: 'getPet',
    httpMethod: 'get',
    path: '/pets/{id}',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: ref('Pet'),
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

describe('rewriteLossyBaseOperation', () => {
  it('changes the response', () => {
    expect(rewriteLossyBaseOperation(operation(), lossy).response).toEqual(lossy.get('Pet'));
  });

  it('changes the type of each success response', () => {
    const op = operation({
      response: string,
      successResponses: [
        { statusCode: 200, type: ref('Pet') },
        { statusCode: 202, type: string },
      ],
    });
    const rewritten = rewriteLossyBaseOperation(op, lossy);
    expect(rewritten.successResponses).toEqual([
      { statusCode: 200, type: lossy.get('Pet') },
      { statusCode: 202, type: string },
    ]);
    expect(rewritten.successResponses![1]).toBe(op.successResponses![1]);
  });

  it('changes the item type of the pagination, and keeps its other properties', () => {
    const op = operation({
      response: { kind: 'array', items: ref('Pet') },
      pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Pet') },
    });
    const rewritten = rewriteLossyBaseOperation(op, lossy);
    expect(rewritten.response).toEqual({ kind: 'array', items: lossy.get('Pet') });
    expect(rewritten.pagination).toEqual({
      strategy: 'cursor',
      param: 'after',
      dataPath: 'data',
      itemType: lossy.get('Pet'),
    });
  });

  it('does not change the request body, the parameters or the error responses', () => {
    const op = operation({
      requestBody: ref('Pet'),
      queryParams: [{ name: 'toy', type: ref('Toy'), required: false }],
      errors: [{ statusCode: 404, type: ref('Pet') }],
    });
    const rewritten = rewriteLossyBaseOperation(op, lossy);
    expect(rewritten.requestBody).toBe(op.requestBody);
    expect(rewritten.queryParams).toBe(op.queryParams);
    expect(rewritten.errors).toBe(op.errors);
  });

  it('returns the same object when the operation has no reference to a lossy base', () => {
    const op = operation({ response: ref('Owner'), successResponses: [{ statusCode: 200, type: ref('Owner') }] });
    expect(rewriteLossyBaseOperation(op, lossy)).toBe(op);
  });

  it('does not change its input', () => {
    const op = operation({ successResponses: [{ statusCode: 200, type: ref('Pet') }] });
    const before = structuredClone(op);
    rewriteLossyBaseOperation(op, lossy);
    expect(op).toEqual(before);
  });
});

describe('rewriteLossyBasesInContext', () => {
  const getPet = operation();
  const getOwner = operation({ name: 'getOwner', path: '/owners/{id}', response: ref('Owner') });
  const pets: Service = { name: 'Pets', operations: [getPet] };
  const owners: Service = { name: 'Owners', operations: [getOwner] };
  const resolved = (service: Service, op: Operation): ResolvedOperation => ({
    operation: op,
    service,
    methodName: op.name,
    mountOn: service.name,
    defaults: {},
    inferFromClient: [],
    urlBuilder: false,
  });
  const ctx: EmitterContext = {
    namespace: 'acme',
    namespacePascal: 'Acme',
    spec: {
      name: 'Test',
      version: '1.0.0',
      baseUrl: 'https://api.example.com',
      services: [pets, owners],
      models,
      enums: [],
      sdk: defaultSdkBehavior(),
    },
    resolvedOperations: [resolved(pets, getPet), resolved(owners, getOwner)],
  };
  const rewritten = rewriteLossyBasesInContext(ctx, lossy);

  it('changes the fields of the models of the spec', () => {
    const rewrittenOwner = rewritten.spec.models.find((model) => model.name === 'Owner')!;
    expect(rewrittenOwner.fields[0]!.type).toEqual({ kind: 'nullable', inner: lossy.get('Pet') });
    expect(rewritten.spec.models.map((model) => model.name)).toEqual(models.map((model) => model.name));
  });

  it('changes the operations of the services of the spec', () => {
    expect(rewritten.spec.services[0]!.operations[0]!.response).toEqual(lossy.get('Pet'));
  });

  it('makes each resolved operation refer to the operation and the service of the new spec', () => {
    const [first, second] = rewritten.resolvedOperations!;
    expect(first!.operation).toBe(rewritten.spec.services[0]!.operations[0]);
    expect(first!.service).toBe(rewritten.spec.services[0]);
    expect(first!.methodName).toBe('getPet');
    expect(second!.operation).toBe(getOwner);
    expect(second!.service).toBe(owners);
  });

  it('keeps the same object for a service that has no operation to rewrite', () => {
    expect(rewritten.spec.services[1]).toBe(owners);
  });

  it('rewrites a resolved operation that no service of the spec has', () => {
    const loose = operation({ name: 'findPet' });
    const out = rewriteLossyBasesInContext({ ...ctx, resolvedOperations: [resolved(pets, loose)] }, lossy);
    expect(out.resolvedOperations![0]!.operation.response).toEqual(lossy.get('Pet'));
  });

  it('keeps the other properties of the context', () => {
    expect(rewritten.namespace).toBe('acme');
    expect(rewritten.spec.enums).toBe(ctx.spec.enums);
  });

  it('adds no resolved operations to a context that has none', () => {
    const { resolvedOperations: _ignored, ...bare } = ctx;
    expect('resolvedOperations' in rewriteLossyBasesInContext(bare, lossy)).toBe(false);
  });

  it('returns the same context when there is no lossy base', () => {
    expect(rewriteLossyBasesInContext(ctx, new Map())).toBe(ctx);
  });

  it('does not change its input', () => {
    const before = structuredClone(ctx);
    rewriteLossyBasesInContext(ctx, lossy);
    expect(ctx).toEqual(before);
  });
});
