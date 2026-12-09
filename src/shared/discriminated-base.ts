import type { EmitterContext, Model, Operation, Service, TypeRef, UnionType } from '@workos/oagen';
import {
  collectModelRefs,
  collectRequestBodyTypes,
  collectResponseBodyTypes,
  collectResponseHeaders,
  collectWebhookTypeRefs,
} from '@workos/oagen';
import { enrichmentReadsVariants } from './model-utils.js';
import { declaredParams } from './resolved-ops.js';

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
 * for a discriminated union decodes the reference to the correct variant, in
 * each position where the emitter has such code (see step 6).
 *
 * How to use this file in an emitter:
 *
 * 1. Get the view of the run in each entry point:
 *    `const view = lossyBaseViewOf(ctx)`. `view.lossy` has the bases, and
 *    `view.ctx` is the context after the rewrite. The view comes from
 *    `ctx.spec.models`, and not from the list that the entry point got. Thus
 *    each entry point gets the same view.
 * 2. In `generateModels`, do the enrichment of the emitter first
 *    (`enrichModelsFromSpec`, a flatten step). Then call
 *    `rewriteLossyBaseFields(models, view.lossy)` and write the result.
 * 3. In each other entry point (`generateResources`, `generateClient`,
 *    `generateTests`), rewrite the argument that the entry point got. Call
 *    `rewriteLossyBaseFields(spec.models, view.lossy)` for its models. Call
 *    `rewriteLossyBaseOperation(op, view.lossy)` for each operation of its
 *    services. Write files for the models and the services of that argument
 *    only.
 *
 *    Do not replace the argument with the lists of `ctx.spec` or of
 *    `view.ctx.spec`. The engine gives each entry point the lists of the
 *    run: the models that the run writes, and the services of its surface.
 *    On a scoped run (`--services`) these lists are smaller than the lists
 *    of `ctx.spec`. An emitter that writes from `ctx.spec` then writes
 *    fixtures and tests for models that the run does not write.
 *
 *    Give the generators `view.ctx` for each lookup: a model by its name, or
 *    the resolved operation of an operation. For one type reference, call
 *    `rewriteLossyBaseRef(ref, view.lossy)`.
 * 4. Make a decision about the base model. `view.lossy.has(model.name)` is
 *    `true` for a base model. After the rewrite, no field and no response
 *    refers to a base. A parameter, a request body or an error can still
 *    name it, because the rewrite does not change them. An emitter that
 *    writes no type for a base must keep each base that a type still names
 *    (`referencedLossyBases`). `view.unreferenced` has the bases that it can
 *    drop, and `view.prunedCtx` is `view.ctx` without their models.
 * 5. To give a union type the name of its base, call
 *    `discriminatedBaseName(union)`.
 * 6. Make sure that the emitter decodes a union in each position where a
 *    spec can have a reference: a field, a response, the items of an array
 *    response, the values of a map response, and the items of a page. The
 *    rewrite changes the type in each position, but it does not add the code
 *    that decodes it. An emitter with no such code for one position gives
 *    the raw value there. `docs/sdk-architecture/<language>.md` tells the
 *    positions that an emitter does not decode.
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

/**
 * The lossy bases that a type still names after the rewrite. An emitter must
 * keep the type of each of them. It can write no type for each other base:
 * no generated code names it.
 *
 * `ctx` is the context of the run, before the rewrite. `lossy` are the bases
 * that the emitter rewrites: all the bases of the run, or a part of them.
 *
 * The rewrite changes the type of each field of each model. For an operation
 * it changes `response`, the type of each entry of `successResponses`, and
 * `pagination.itemType`. Thus only these inputs can name a base after the
 * rewrite, and the function reads each of them:
 *
 * 1. The variants of each union of `lossy`. A base can be a variant of a
 *    second base. The rewrite copies the variants of a union as they are,
 *    and the code that decodes the union names the type of each variant.
 *    This input also covers each field: after the rewrite, a field names a
 *    base as a variant only. That is also true for a field that the
 *    enrichment of an emitter adds, which `ctx.spec.models` does not have.
 * 2. `Model.variants` of each model (a named `oneOf`). The rewrite changes
 *    the fields of a model only.
 * 3. The types of an operation that the rewrite does not change: each
 *    parameter in each location, the request body, the body of each other
 *    request media type, the body of each error, each envelope field of a
 *    page, each response header, each secondary and fallback response body,
 *    and each callback. A method signature, a request type, an error type or
 *    the reader of a header can name these types.
 * 4. The types of each webhook: its payload and its parameters. The rewrite
 *    does not change a webhook, and an emitter can write the type of an
 *    event from the payload.
 *
 * The `bases` of a model and the `inheritedFrom` of a field are not inputs.
 * They tell where a field comes from, and no emitter writes a type from them.
 *
 * Do not give this function the context after the rewrite. In that context,
 * the content entry of a response (`responseContents`) is not the same
 * object as `response`, so oagen reads it as a secondary body that names the
 * base.
 */
export function referencedLossyBases(ctx: EmitterContext, lossy: LossyDiscriminatedBases): Set<string> {
  const referenced = new Set<string>();
  if (lossy.size === 0) return referenced;
  const read = (ref: TypeRef | undefined): void => {
    if (!ref) return;
    for (const name of collectModelRefs(ref)) {
      if (lossy.has(name)) referenced.add(name);
    }
  };

  for (const union of lossy.values()) union.variants.forEach(read);
  for (const model of ctx.spec.models) (model.variants ?? []).forEach(read);
  for (const service of ctx.spec.services) {
    for (const op of service.operations) typesThatTheRewriteKeeps(op).forEach(read);
  }
  for (const webhook of ctx.spec.webhooks ?? []) collectWebhookTypeRefs(webhook).forEach(read);
  return referenced;
}

/**
 * The types of `op` that `rewriteLossyBaseOperation` does not change. When
 * that function changes a new type, remove the type from this list.
 */
function typesThatTheRewriteKeeps(op: Operation): Array<TypeRef | undefined> {
  return [
    ...declaredParams(op).map((param) => param.type),
    op.requestBody,
    ...collectRequestBodyTypes(op).map((body) => body.type),
    ...op.errors.map((error) => error.type),
    ...(op.pagination?.envelopeFields ?? []).map((field) => field.type),
    ...collectResponseHeaders(op).map((header) => header.type),
    ...collectResponseBodyTypes(op).map((body) => body.type),
    ...(op.callbacks ?? []).flatMap((callback) => collectWebhookTypeRefs(callback)),
  ];
}

/** The lossy discriminated bases of a run, and the context of the run after the rewrite. */
export interface LossyBaseView {
  /** The lossy discriminated bases of the run (`findLossyDiscriminatedBases`). */
  readonly lossy: LossyDiscriminatedBases;
  /**
   * The bases that no type names after the rewrite: each base of `lossy` that
   * `referencedLossyBases` does not have. An emitter can write no type for
   * them.
   */
  readonly unreferenced: ReadonlySet<string>;
  /**
   * The context after the rewrite (`rewriteLossyBasesInContext`). It has each
   * model of the run, the lossy bases also.
   */
  readonly ctx: EmitterContext;
  /**
   * `ctx` without the models of `unreferenced`. It is for an emitter that
   * writes no type for such a base.
   */
  readonly prunedCtx: EmitterContext;
}

const views = new WeakMap<EmitterContext, LossyBaseView>();

/**
 * The view of `ctx`: its lossy bases, and its context after the rewrite.
 *
 * The function keeps the view of each context. Thus each entry point of an
 * emitter gets the same objects for one `ctx`, and the spec is read one time.
 * An emitter must not keep a copy of this memo.
 *
 * A context that the view gives (`view.ctx`, `view.prunedCtx`) has the same
 * view. Thus a generator that got one of them can call this function again.
 * Without this rule, the call finds no base in `view.prunedCtx`, because that
 * context does not have the base models.
 *
 * `view.ctx` and `view.prunedCtx` are `ctx` itself when the run has no lossy
 * base. Thus the output of an emitter stays the same for such a run.
 */
export function lossyBaseViewOf(ctx: EmitterContext): LossyBaseView {
  let view = views.get(ctx);
  if (!view) {
    view = new ContextView(ctx);
    views.set(ctx, view);
  }
  return view;
}

/**
 * The view of one context. It makes each part at the first read. Thus an
 * emitter that reads `lossy` only does not do the rewrite, and does not read
 * the operations.
 */
class ContextView implements LossyBaseView {
  readonly lossy: LossyDiscriminatedBases;
  private readonly source: EmitterContext;
  private rewritten: EmitterContext | undefined;
  private dropped: ReadonlySet<string> | undefined;
  private pruned: EmitterContext | undefined;

  constructor(source: EmitterContext) {
    this.source = source;
    this.lossy = findLossyDiscriminatedBases(source.spec.models);
  }

  get unreferenced(): ReadonlySet<string> {
    if (!this.dropped) {
      const referenced = referencedLossyBases(this.source, this.lossy);
      this.dropped = new Set([...this.lossy.keys()].filter((name) => !referenced.has(name)));
    }
    return this.dropped;
  }

  get ctx(): EmitterContext {
    if (!this.rewritten) {
      this.rewritten = rewriteLossyBasesInContext(this.source, this.lossy);
      views.set(this.rewritten, this);
    }
    return this.rewritten;
  }

  get prunedCtx(): EmitterContext {
    if (!this.pruned) {
      const rewritten = this.ctx;
      const unreferenced = this.unreferenced;
      this.pruned =
        unreferenced.size === 0
          ? rewritten
          : {
              ...rewritten,
              spec: { ...rewritten.spec, models: rewritten.spec.models.filter((m) => !unreferenced.has(m.name)) },
            };
      views.set(this.pruned, this);
    }
    return this.pruned;
  }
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
