import type { EmitterContext, Model, TypeRef } from '@workos/oagen';
import {
  findLossyDiscriminatedBases,
  type DiscriminatedBaseUnion,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';

/**
 * Variant dispatchers.
 *
 * A lossy discriminated base (`../shared/discriminated-base.ts`) is a model
 * that has the fields of its base object only. The API sends one of its
 * variants, and each variant is a full model of the IR.
 *
 * The Node SDK gives one name to a discriminated component: a type alias for
 * the union of its variants, and one deserializer that selects the variant
 * (`ConnectApplication`, see `discriminated-models.ts`). Thus the Node emitter
 * does not change a reference to a lossy base into an inline union, as
 * `rewriteLossyBaseRef` does. A reference keeps the name of the base, and the
 * base itself becomes a variant dispatcher:
 *
 * - Its interface file has `type Base = VariantA | VariantB` and the same
 *   alias for the wire types.
 * - Its serializer file has `deserializeBase`, which reads the discriminator
 *   property and calls the deserializer of the variant. A value that the
 *   mapping does not have stays as the API sent it.
 *
 * A field, an array item, a nullable and an operation response already call
 * `deserializeBase` by name. Each variant is an ordinary model, so the
 * emitter writes its interface, its serializer, its fixture and its tests as
 * it does for each other model.
 *
 * `markVariantDispatchers` gives the model of the base its variants
 * (`Model.variants`). The functions of oagen that walk the types of a model
 * read that key, so each variant is reachable from the base and goes to the
 * service of the base. The walks of this emitter read `dispatchedVariants`.
 */

/** A model that `markVariantDispatchers` changed. */
type VariantDispatcher = Model & { variantDispatch?: DiscriminatedBaseUnion };

const lossyBasesByContext = new WeakMap<EmitterContext, LossyDiscriminatedBases>();
const dispatcherNamesByContext = new WeakMap<EmitterContext, ReadonlySet<string>>();

/**
 * The lossy discriminated bases of a run. Each entry point of the emitter
 * gets the same result, because the result comes from `ctx.spec.models`.
 */
export function lossyBasesOf(ctx: EmitterContext): LossyDiscriminatedBases {
  let lossy = lossyBasesByContext.get(ctx);
  if (!lossy) {
    lossy = findLossyDiscriminatedBases(ctx.spec.models);
    lossyBasesByContext.set(ctx, lossy);
  }
  return lossy;
}

/**
 * Makes each lossy base of `models` a variant dispatcher. The model keeps its
 * name, its fields and its discriminator, and gets the variants of the union.
 *
 * It returns `models` itself when there is no lossy base, so the output of
 * the emitter stays the same for a spec that has none.
 */
export function markVariantDispatchers(models: readonly Model[], lossy: LossyDiscriminatedBases): Model[] {
  if (lossy.size === 0) return models as Model[];
  let changed = false;
  const marked = models.map((model) => {
    const union = lossy.get(model.name);
    if (!union || variantDispatchOf(model)) return model;
    changed = true;
    const dispatcher: VariantDispatcher = {
      ...model,
      variants: union.variants,
      compositionKind: 'oneOf',
      variantDispatch: union,
    };
    return dispatcher;
  });
  return changed ? marked : (models as Model[]);
}

/** The union that a variant dispatcher selects from, or `undefined` for each other model. */
export function variantDispatchOf(model: Model): DiscriminatedBaseUnion | undefined {
  return (model as VariantDispatcher).variantDispatch;
}

/**
 * The variants of a variant dispatcher, and no type for each other model. A
 * walk of the model graph adds them to the field types of the model.
 *
 * A model of the IR can have `variants` of its own (a named `oneOf`). This
 * function does not return those: the emitter writes such a model from its
 * merged fields, and a walk that follows them gives the SDK more files.
 */
export function dispatchedVariants(model: Model): readonly TypeRef[] {
  return variantDispatchOf(model)?.variants ?? [];
}

/** Whether the model `name` of `ctx.spec.models` is a variant dispatcher. */
export function isVariantDispatcher(name: string, ctx: EmitterContext): boolean {
  let names = dispatcherNamesByContext.get(ctx);
  if (!names) {
    names = new Set(ctx.spec.models.filter((model) => variantDispatchOf(model)).map((model) => model.name));
    dispatcherNamesByContext.set(ctx, names);
  }
  return names.has(name);
}

/**
 * Whether `ref` holds a variant dispatcher: the model itself, the inner type
 * of a nullable, the items of an array or the values of a map.
 */
export function holdsVariantDispatcher(ref: TypeRef, ctx: EmitterContext): boolean {
  switch (ref.kind) {
    case 'model':
      return isVariantDispatcher(ref.name, ctx);
    case 'nullable':
      return holdsVariantDispatcher(ref.inner, ctx);
    case 'array':
      return holdsVariantDispatcher(ref.items, ctx);
    case 'map':
      return holdsVariantDispatcher(ref.valueType, ctx);
    default:
      return false;
  }
}

/** The names of the variant models of `union`, each one time, in the sequence of the mapping. */
export function variantNames(union: DiscriminatedBaseUnion): string[] {
  const names: string[] = [];
  for (const variant of union.variants) {
    if (variant.kind === 'model' && !names.includes(variant.name)) names.push(variant.name);
  }
  return names;
}

/** The lines of `export type <name> = A | B;`, with each member one time. */
export function unionAliasLines(name: string, members: readonly string[]): string[] {
  const unique = [...new Set(members)];
  if (unique.length === 1) return [`export type ${name} = ${unique[0]};`];
  return [
    `export type ${name} =`,
    ...unique.map((member, index) => `  | ${member}${index === unique.length - 1 ? ';' : ''}`),
  ];
}
