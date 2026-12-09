import type { ApiSpec, EmitterContext, Model, ResolvedWrapper, TypeRef } from '@workos/oagen';
import { collectModelRefs, collectOperationTypeRefs, collectWebhookTypeRefs } from '@workos/oagen';
import {
  findLossyDiscriminatedBases,
  rewriteLossyBaseFields,
  rewriteLossyBaseRef,
  rewriteLossyBasesInContext,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';

/**
 * The view of a run in which each reference to a lossy discriminated base is
 * the discriminated union of its variants (see `discriminated-base.ts`).
 *
 * A schema `allOf [base, { discriminator, oneOf }]` has an IR model with the
 * fields of the base only. A struct of that model drops each field that only
 * a variant has. The union has the full variant models, and the registry
 * gives it an enum that reads the discriminator
 * (`UnionRegistry.readsDiscriminator`). Thus the SDK decodes the reference to
 * the struct of the variant.
 */
export interface VariantView {
  /** The lossy discriminated bases of the run. */
  lossy: LossyDiscriminatedBases;
  /**
   * The bases that get no struct. After the rewrite, no field and no response
   * refers to a base. A base stays only when a type that the rewrite does not
   * change refers to it: a parameter, a request body or an error.
   */
  dropped: ReadonlySet<string>;
  /** The context that the generators read. It is the context of the run when the spec has no lossy base. */
  ctx: EmitterContext;
}

const NO_LOSSY_BASES: LossyDiscriminatedBases = new Map();

const views = new WeakMap<EmitterContext, VariantView>();
const lossyOfViewContext = new WeakMap<EmitterContext, LossyDiscriminatedBases>();

/** The view of `ctx`. Each entry point of the emitter gets the same view for one `ctx`. */
export function variantView(ctx: EmitterContext): VariantView {
  let view = views.get(ctx);
  if (!view) {
    const lossy = findLossyDiscriminatedBases(ctx.spec.models);
    view = { lossy, dropped: new Set(), ctx };
    if (lossy.size > 0) {
      const rewritten = rewriteLossyBasesInContext(ctx, lossy);
      const dropped = unreferencedBases(rewritten, lossy);
      const models = rewritten.spec.models.filter((model) => !dropped.has(model.name));
      view = { lossy, dropped, ctx: { ...rewritten, spec: { ...rewritten.spec, models } } };
      lossyOfViewContext.set(view.ctx, lossy);
    }
    views.set(ctx, view);
  }
  return view;
}

/**
 * `models` as the SDK has them: each field refers to the variants, and the
 * list has no dropped base. Call it after the enrichment of the emitter, so
 * that the fields that the enrichment adds get the rewrite too.
 */
export function modelsOfView(models: readonly Model[], view: VariantView): Model[] {
  return rewriteLossyBaseFields(models, view.lossy).filter((model) => !view.dropped.has(model.name));
}

/**
 * `spec` with the models of `modelsOfView`. An entry point gets the spec of
 * its own surface, which a `--services` run makes smaller than `ctx.spec`.
 * Thus the view changes the spec that the entry point got.
 */
export function specOfView(spec: ApiSpec, view: VariantView): ApiSpec {
  if (view.lossy.size === 0) return spec;
  return { ...spec, models: modelsOfView(spec.models, view) };
}

/**
 * The type that a wrapper method decodes its response into, or `undefined`
 * when the wrapper names no response model. `ctx` is the context of a view:
 * a response model that is a lossy discriminated base gives the union of its
 * variants. For another context, the result is the model itself.
 */
export function wrapperResponseRef(wrapper: ResolvedWrapper, ctx: EmitterContext): TypeRef | undefined {
  if (!wrapper.responseModelName) return undefined;
  const lossy = lossyOfViewContext.get(ctx) ?? NO_LOSSY_BASES;
  return rewriteLossyBaseRef({ kind: 'model', name: wrapper.responseModelName }, lossy);
}

/** The lossy bases that no type of `ctx` names. `ctx` is the context after the rewrite. */
function unreferencedBases(ctx: EmitterContext, lossy: LossyDiscriminatedBases): Set<string> {
  const unreferenced = new Set(lossy.keys());
  const keep = (ref: TypeRef): void => {
    for (const name of collectModelRefs(ref)) unreferenced.delete(name);
  };
  for (const model of ctx.spec.models) for (const field of model.fields) keep(field.type);
  for (const service of ctx.spec.services) {
    for (const op of service.operations) collectOperationTypeRefs(op).forEach(keep);
  }
  for (const webhook of ctx.spec.webhooks ?? []) collectWebhookTypeRefs(webhook).forEach(keep);
  return unreferenced;
}
