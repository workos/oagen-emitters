import type { EmitterContext, Model, Operation, TypeRef } from '@workos/oagen';
import { collectResponseHeaders, walkTypeRef } from '@workos/oagen';
import {
  discriminatedBaseName,
  findLossyDiscriminatedBases,
  rewriteLossyBaseFields,
  rewriteLossyBaseOperation,
  rewriteLossyBaseRef,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';
import { declaredParams } from '../shared/resolved-ops.js';

/**
 * Lossy discriminated bases in the Ruby emitter (see
 * `../shared/discriminated-base.ts`).
 *
 * A reference to a lossy base becomes the discriminated union of its
 * variants. The generators decode that union with a `case` on the
 * discriminator, as they do for `ApiKey.owner`. Thus the SDK gives the class
 * of the variant, which has each field of the payload.
 *
 * Each generator calls `variantModels` on its list of models, and
 * `variantOperation` on an operation before it reads the response type. The
 * result is the same in each entry point, because the bases come from
 * `ctx.spec.models`.
 *
 * The placement of a model in a folder of `lib/workos/` does not use the
 * rewrite. `modelDirResolver` and `assignModelsByPrimarySurface` get the
 * models as the IR has them, so no file moves.
 */

/** The lossy bases of one run. */
interface VariantPlan {
  lossy: LossyDiscriminatedBases;
  /** The lossy bases that get no class. */
  dropped: ReadonlySet<string>;
}

const plans = new WeakMap<EmitterContext, VariantPlan>();

function variantPlan(ctx: EmitterContext): VariantPlan {
  let plan = plans.get(ctx);
  if (!plan) {
    const lossy = findLossyDiscriminatedBases(ctx.spec.models);
    plan = { lossy, dropped: basesWithNoReference(ctx, lossy) };
    plans.set(ctx, plan);
  }
  return plan;
}

/**
 * The lossy bases that nothing refers to after the rewrite.
 *
 * The rewrite changes each field and each response type. It does not change
 * a request body, a parameter, an error response or a response header. A
 * base that one of them names keeps its class, as before. A base that is a
 * variant of a second base also keeps its class, because the `case` of the
 * second base makes it.
 */
function basesWithNoReference(ctx: EmitterContext, lossy: LossyDiscriminatedBases): Set<string> {
  const unused = new Set(lossy.keys());
  const keep = (ref: TypeRef | undefined): void => {
    if (ref) walkTypeRef(ref, { model: (model) => void unused.delete(model.name) });
  };
  for (const union of lossy.values()) {
    for (const variant of union.variants) keep(variant);
  }
  for (const service of ctx.spec.services) {
    for (const operation of service.operations) {
      keep(operation.requestBody);
      for (const param of declaredParams(operation)) keep(param.type);
      for (const error of operation.errors) keep(error.type);
      for (const header of collectResponseHeaders(operation)) keep(header.type);
      for (const field of operation.pagination?.envelopeFields ?? []) keep(field.type);
    }
  }
  return unused;
}

/**
 * The names of the lossy bases that get no class. No type refers to them
 * after the rewrite, so the SDK does not get a class that no method returns.
 */
export function droppedBases(ctx: EmitterContext): ReadonlySet<string> {
  return variantPlan(ctx).dropped;
}

/**
 * The models that the SDK has, from `models`: each field that refers to a
 * lossy base refers to the union of its variants, and a base that gets no
 * class is not in the list.
 *
 * Call it after the enrichment of the emitter. A second call on its result
 * changes nothing. It returns `models` itself when the spec has no lossy
 * base.
 */
export function variantModels(models: readonly Model[], ctx: EmitterContext): Model[] {
  const { lossy, dropped } = variantPlan(ctx);
  if (lossy.size === 0) return models as Model[];
  return rewriteLossyBaseFields(models, lossy).filter((model) => !dropped.has(model.name));
}

/**
 * `op` with a response that refers to the variants of each lossy base. The
 * parameters and the request body stay the same. It returns `op` itself when
 * there is nothing to rewrite.
 *
 * The result is a copy. Find the resolved operation with the operation that
 * the context has, not with the result.
 */
export function variantOperation(op: Operation, ctx: EmitterContext): Operation {
  return rewriteLossyBaseOperation(op, variantPlan(ctx).lossy);
}

/** `ref` with the union of the variants in the place of each lossy base. */
export function variantRef(ref: TypeRef, ctx: EmitterContext): TypeRef {
  return rewriteLossyBaseRef(ref, variantPlan(ctx).lossy);
}

/** True for the union that replaces a reference to a lossy base. */
export function isVariantUnion(ref: TypeRef): boolean {
  return ref.kind === 'union' && discriminatedBaseName(ref) !== undefined;
}

/** True when `ref` holds the union of a lossy base, at each depth. */
export function holdsVariantUnion(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'union':
      return isVariantUnion(ref) || ref.variants.some(holdsVariantUnion);
    case 'nullable':
      return holdsVariantUnion(ref.inner);
    case 'array':
      return holdsVariantUnion(ref.items);
    case 'map':
      return holdsVariantUnion(ref.valueType);
    default:
      return false;
  }
}
