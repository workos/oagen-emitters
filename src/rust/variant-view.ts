import type { ApiSpec, EmitterContext, Model, ResolvedWrapper, TypeRef } from '@workos/oagen';
import {
  lossyBaseViewOf,
  rewriteLossyBaseFields,
  rewriteLossyBaseRef,
  type LossyBaseView,
} from '../shared/discriminated-base.js';

/**
 * The parts of the view of a run that only the Rust emitter has. The view
 * itself is `lossyBaseViewOf` of `discriminated-base.ts`: in it, each
 * reference to a lossy discriminated base is the discriminated union of its
 * variants.
 *
 * A schema `allOf [base, { discriminator, oneOf }]` has an IR model with the
 * fields of the base only. A struct of that model drops each field that only
 * a variant has. The union has the full variant models, and the registry
 * gives it an enum that reads the discriminator
 * (`UnionRegistry.readsDiscriminator`). Thus the SDK decodes the reference to
 * the struct of the variant.
 *
 * The generators read `view.prunedCtx`. A base that no type names after the
 * rewrite gets no struct (`view.unreferenced`). A base stays only when a type
 * that the rewrite does not change refers to it: a parameter, a request body
 * or an error (see `referencedLossyBases`).
 */

/**
 * `models` as the SDK has them: each field refers to the variants, and the
 * list has no dropped base. Call it after the enrichment of the emitter, so
 * that the fields that the enrichment adds get the rewrite too.
 */
export function modelsOfView(models: readonly Model[], view: LossyBaseView): Model[] {
  return rewriteLossyBaseFields(models, view.lossy).filter((model) => !view.unreferenced.has(model.name));
}

/**
 * `spec` with the models of `modelsOfView`. An entry point gets the spec of
 * its own surface, which a `--services` run makes smaller than `ctx.spec`.
 * Thus the view changes the spec that the entry point got.
 */
export function specOfView(spec: ApiSpec, view: LossyBaseView): ApiSpec {
  if (view.lossy.size === 0) return spec;
  return { ...spec, models: modelsOfView(spec.models, view) };
}

/**
 * The type that a wrapper method decodes its response into, or `undefined`
 * when the wrapper names no response model. `ctx` is the context that the
 * generators read (`view.prunedCtx`): a response model that is a lossy
 * discriminated base gives the union of its variants. For another context,
 * the result is the model itself, because the operations of that context do
 * not refer to the variants.
 */
export function wrapperResponseRef(wrapper: ResolvedWrapper, ctx: EmitterContext): TypeRef | undefined {
  if (!wrapper.responseModelName) return undefined;
  const response: TypeRef = { kind: 'model', name: wrapper.responseModelName };
  const view = lossyBaseViewOf(ctx);
  return ctx === view.prunedCtx ? rewriteLossyBaseRef(response, view.lossy) : response;
}
