import type { EmitterContext, Model, Operation, TypeRef } from '@workos/oagen';
import {
  discriminatedBaseName,
  lossyBaseViewOf,
  rewriteLossyBaseFields,
  rewriteLossyBaseOperation,
  rewriteLossyBaseRef,
} from '../shared/discriminated-base.js';

/**
 * Lossy discriminated bases in the Ruby emitter (see
 * `../shared/discriminated-base.ts`).
 *
 * A reference to a lossy base becomes the discriminated union of its
 * variants. The generators decode that union with a `case` on the
 * discriminator, as they do for `ApiKey.owner`. Thus a field, a response,
 * each item of an array response and each item of a page give the class of
 * the variant, which has each field of the payload. A response that is a map
 * of a lossy base is not decoded: the method returns the parsed JSON.
 *
 * Each generator calls `variantModels` on its list of models, and
 * `variantOperation` on an operation before it reads the response type. The
 * result is the same in each entry point, because the bases come from the
 * view of the run (`lossyBaseViewOf`).
 *
 * A base that no type names after the rewrite gets no class
 * (`view.unreferenced`), so the SDK does not get a class that no method
 * returns. A base that a type still names keeps its class, as before. A
 * request body, a parameter or a variant of a second base can name it (see
 * `referencedLossyBases`).
 *
 * The placement of a model in a folder of `lib/workos/` does not use the
 * rewrite. `modelDirResolver` and `assignModelsByPrimarySurface` get the
 * models as the IR has them, so no file moves.
 */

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
  const { lossy, unreferenced } = lossyBaseViewOf(ctx);
  if (lossy.size === 0) return models as Model[];
  return rewriteLossyBaseFields(models, lossy).filter((model) => !unreferenced.has(model.name));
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
  return rewriteLossyBaseOperation(op, lossyBaseViewOf(ctx).lossy);
}

/** `ref` with the union of the variants in the place of each lossy base. */
export function variantRef(ref: TypeRef, ctx: EmitterContext): TypeRef {
  return rewriteLossyBaseRef(ref, lossyBaseViewOf(ctx).lossy);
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
