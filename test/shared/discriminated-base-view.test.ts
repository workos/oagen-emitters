import { describe, expect, it } from 'vitest';
import type {
  ApiSpec,
  EmitterContext,
  Model,
  Operation,
  ResolvedOperation,
  Service,
  TypeRef,
  Webhook,
} from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import {
  findLossyDiscriminatedBases,
  lossyBaseViewOf,
  referencedLossyBases,
  rewriteLossyBasesInContext,
} from '../../src/shared/discriminated-base.js';

const string: TypeRef = { kind: 'primitive', type: 'string' };
const literal = (value: string): TypeRef => ({ kind: 'literal', value });
const ref = (name: string): TypeRef => ({ kind: 'model', name });

/** `allOf [{ summary }, { discriminator: kind, oneOf: [cat, dog] }]`: the base has the shared field only. */
const pet: Model = {
  name: 'Pet',
  fields: [{ name: 'summary', type: string, required: true }],
  discriminator: { property: 'kind', mapping: { cat: 'Cat', dog: 'Dog' } },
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
/** A second lossy base. A field of a variant of `Pet` refers to it. */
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
const owner: Model = {
  name: 'Owner',
  fields: [
    { name: 'pet', type: { kind: 'nullable', inner: ref('Pet') }, required: true },
    { name: 'pets', type: { kind: 'array', items: ref('Pet') }, required: true },
    { name: 'pets_by_name', type: { kind: 'map', valueType: ref('Pet') }, required: false },
  ],
};
const models: Model[] = [pet, cat, dog, toy, ball, rope, owner];

function operation(overrides: Partial<Operation> = {}): Operation {
  return {
    name: 'getOwner',
    httpMethod: 'get',
    path: '/owners/{id}',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: ref('Owner'),
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

function webhook(overrides: Partial<Webhook> = {}): Webhook {
  return { name: 'petChanged', httpMethod: 'post', headerParams: [], queryParams: [], responses: [], ...overrides };
}

function specOf(operations: Operation[], overrides: Partial<ApiSpec> = {}): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services: [{ name: 'Pets', operations }],
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
    ...overrides,
  };
}

function contextOf(operations: Operation[], overrides: Partial<ApiSpec> = {}): EmitterContext {
  const spec = specOf(operations, overrides);
  const resolvedOperations: ResolvedOperation[] = spec.services.flatMap((service: Service) =>
    service.operations.map((op) => ({
      operation: op,
      service,
      methodName: op.name,
      mountOn: service.name,
      defaults: {},
      inferFromClient: [],
      urlBuilder: false,
    })),
  );
  return { namespace: 'acme', namespacePascal: 'Acme', spec, resolvedOperations };
}

/** The bases of `ctx` that a type still names after the rewrite, in the sequence of the spec. */
function referenced(ctx: EmitterContext): string[] {
  const lossy = findLossyDiscriminatedBases(ctx.spec.models);
  const found = referencedLossyBases(ctx, lossy);
  return [...lossy.keys()].filter((name) => found.has(name));
}

/** Operations whose types the rewrite changes: the response, each success response, and the item of a page. */
const decodedOnly: Operation[] = [
  operation(),
  operation({
    name: 'getPet',
    path: '/pets/{id}',
    response: ref('Pet'),
    successResponses: [
      { statusCode: 200, type: ref('Pet') },
      { statusCode: 202, type: { kind: 'nullable', inner: ref('Toy') } },
    ],
  }),
  operation({
    name: 'listPets',
    path: '/pets',
    response: { kind: 'array', items: ref('Pet') },
    pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Pet') },
  }),
];

describe('referencedLossyBases', () => {
  it('finds the lossy bases of the fixture', () => {
    expect([...findLossyDiscriminatedBases(models).keys()]).toEqual(['Pet', 'Toy']);
  });

  it('has no base when only fields and decoded responses refer to the bases', () => {
    // `Owner.pet`, `Dog.toy`, a response, a success response and a page item:
    // the rewrite changes each of them into the union of the variants.
    expect(referenced(contextOf(decodedOnly))).toEqual([]);
  });

  it('does not read the content entry that the response was read from', () => {
    // The parser gives `response` and its entry of `responseContents` the same
    // object. The rewrite replaces that type, so it is not a reference.
    const response = ref('Pet');
    const success = ref('Toy');
    const op = operation({
      response,
      responseContents: [{ contentType: 'application/json', type: response }],
      successResponses: [
        { statusCode: 200, type: response, contents: [{ contentType: 'application/json', type: response }] },
        { statusCode: 201, type: success, contents: [{ contentType: 'application/json', type: success }] },
      ],
    });
    expect(referenced(contextOf([op]))).toEqual([]);
  });

  describe('has a base that a type of an operation names, when the rewrite does not change that type', () => {
    const param = [{ name: 'pet', type: ref('Pet'), required: false }];
    const header = [{ name: 'X-Pet', type: ref('Pet'), required: false }];
    const cases: Array<[string, Partial<Operation>]> = [
      ['a path parameter', { pathParams: param }],
      ['a query parameter', { queryParams: param }],
      ['a query parameter that the request body owns', { bodyOwnedQueryParams: param }],
      ['a header parameter', { headerParams: param }],
      ['a cookie parameter', { cookieParams: param }],
      ['the request body', { requestBody: ref('Pet') }],
      [
        'the body of a second request media type',
        {
          requestBody: string,
          requestBodyContents: [{ contentType: 'application/xml', type: ref('Pet') }],
        },
      ],
      ['the body of an error', { errors: [{ statusCode: 422, type: ref('Pet') }] }],
      [
        'an envelope field of a page',
        {
          pagination: {
            strategy: 'cursor',
            param: 'after',
            itemType: ref('Owner'),
            envelopeFields: [{ name: 'featured', type: ref('Pet'), required: false }],
          },
        },
      ],
      ['a response header', { responseHeaders: header }],
      ['a header of a success response', { successResponses: [{ statusCode: 200, type: string, headers: header }] }],
      ['a header of an error', { errors: [{ statusCode: 404, headers: header }] }],
      [
        'the body of a second response media type',
        { responseContents: [{ contentType: 'text/csv', type: ref('Pet') }] },
      ],
      ['the body of the default response', { defaultResponse: { type: ref('Pet') } }],
      ['the body of a range response', { rangeResponses: [{ range: '4XX', type: ref('Pet') }] }],
      ['the payload of a callback', { callbacks: [{ ...webhook({ requestBody: ref('Pet') }), expression: '{$url}' }] }],
    ];

    it.each(cases)('%s', (_name, overrides) => {
      expect(referenced(contextOf([...decodedOnly, operation({ name: 'other', ...overrides })]))).toEqual(['Pet']);
    });
  });

  it('has a base that the payload or a parameter of a webhook names', () => {
    expect(referenced(contextOf(decodedOnly, { webhooks: [webhook({ requestBody: ref('Pet') })] }))).toEqual(['Pet']);
    const withHeader = webhook({ headerParams: [{ name: 'X-Toy', type: ref('Toy'), required: true }] });
    expect(referenced(contextOf(decodedOnly, { webhooks: [withHeader] }))).toEqual(['Toy']);
  });

  it('has a base that the variants of a named union name', () => {
    // A named `oneOf` has its members in `Model.variants`. The rewrite changes fields only.
    const companion: Model = { name: 'Companion', fields: [], variants: [ref('Toy'), ref('Owner')] };
    expect(referenced(contextOf(decodedOnly, { models: [...models, companion] }))).toEqual(['Toy']);
  });

  it('has a base that is a variant of a second lossy base', () => {
    // The code that decodes `Animal` names the type of each variant, and `Pet` is one of them.
    const animal: Model = {
      name: 'Animal',
      fields: [],
      discriminator: { property: 'class', mapping: { pet: 'Pet', bird: 'Bird' } },
    };
    const bird: Model = { name: 'Bird', fields: [{ name: 'wingspan', type: string, required: true }] };
    const ctx = contextOf(decodedOnly, { models: [...models, animal, bird] });
    expect([...findLossyDiscriminatedBases(ctx.spec.models).keys()]).toEqual(['Pet', 'Toy', 'Animal']);
    expect(referenced(ctx)).toEqual(['Pet']);
  });

  it('reads a type at each depth', () => {
    const deep: TypeRef = {
      kind: 'nullable',
      inner: { kind: 'array', items: { kind: 'map', valueType: { kind: 'union', variants: [string, ref('Toy')] } } },
    };
    expect(referenced(contextOf([...decodedOnly, operation({ name: 'other', requestBody: deep })]))).toEqual(['Toy']);
  });

  it('does not read the bases of a model or the origin of a field', () => {
    const tabby: Model = {
      name: 'Tabby',
      bases: [ref('Pet')],
      fields: [{ name: 'summary', type: string, required: true, inheritedFrom: ref('Pet') }],
    };
    expect(referenced(contextOf(decodedOnly, { models: [...models, tabby] }))).toEqual([]);
  });

  it('gives only the bases of `lossy`, which can be a part of the bases of the run', () => {
    const ctx = contextOf([...decodedOnly, operation({ name: 'other', requestBody: ref('Pet') })]);
    const lossy = findLossyDiscriminatedBases(ctx.spec.models);
    const toyOnly = new Map([['Toy', lossy.get('Toy')!]]);
    expect([...referencedLossyBases(ctx, toyOnly)]).toEqual([]);
    expect([...referencedLossyBases(ctx, new Map())]).toEqual([]);
  });

  it('does not change its input', () => {
    const ctx = contextOf([...decodedOnly, operation({ name: 'other', requestBody: ref('Pet') })]);
    const before = structuredClone(ctx);
    referencedLossyBases(ctx, findLossyDiscriminatedBases(ctx.spec.models));
    expect(ctx).toEqual(before);
  });
});

describe('lossyBaseViewOf', () => {
  /** `Pet` stays, because a request body names it. Nothing names `Toy` after the rewrite. */
  const report = operation({ name: 'reportPet', httpMethod: 'post', path: '/pets', requestBody: ref('Pet') });
  const ctx = contextOf([...decodedOnly, report]);
  const view = lossyBaseViewOf(ctx);

  it('gives the lossy bases of the models of the context', () => {
    expect(view.lossy).toEqual(findLossyDiscriminatedBases(ctx.spec.models));
  });

  it('gives the context after the rewrite, with each model', () => {
    expect(view.ctx).toEqual(rewriteLossyBasesInContext(ctx, view.lossy));
    expect(view.ctx.spec.models.map((model) => model.name)).toEqual(models.map((model) => model.name));
  });

  it('gives the bases that no type names after the rewrite', () => {
    expect([...view.unreferenced]).toEqual(['Toy']);
    expect([...referencedLossyBases(ctx, view.lossy)]).toEqual(['Pet']);
  });

  it('gives a context that has no model for such a base, and each other part of the rewritten context', () => {
    expect(view.prunedCtx.spec.models.map((model) => model.name)).toEqual([
      'Pet',
      'Cat',
      'Dog',
      'Ball',
      'Rope',
      'Owner',
    ]);
    expect(view.prunedCtx.spec.models).toEqual(view.ctx.spec.models.filter((model) => model.name !== 'Toy'));
    expect(view.prunedCtx.spec.services).toBe(view.ctx.spec.services);
    expect(view.prunedCtx.resolvedOperations).toBe(view.ctx.resolvedOperations);
    expect(view.prunedCtx.namespace).toBe('acme');
  });

  it('gives the rewritten context as the pruned context when a type names each base', () => {
    const both = contextOf([...decodedOnly, report, operation({ name: 'giveToy', requestBody: ref('Toy') })]);
    const kept = lossyBaseViewOf(both);
    expect(kept.unreferenced.size).toBe(0);
    expect(kept.prunedCtx).toBe(kept.ctx);
  });

  it('gives the same view, and the same objects, for one context', () => {
    expect(lossyBaseViewOf(ctx)).toBe(view);
    expect(lossyBaseViewOf(ctx).lossy).toBe(view.lossy);
    expect(lossyBaseViewOf(ctx).ctx).toBe(view.ctx);
    expect(lossyBaseViewOf(ctx).prunedCtx).toBe(view.prunedCtx);
    expect(lossyBaseViewOf(ctx).unreferenced).toBe(view.unreferenced);
  });

  it('gives a different view for a different context', () => {
    const other = contextOf(decodedOnly);
    expect(lossyBaseViewOf(other)).not.toBe(view);
    expect([...lossyBaseViewOf(other).unreferenced]).toEqual(['Pet', 'Toy']);
  });

  it('gives the same view for a context that the view gave', () => {
    // `view.prunedCtx` does not have the model of `Toy`. A new search in it finds `Pet` only.
    expect(findLossyDiscriminatedBases(view.prunedCtx.spec.models).has('Toy')).toBe(false);
    expect(lossyBaseViewOf(view.ctx)).toBe(view);
    expect(lossyBaseViewOf(view.prunedCtx)).toBe(view);
  });

  it('gives the context itself when the run has no lossy base', () => {
    const plain = contextOf([operation()], { models: [cat, ball, rope] });
    const plainView = lossyBaseViewOf(plain);
    expect(plainView.lossy.size).toBe(0);
    expect(plainView.unreferenced.size).toBe(0);
    expect(plainView.ctx).toBe(plain);
    expect(plainView.prunedCtx).toBe(plain);
  });

  it('does not read the operations for an emitter that reads the bases only', () => {
    const spec = specOf(decodedOnly);
    const guarded: EmitterContext = {
      namespace: 'acme',
      namespacePascal: 'Acme',
      spec: {
        ...spec,
        get services(): Service[] {
          throw new Error('the view read the services');
        },
      },
    };
    expect([...lossyBaseViewOf(guarded).lossy.keys()]).toEqual(['Pet', 'Toy']);
  });

  it('does not change its input', () => {
    const input = contextOf([...decodedOnly, report]);
    const before = structuredClone(input);
    const made = lossyBaseViewOf(input);
    void made.ctx;
    void made.prunedCtx;
    expect(input).toEqual(before);
  });
});
