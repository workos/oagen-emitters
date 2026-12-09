import type { EmitterContext, Model, Operation, Service, TypeRef, UnionType } from '@workos/oagen';
import { enrichmentReadsVariants } from './model-utils.js';

/**
 * Lossy discriminated bases.
 *
 * A schema can be `allOf [base object, { discriminator, oneOf: variants }]`.
 * The IR gives such a schema a model that has the fields of the base object
 * only, and a `discriminator` whose mapping names the full variant models.
 * A reference to the schema has the type `{ kind: 'model', name: <base> }`.
 * An emitter that decodes this reference into the base type drops each field
 * that only a variant has.
 *
 * The functions of this file change each such reference into a discriminated
 * union of the variant models. The IR gives the same type to an inline
 * discriminated `oneOf` (`ApiKey.owner`). Thus the code that an emitter has
 * for a discriminated union decodes the reference to the correct variant.
 *
 * How to use this file in an emitter:
 *
 * 1. Find the bases one time for each run:
 *    `const lossy = findLossyDiscriminatedBases(ctx.spec.models)`.
 *    Use `ctx.spec.models` in each entry point, and not the list that the
 *    entry point got. Then each entry point gets the same result.
 * 2. In `generateModels`, do the enrichment of the emitter first
 *    (`enrichModelsFromSpec`, a flatten step). Then call
 *    `rewriteLossyBaseFields(models, lossy)` and write the result.
 * 3. In each other entry point (`generateResources`, `generateClient`,
 *    `generateTests`), rewrite the argument that the entry point got. Call
 *    `rewriteLossyBaseFields(spec.models, lossy)` for its models. Call
 *    `rewriteLossyBaseOperation(op, lossy)` for each operation of its
 *    services. Write files for the models and the services of that argument
 *    only.
 *
 *    Do not replace the argument with the lists of `ctx.spec`. The engine
 *    gives each entry point the lists of the run: the models that the run
 *    writes, and the services of its surface. On a scoped run (`--services`)
 *    these lists are smaller than the lists of `ctx.spec`. An emitter that
 *    writes from `ctx.spec` then writes fixtures and tests for models that
 *    the run does not write.
 *
 *    Give the generators the context of `rewriteLossyBasesInContext(ctx,
 *    lossy)` for each lookup: a model by its name, or the resolved operation
 *    of an operation. For one type reference, call
 *    `rewriteLossyBaseRef(ref, lossy)`.
 * 4. Make a decision about the base model. After the rewrite, no field and
 *    no response refers to it. A parameter or a request body can refer to
 *    it, because these functions do not change them. `lossy.has(model.name)`
 *    is `true` for a base model.
 * 5. To give a union type the name of its base, call
 *    `discriminatedBaseName(union)`.
 *
 * The functions do not change their input. They return the same object when
 * there is nothing to rewrite. Thus the output of an emitter stays the same
 * for a spec that has no lossy base.
 */

/** The union that replaces a reference to a lossy discriminated base. */
export interface DiscriminatedBaseUnion extends UnionType {
  compositionKind: 'oneOf';
  discriminator: { property: string; mapping: Record<string, string> };
  /** The name of the base model that the union replaces. */
  baseModel: string;
}

/** The lossy discriminated bases of a spec: the name of each base, and the union that replaces a reference to it. */
export type LossyDiscriminatedBases = ReadonlyMap<string, DiscriminatedBaseUnion>;

/** Options for {@link findLossyDiscriminatedBases}. */
export interface FindLossyBasesOptions {
  /**
   * Tells if the enrichment of the emitter reads the variants of `base`. The
   * default is `enrichmentReadsVariants`, which reads the raw spec. A test
   * can set it, because a test has no raw spec.
   */
  enrichmentReadsVariants?: (base: Model) => boolean;
}

/**
 * Finds the lossy discriminated bases of `models`.
 *
 * A model is a lossy discriminated base when all of these conditions are
 * true:
 *
 * 1. The model has a `discriminator` with a mapping that is not empty.
 * 2. Each value of the mapping is the name of a model of `models` that is
 *    not the model itself. These models are the variants.
 * 3. One of the variants has a field whose name the model does not have.
 * 4. `enrichModelsFromSpec` does not read the variants of the model (see
 *    `enrichmentReadsVariants`). It does not read them when the raw schema
 *    has an explicit discriminator.
 *
 * Condition 4 gives the same result for the IR models and for the models
 * after the enrichment. The IR model of `allOf [base, { oneOf }]` with no
 * explicit discriminator (`ConnectApplication`) does not have the variant
 * fields, but the enrichment adds them, so the base is not lossy. Without a
 * raw spec there is no enrichment, and conditions 1 to 3 give the result.
 *
 * The result maps the name of each base to the union that replaces a
 * reference to it. The variants of the union are the models of the mapping,
 * each one time, in the sequence of the mapping. The union keeps the property
 * and the mapping of the discriminator.
 */
export function findLossyDiscriminatedBases(
  models: readonly Model[],
  options: FindLossyBasesOptions = {},
): LossyDiscriminatedBases {
  const readsVariants = options.enrichmentReadsVariants ?? ((base: Model) => enrichmentReadsVariants(base.name));
  const byName = new Map(models.map((model) => [model.name, model]));
  const lossy = new Map<string, DiscriminatedBaseUnion>();

  for (const base of models) {
    const discriminator = base.discriminator;
    if (!discriminator) continue;

    const variantNames = [...new Set(Object.values(discriminator.mapping))];
    if (variantNames.length === 0) continue;
    if (variantNames.some((name) => name === base.name || !byName.has(name))) continue;

    const baseFields = new Set(base.fields.map((field) => field.name));
    const dropsField = variantNames.some((name) =>
      byName.get(name)!.fields.some((field) => !baseFields.has(field.name)),
    );
    if (!dropsField) continue;

    if (readsVariants(base)) continue;

    lossy.set(base.name, {
      kind: 'union',
      compositionKind: 'oneOf',
      variants: variantNames.map((name) => ({ kind: 'model', name })),
      discriminator: { property: discriminator.property, mapping: { ...discriminator.mapping } },
      baseModel: base.name,
    });
  }
  return lossy;
}

/**
 * The name of the lossy base that `union` replaces, or `undefined` for a
 * union that the IR has. An emitter that gives a name to a union type can use
 * the name of the base (`RadarDetectionEvidence`).
 */
export function discriminatedBaseName(union: UnionType): string | undefined {
  return (union as { baseModel?: string }).baseModel;
}

/**
 * Changes each `{ kind: 'model', name: <lossy base> }` in `ref` into the union
 * of the variants of that base. It looks at each depth: the inner type of a
 * nullable, the items of an array, the keys and the values of a map, and the
 * variants of a union. Each reference gets its own copy of the union.
 *
 * It does not change the mapping of a union that the IR has. It returns `ref`
 * itself when `ref` has no reference to a lossy base.
 */
export function rewriteLossyBaseRef(ref: TypeRef, lossy: LossyDiscriminatedBases): TypeRef {
  if (lossy.size === 0) return ref;
  switch (ref.kind) {
    case 'model': {
      const union = lossy.get(ref.name);
      return union ? copyUnion(union) : ref;
    }
    case 'nullable': {
      const inner = rewriteLossyBaseRef(ref.inner, lossy);
      return inner === ref.inner ? ref : { ...ref, inner };
    }
    case 'array': {
      const items = rewriteLossyBaseRef(ref.items, lossy);
      return items === ref.items ? ref : { ...ref, items };
    }
    case 'map': {
      const valueType = rewriteLossyBaseRef(ref.valueType, lossy);
      const keyType = ref.keyType && rewriteLossyBaseRef(ref.keyType, lossy);
      if (valueType === ref.valueType && keyType === ref.keyType) return ref;
      return keyType ? { ...ref, valueType, keyType } : { ...ref, valueType };
    }
    case 'union': {
      const variants = rewriteEach(ref.variants, (variant) => rewriteLossyBaseRef(variant, lossy));
      return variants === ref.variants ? ref : { ...ref, variants: [...variants] };
    }
    default:
      return ref;
  }
}

/**
 * Changes the type of each field of `models` with `rewriteLossyBaseRef`. Call
 * it after the enrichment of the emitter, so that the fields that the
 * enrichment adds get the rewrite too.
 *
 * It keeps each model in the list, the lossy bases also. A model that has no
 * reference to a lossy base stays the same object.
 */
export function rewriteLossyBaseFields(models: readonly Model[], lossy: LossyDiscriminatedBases): Model[] {
  return [...rewriteEach(models, (model) => rewriteModel(model, lossy))];
}

/**
 * Changes the types that the SDK decodes from the response of `op`:
 * `response`, the type of each entry of `successResponses`, and
 * `pagination.itemType`. It does not change the parameters, the request body
 * or the error responses. It returns `op` itself when there is nothing to
 * rewrite.
 */
export function rewriteLossyBaseOperation(op: Operation, lossy: LossyDiscriminatedBases): Operation {
  if (lossy.size === 0) return op;
  const response = rewriteLossyBaseRef(op.response, lossy);
  const successResponses =
    op.successResponses &&
    rewriteEach(op.successResponses, (success) => {
      const type = rewriteLossyBaseRef(success.type, lossy);
      return type === success.type ? success : { ...success, type };
    });
  const itemType = op.pagination && rewriteLossyBaseRef(op.pagination.itemType, lossy);

  if (response === op.response && successResponses === op.successResponses && itemType === op.pagination?.itemType) {
    return op;
  }
  const rewritten: Operation = { ...op, response };
  if (successResponses) rewritten.successResponses = [...successResponses];
  if (op.pagination && itemType) rewritten.pagination = { ...op.pagination, itemType };
  return rewritten;
}

/**
 * Returns a context in which the models and the operations refer to the
 * variants: `spec.models` (see `rewriteLossyBaseFields`), each operation of
 * `spec.services` (see `rewriteLossyBaseOperation`), and `resolvedOperations`.
 * Each resolved operation refers to the operation object and the service
 * object that the new `spec.services` has.
 *
 * It changes no other type reference of the context, such as the payload of
 * a webhook. For such a reference, call `rewriteLossyBaseRef`.
 *
 * It returns `ctx` itself when `lossy` is empty.
 */
export function rewriteLossyBasesInContext(ctx: EmitterContext, lossy: LossyDiscriminatedBases): EmitterContext {
  if (lossy.size === 0) return ctx;

  const operations = new Map<Operation, Operation>();
  const rewriteOperation = (op: Operation): Operation => {
    let rewritten = operations.get(op);
    if (!rewritten) {
      rewritten = rewriteLossyBaseOperation(op, lossy);
      operations.set(op, rewritten);
    }
    return rewritten;
  };

  const services = new Map<Service, Service>();
  const rewriteService = (service: Service): Service => {
    let rewritten = services.get(service);
    if (!rewritten) {
      const ops = rewriteEach(service.operations, rewriteOperation);
      rewritten = ops === service.operations ? service : { ...service, operations: [...ops] };
      services.set(service, rewritten);
    }
    return rewritten;
  };

  const rewritten: EmitterContext = {
    ...ctx,
    spec: {
      ...ctx.spec,
      models: rewriteLossyBaseFields(ctx.spec.models, lossy),
      services: [...rewriteEach(ctx.spec.services, rewriteService)],
    },
  };
  if (ctx.resolvedOperations) {
    rewritten.resolvedOperations = ctx.resolvedOperations.map((resolved) => ({
      ...resolved,
      operation: rewriteOperation(resolved.operation),
      service: rewriteService(resolved.service),
    }));
  }
  return rewritten;
}

function rewriteModel(model: Model, lossy: LossyDiscriminatedBases): Model {
  const fields = rewriteEach(model.fields, (field) => {
    const type = rewriteLossyBaseRef(field.type, lossy);
    return type === field.type ? field : { ...field, type };
  });
  return fields === model.fields ? model : { ...model, fields: [...fields] };
}

/** A new union for one reference, so that no two references share an object. */
function copyUnion(union: DiscriminatedBaseUnion): DiscriminatedBaseUnion {
  return {
    ...union,
    variants: union.variants.map((variant) => ({ ...variant })),
    discriminator: { property: union.discriminator.property, mapping: { ...union.discriminator.mapping } },
  };
}

/** `items.map(rewrite)`, or `items` itself when `rewrite` changes no item. */
function rewriteEach<T>(items: readonly T[], rewrite: (item: T) => T): readonly T[] {
  let changed = false;
  const out = items.map((item) => {
    const rewritten = rewrite(item);
    if (rewritten !== item) changed = true;
    return rewritten;
  });
  return changed ? out : items;
}
