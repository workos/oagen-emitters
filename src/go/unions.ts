import type { EmitterContext, Enum, GeneratedFile, Model, TypeRef, UnionType } from '@workos/oagen';
import { className, fieldName } from './naming.js';
import { goStringLiteral, goStructTag } from './strings.js';
import { isModelInScope, isScopedRun } from '../shared/resolved-ops.js';
import { readPriorFile, parseFlatGoBlocks } from './flat-merge.js';
import { skippedModelNames } from './skipped-models.js';
import { catchAllHashMark } from '../shared/model-utils.js';
import { discriminatedBaseName } from '../shared/discriminated-base.js';

/**
 * Go has no sum types, so a discriminated `oneOf` on a model field is emitted
 * as a *sealed wrapper*: a struct carrying the discriminator value plus one
 * nil-able pointer per variant, with an `UnmarshalJSON` that switches on the
 * discriminator and decodes the payload into the matching field.
 *
 * The alternative — rendering the union as its first variant — silently drops
 * every field that only exists on a later variant, and cannot represent a
 * shared field whose type differs across variants (`value` as
 * `boolean | string | number` keyed on `value_type`). The wrapper keeps each
 * variant in its own typed field, so no variant loses data and no payload is
 * decoded into the wrong Go type.
 *
 * Scope is deliberately **model fields only**. Per-operation error unions
 * (`Error400` and friends) are also discriminated, but the parser names every
 * one of their leading variants after the status code, so dozens of unrelated
 * unions would claim a single wrapper name. Naming those needs operation
 * context the IR doesn't attach to a `TypeRef`; they keep collapsing to their
 * first variant exactly as before.
 *
 * The one exception is the union of a *lossy discriminated base* (see
 * `../shared/discriminated-base.ts`): a schema that is `allOf [base, { oneOf }]`
 * with a discriminator. The emitter changes each reference to such a schema
 * into the union of its variants. That union has the name of the schema, so
 * it gets a wrapper also when only an operation returns it
 * ({@link responseUnion}).
 *
 * {@link prepareGoUnions} resolves the wrapper set once per run and every other
 * entry point reads that registry, so the type map, the flatten opt-out, and
 * the rendered file can never disagree about which unions have a wrapper.
 */

/** One variant arm of a discriminated union wrapper. */
export interface UnionArm {
  /** Discriminator value on the wire that selects this arm. */
  value: string;
  /** IR model name of the variant payload. */
  modelName: string;
  /** Exported Go field / accessor suffix, derived from the wire value. */
  field: string;
  /** Go type of the variant payload. */
  goType: string;
  /** Name of the generated discriminator constant for this arm. */
  constName: string;
}

/** A discriminated union wrapper to emit. */
export interface GoUnion {
  /** Go type name of the wrapper struct. */
  name: string;
  /** Wire name of the discriminator property. */
  property: string;
  /** Exported Go field name holding the discriminator. */
  discriminatorField: string;
  /** Go named-string type enumerating the discriminator values. */
  discriminatorType: string;
  arms: UnionArm[];
  /**
   * Name of the wrapper this one is declared as an alias of. Set when another
   * union of this run has the same discriminator and structurally identical
   * variants, so that the two are one Go type (as `models.go` does for
   * structurally identical structs).
   */
  aliasOf?: string;
  /**
   * Whether a scoped run writes this wrapper from the current spec. A wrapper
   * that no selected service reaches keeps its text from the prior
   * `unions.go`. Always true on a full run.
   */
  inScope: boolean;
}

/**
 * Wrappers resolved for the current run, keyed by {@link unionSignature}.
 * Reset by {@link prepareGoUnions}; empty until then, so any entry point that
 * runs without it degrades to the pre-wrapper behavior rather than emitting a
 * reference to a type that was never generated. Mirrors the per-run registry
 * the Rust emitter keeps for its synthesised oneOf enums.
 */
let registry = new Map<string, GoUnion>();

/** The context of the run that filled {@link registry}. */
let registryOwner: EmitterContext | undefined;

/**
 * Whether {@link registry} holds the wrappers of the run of `ctx`. The
 * registry is one for the process, so another run can fill it between two
 * entry points of one run.
 */
export function ownsUnionRegistry(ctx: EmitterContext): boolean {
  return registryOwner === ctx;
}

/**
 * Whether a union has the shape a wrapper can represent. Necessary but not
 * sufficient — {@link prepareGoUnions} also has to be able to name it
 * unambiguously. Use {@link hasUnionWrapper} to ask whether one was actually
 * generated.
 */
export function isWrappableDiscriminatedUnion(ref: UnionType): boolean {
  // allOf is inheritance, not an exclusive union — it keeps collapsing to its
  // first member.
  if (ref.compositionKind === 'allOf') return false;
  const disc = ref.discriminator;
  if (!disc || Object.keys(disc.mapping).length === 0) return false;
  if (ref.variants.length === 0) return false;
  // Every variant must be a named model: the wrapper gives each arm a typed
  // field, which requires a struct to point at. Untagged primitive unions
  // carry no discriminator and never reach here, but guard anyway.
  return ref.variants.every((v) => v.kind === 'model');
}

/** Methods every wrapper has. No field of the wrapper can take these names. */
const WRAPPER_METHODS = ['MarshalJSON', 'UnmarshalJSON'];

/** Unexported helper that `unions.go` declares once for all wrappers. */
const MARSHAL_VARIANT = 'marshalUnionVariant';

/** IR name of the union's first variant model. */
function firstVariantName(ref: UnionType): string | null {
  const first = ref.variants.find((v) => v.kind === 'model');
  return first && first.kind === 'model' ? first.name : null;
}

/**
 * Name a wrapper would take. Single-variant unions get one too: emitting the
 * wrapper up front makes adding a second variant later a purely additive change
 * to the generated SDK rather than a type replacement.
 *
 * The union of a lossy discriminated base takes the name of the base. The
 * spec gives that name to the schema, and the first variant is only one of
 * the values of the discriminator.
 */
function baseWrapperName(ref: UnionType): string | null {
  const base = discriminatedBaseName(ref);
  if (base) return `${className(base)}Union`;
  const first = firstVariantName(ref);
  return first ? `${className(first)}Union` : null;
}

/** Go type name of a union's wrapper, or null when this run generated none. */
export function unionWrapperName(ref: UnionType): string | null {
  if (!isWrappableDiscriminatedUnion(ref)) return null;
  return registry.get(unionSignature(ref))?.name ?? null;
}

/** Whether this union is emitted as a wrapper (so the flatten must skip it). */
export function hasUnionWrapper(ref: UnionType): boolean {
  return unionWrapperName(ref) !== null;
}

/**
 * The wrapper that the response of an operation decodes into, or null.
 *
 * `ref` is the type of the response, or the type of one item of a page. The
 * function looks through a nullable and through the items of an array. Only
 * the union of a lossy discriminated base gives a wrapper here. Each other
 * union response keeps the type of its first variant, as before (see the note
 * at the top of this file).
 */
export function responseUnion(ref: TypeRef | undefined): GoUnion | null {
  let bare = ref;
  if (bare?.kind === 'nullable') bare = bare.inner;
  if (bare?.kind === 'array') bare = bare.items.kind === 'nullable' ? bare.items.inner : bare.items;
  if (bare?.kind !== 'union' || !discriminatedBaseName(bare) || !isWrappableDiscriminatedUnion(bare)) return null;
  return registry.get(unionSignature(bare)) ?? null;
}

/**
 * The arm of `union` that a test reads: the first one. The fixture of its
 * variant model is a payload of the union, because the model has the value of
 * the discriminator as a literal. Null for a union that has no arm.
 */
export function fixtureArm(union: GoUnion): UnionArm | null {
  return union.arms[0] ?? null;
}

/**
 * Stable identity of a union: two refs with the same signature share a wrapper.
 * The union of a lossy discriminated base has the base in its signature, so
 * that two bases with the same variants each get the wrapper of their name.
 */
function unionSignature(ref: UnionType): string {
  return JSON.stringify({
    property: ref.discriminator?.property ?? null,
    mapping: ref.discriminator?.mapping ?? null,
    variants: ref.variants.map((v) => (v.kind === 'model' ? v.name : v.kind)),
    base: discriminatedBaseName(ref),
  });
}

/** Visit every union node reachable from a TypeRef. */
function forEachUnion(ref: TypeRef, visit: (union: UnionType) => void): void {
  switch (ref.kind) {
    case 'union':
      visit(ref);
      for (const v of ref.variants) forEachUnion(v, visit);
      break;
    case 'array':
      forEachUnion(ref.items, visit);
      break;
    case 'nullable':
      forEachUnion(ref.inner, visit);
      break;
    case 'map':
      if (ref.keyType) forEachUnion(ref.keyType, visit);
      forEachUnion(ref.valueType, visit);
      break;
    default:
      break;
  }
}

/** A wrappable union and the models that have a field of that type. */
interface Candidate {
  union: UnionType;
  containers: string[];
}

/**
 * Decides, in a scoped run, whether a union that has no wrapper on disk yet
 * can take one now.
 *
 * A scoped run rewrites only the models the selected services reach; every
 * other model keeps its text from the prior `models.go`. Before the wrapper
 * existed, a union field was written as its first variant, and that variant
 * struct carried the fields of every variant. A wrapped union stops that
 * merge. So when a frozen struct still has a field of the first variant's
 * type, the union must stay merged for this run, or that struct silently
 * loses the fields of the later variants. The frozen struct can name the
 * first variant directly, or through a prior `type A = FirstVariant` alias
 * (`models.go` makes structurally identical structs aliases of one another).
 * The wrapper arrives with the first run that rewrites every such struct.
 *
 * A wrapper that is already on disk is always kept: a frozen model that names
 * it would otherwise refer to a type the run no longer writes.
 *
 * The union of a lossy discriminated base has no merged first variant: before
 * its wrapper existed, a field of that type was written as the base struct.
 * Its wrapper thus changes the shape of no struct, and the run adopts it when
 * the selected services reach the base. A frozen struct that still names the
 * base struct keeps it: `models.go` carries over each prior struct that the
 * run does not write (see `reconcileFlatBlocks`).
 */
function scopedAdoption(models: Model[], ctx: EmitterContext): (name: string, candidate: Candidate) => boolean {
  const priorUnions = new Set(
    parseSections(readPriorFile('unions.go', ctx) ?? '', UNION_SECTION_START).map((s) => s.name),
  );

  // The field lines of every struct this run leaves as it is on disk, and the
  // target of every prior alias.
  const rewritten = new Set(models.filter((m) => isModelInScope(m.name, ctx)).map((m) => className(m.name)));
  const frozenFields: string[] = [];
  const aliasTarget = new Map<string, string>();
  for (const block of parseFlatGoBlocks(readPriorFile('models.go', ctx) ?? '').blocks) {
    const lines = block.text.split('\n').filter((line) => !line.trim().startsWith('//'));
    // Only the declaration is read: a struct block also holds the methods the
    // emitter declares on the struct (the JSON methods of a model with a
    // catch-all map), after the brace that closes it. Their bodies name the
    // struct, and are no aliases.
    const closing = lines.indexOf('}');
    const code = closing === -1 ? lines : lines.slice(0, closing);
    let isAlias = false;
    for (const line of code) {
      const alias = line.match(/^\s*(?:type\s+)?(\w+)\s*=\s*(\w+)\s*$/);
      if (!alias) continue;
      isAlias = true;
      aliasTarget.set(alias[1], alias[2]);
    }
    if (isAlias || block.names.some((n) => rewritten.has(n))) continue;
    // Drop the `type Name struct {` line: a struct does not depend on itself.
    frozenFields.push(code.slice(1).join('\n'));
  }

  /** Every prior type name that is `goType`, directly or through aliases. */
  const namesOf = (goType: string): string[] => {
    const names = [goType];
    for (const alias of aliasTarget.keys()) {
      let target: string | undefined = alias;
      for (let hop = 0; target && target !== goType && hop < 8; hop++) target = aliasTarget.get(target);
      if (target === goType && alias !== goType) names.push(alias);
    }
    return names;
  };

  return (name, candidate) => {
    if (priorUnions.has(name)) return true;
    if (!reachedBySelection(candidate, ctx)) return false;
    // No struct has the merged variants of a lossy discriminated base.
    if (discriminatedBaseName(candidate.union)) return true;

    const first = firstVariantName(candidate.union);
    if (!first) return false;
    const merged = new RegExp(`\\b(?:${namesOf(className(first)).join('|')})\\b`);
    return !frozenFields.some((fields) => merged.test(fields));
  };
}

/**
 * Resolve the wrapper set for this run and return it in emit order. Call once,
 * before anything maps a TypeRef, so every consumer sees the same registry.
 *
 * `emittableModel` gates which variant models an arm may point at: in a scoped
 * run a brand-new out-of-scope model is never written to `models.go`, so an arm
 * referencing it would not compile.
 *
 * `ctx` is the run's context. With it, a scoped run adopts a new wrapper only
 * when no frozen model still depends on the merged first variant (see
 * {@link scopedAdoption}), and {@link generateUnionTests} knows that the
 * registry belongs to its run.
 *
 * `responseTypes` are the types that the operations return. Of the unions in
 * them, only the union of a lossy discriminated base becomes a candidate (see
 * the note at the top of this file).
 */
export function prepareGoUnions(
  models: Model[],
  enums: Enum[],
  emittableModel: (modelName: string) => boolean,
  ctx?: EmitterContext,
  responseTypes: readonly TypeRef[] = [],
): GoUnion[] {
  registry = new Map();
  registryOwner = ctx;

  // Candidate unions, deduplicated by signature and in first-seen order.
  const candidates = new Map<string, Candidate>();
  for (const model of models) {
    for (const field of model.fields) {
      forEachUnion(field.type, (union) => {
        if (!isWrappableDiscriminatedUnion(union)) return;
        const signature = unionSignature(union);
        const candidate = candidates.get(signature);
        if (!candidate) candidates.set(signature, { union, containers: [model.name] });
        else if (!candidate.containers.includes(model.name)) candidate.containers.push(model.name);
      });
    }
  }
  // A lossy discriminated base that only an operation returns is on no model
  // field, so it has no container.
  for (const type of responseTypes) {
    forEachUnion(type, (union) => {
      if (!discriminatedBaseName(union) || !isWrappableDiscriminatedUnion(union)) return;
      const signature = unionSignature(union);
      if (!candidates.has(signature)) candidates.set(signature, { union, containers: [] });
    });
  }
  if (candidates.size === 0) return [];

  // A wrapper name must be unambiguous. Two structurally different unions whose
  // leading variant shares a name (the `Error400` shape) cannot both own it, and
  // picking a winner would silently give the loser the wrong variants — so
  // neither is wrapped and both keep the first-variant collapse.
  const claimants = new Map<string, number>();
  for (const { union } of candidates.values()) {
    const base = baseWrapperName(union);
    if (base) claimants.set(base, (claimants.get(base) ?? 0) + 1);
  }

  // The wrapper is a new top-level declaration in the same flat package, so it
  // must not collide with a model or enum that is already declared there.
  const declared = new Set<string>([...models.map((m) => className(m.name)), ...enums.map((e) => className(e.name))]);

  const scopedCtx = ctx && isScopedRun(ctx) ? ctx : null;
  const adopt = scopedCtx ? scopedAdoption(models, scopedCtx) : null;

  for (const [signature, candidate] of candidates) {
    const { union } = candidate;
    const base = baseWrapperName(union);
    if (!base) continue;
    if (claimants.get(base) !== 1) {
      console.warn(
        `[oagen:go] ${claimants.get(base)} distinct discriminated unions would all be named "${base}"; ` +
          'emitting none of them as a wrapper. Disambiguate by renaming the leading variant of each in the spec.',
      );
      continue;
    }
    // A field and a method of one struct cannot share a name.
    if (WRAPPER_METHODS.includes(fieldName(union.discriminator!.property))) {
      console.warn(`[oagen:go] the discriminator of "${base}" has the name of a wrapper method; skipping it.`);
      continue;
    }
    if (adopt && !adopt(base, candidate)) continue;

    const inScope = !scopedCtx || reachedBySelection(candidate, scopedCtx);
    const built = buildUnion(base, union, emittableModel, inScope);
    // A wrapper that has no arm decodes no variant. A lossy discriminated
    // base then stays the base struct, which has the base fields.
    if (discriminatedBaseName(union) && built.arms.length === 0) continue;
    // Every package-level name the wrapper declares must be free: the wrapper,
    // its discriminator type, and one constant per arm.
    const clash = [built.name, built.discriminatorType, ...built.arms.map((arm) => arm.constName)].find((n) =>
      declared.has(n),
    );
    if (clash) {
      console.warn(`[oagen:go] discriminated union wrapper "${base}" would redeclare "${clash}"; skipping it.`);
      continue;
    }
    registry.set(signature, built);
  }

  aliasIdenticalUnions([...registry.values()], models);

  return [...registry.values()];
}

/**
 * Whether the services that a scoped run selects reach a union: through a
 * model that has a field of that type, or, for the union of a lossy
 * discriminated base, through the base (a field or an operation refers to it).
 */
function reachedBySelection(candidate: Candidate, ctx: EmitterContext): boolean {
  const base = discriminatedBaseName(candidate.union);
  if (base) return isModelInScope(base, ctx);
  return candidate.containers.some((c) => isModelInScope(c, ctx));
}

function buildUnion(
  name: string,
  union: UnionType,
  emittableModel: (modelName: string) => boolean,
  inScope: boolean,
): GoUnion {
  const disc = union.discriminator!;
  const discriminatorField = fieldName(disc.property);
  const discriminatorType = `${name}${discriminatorField}`;

  // Variant models the union declares, so an explicit `mapping:` entry that
  // points outside the union can't smuggle in an unrelated type.
  const variantNames = new Set(union.variants.flatMap((v) => (v.kind === 'model' ? [v.name] : [])));

  // Names the struct already uses: its discriminator field, its methods, and
  // for each arm the field and the `As*` accessor. An arm field must avoid
  // all of them (the value `as_foo` next to `foo` would otherwise make a field
  // `AsFoo` beside the method `AsFoo`), and so must its own accessor.
  const taken = new Set<string>([discriminatorField, ...WRAPPER_METHODS]);
  const arms: UnionArm[] = [];
  for (const [value, modelName] of Object.entries(disc.mapping)) {
    if (!variantNames.has(modelName)) continue;
    if (!emittableModel(modelName)) continue;

    const base = className(value);
    if (!base) continue;
    let field = base;
    for (let n = 2; taken.has(field) || taken.has(`As${field}`); n++) field = `${base}${n}`;
    taken.add(field);
    taken.add(`As${field}`);

    arms.push({
      value,
      modelName,
      field,
      goType: className(modelName),
      constName: `${discriminatorType}${field}`,
    });
  }

  return { name, property: disc.property, discriminatorField, discriminatorType, arms, inScope };
}

/**
 * Declare every union that repeats an earlier one as an alias of it.
 *
 * The spec often states one union several times under different names (the
 * owner of an API key, and the owner in each API key event). `models.go`
 * already makes the variant structs of those copies aliases of one struct; the
 * wrappers would otherwise be distinct types that hold the same structs and
 * cannot be assigned to each other.
 *
 * Two unions are the same when they have the same discriminator property and,
 * for each discriminator value, variant models with identical fields. The
 * first one in emit order keeps the struct. In a scoped run it is written from
 * the current spec whenever one of its aliases is, so that the alias never
 * points at an older shape.
 */
function aliasIdenticalUnions(unions: GoUnion[], models: Model[]): void {
  const byName = new Map(models.map((m) => [m.name, m]));
  const modelShape = (name: string): string => {
    const model = byName.get(name);
    if (!model) return `missing:${name}`;
    const catchAllMark = catchAllHashMark(model);
    return model.fields
      .map((f) => `${f.name}:${JSON.stringify(f.type)}:${f.required}${catchAllMark(f)}`)
      .sort()
      .join('|');
  };

  const canonicalByShape = new Map<string, GoUnion>();
  for (const union of unions) {
    if (union.arms.length === 0) continue;
    const shape = JSON.stringify([
      union.property,
      union.arms.map((arm) => [arm.value, modelShape(arm.modelName)]).sort(),
    ]);
    const canonical = canonicalByShape.get(shape);
    if (!canonical) {
      canonicalByShape.set(shape, union);
      continue;
    }
    union.aliasOf = canonical.name;
    if (union.inScope) canonical.inScope = true;
  }
}

function renderUnion(u: GoUnion): string {
  if (u.aliasOf) {
    return [`// ${u.name} is an alias for ${u.aliasOf}.`, `type ${u.name} = ${u.aliasOf}`].join('\n');
  }

  const l: string[] = [];
  const { name, discriminatorField: df, discriminatorType: dt } = u;
  const property = goStringLiteral(u.property);

  l.push(`// ${name} is a discriminated union: exactly one variant pointer is set,`);
  l.push(`// and ${df} says which. Use the As* accessors to read a variant safely.`);
  l.push(`type ${name} struct {`);
  l.push(`\t// ${df} identifies which variant this union holds.`);
  l.push(`\t${df} ${dt} ${goStructTag({ json: u.property })}`);
  for (const arm of u.arms) {
    l.push(`\t// ${arm.field} is set when ${df} is ${arm.constName}.`);
    l.push(`\t${arm.field} *${arm.goType} ${goStructTag({ json: '-' })}`);
  }
  l.push('');
  l.push('\t// raw retains the payload of an unrecognized discriminator value, so that');
  l.push('\t// it survives an unmarshal/marshal round trip instead of being dropped.');
  l.push('\traw json.RawMessage');
  l.push('}');
  l.push('');

  l.push(`// ${dt} identifies the variant held by ${articleFor(name)} ${name}.`);
  l.push(`type ${dt} string`);
  if (u.arms.length > 0) {
    l.push('');
    l.push('const (');
    for (const arm of u.arms) {
      l.push(`\t// ${arm.constName} selects the ${arm.goType} variant.`);
      l.push(`\t${arm.constName} ${dt} = ${goStringLiteral(arm.value)}`);
    }
    l.push(')');
  }

  // Pointer receivers with a nil check: a union field is a pointer, and it is
  // nil when the API omits the field or the caller holds a zero value. An
  // accessor on a value receiver would panic there.
  for (const arm of u.arms) {
    l.push('');
    l.push(`// As${arm.field} returns the ${arm.goType} variant and reports whether it is set.`);
    l.push(`// It is safe to call on a nil ${name}.`);
    l.push(`func (u *${name}) As${arm.field}() (*${arm.goType}, bool) {`);
    l.push('\tif u == nil {');
    l.push('\t\treturn nil, false');
    l.push('\t}');
    l.push(`\treturn u.${arm.field}, u.${arm.field} != nil`);
    l.push('}');
  }

  l.push('');
  l.push(`// UnmarshalJSON decodes the payload into the variant selected by the`);
  l.push(`// ${property} discriminator. An unrecognized value leaves every`);
  l.push(`// variant nil; ${df} still reports what the wire said.`);
  l.push(`func (u *${name}) UnmarshalJSON(data []byte) error {`);
  l.push('\tvar discriminator struct {');
  l.push(`\t\tValue ${dt} ${goStructTag({ json: u.property })}`);
  l.push('\t}');
  l.push('\tif err := json.Unmarshal(data, &discriminator); err != nil {');
  l.push('\t\treturn err');
  l.push('\t}');
  l.push('');
  l.push(`\t*u = ${name}{${df}: discriminator.Value}`);
  l.push('');
  // Only an unrecognized discriminator keeps the raw payload. A known variant
  // is held in its typed field, and a retained copy of it would be replayed
  // as stale data after the caller changes or clears that field.
  if (u.arms.length > 0) {
    l.push(`\tswitch discriminator.Value {`);
    for (const arm of u.arms) {
      l.push(`\tcase ${arm.constName}:`);
      l.push(`\t\tvar v ${arm.goType}`);
      l.push('\t\tif err := json.Unmarshal(data, &v); err != nil {');
      l.push('\t\t\treturn err');
      l.push('\t\t}');
      l.push(`\t\tu.${arm.field} = &v`);
    }
    l.push('\tdefault:');
    l.push('\t\tu.raw = append(json.RawMessage(nil), data...)');
    l.push('\t}');
  } else {
    l.push('\tu.raw = append(json.RawMessage(nil), data...)');
  }
  l.push('');
  l.push('\treturn nil');
  l.push('}');

  l.push('');
  l.push(`// MarshalJSON encodes the variant that is set, and writes the discriminator`);
  l.push(`// value of that variant. ${df} selects the variant when more than one is set.`);
  l.push(`func (u ${name}) MarshalJSON() ([]byte, error) {`);
  if (u.arms.length > 0) {
    l.push(`\tswitch u.${df} {`);
    for (const arm of u.arms) {
      l.push(`\tcase ${arm.constName}:`);
      l.push(`\t\tif u.${arm.field} != nil {`);
      l.push(`\t\t\treturn ${MARSHAL_VARIANT}(u.${arm.field}, ${property}, string(${arm.constName}))`);
      l.push('\t\t}');
    }
    l.push('\t}');
    l.push('');
    l.push(`\t// ${df} is empty or names a variant that is not set: encode the one that is.`);
    for (const arm of u.arms) {
      l.push(`\tif u.${arm.field} != nil {`);
      l.push(`\t\treturn ${MARSHAL_VARIANT}(u.${arm.field}, ${property}, string(${arm.constName}))`);
      l.push('\t}');
    }
    l.push('');
  }
  l.push('\t// No variant is set: replay the payload of an unrecognized discriminator.');
  l.push('\tif len(u.raw) > 0 {');
  l.push('\t\treturn u.raw, nil');
  l.push('\t}');
  l.push(`\tif u.${df} == "" {`);
  l.push('\t\treturn []byte("null"), nil');
  l.push('\t}');
  l.push(`\treturn json.Marshal(map[string]string{${property}: string(u.${df})})`);
  l.push('}');

  return l.join('\n');
}

/** "an" before a vowel-initial type name, "a" otherwise. */
function articleFor(name: string): string {
  return /^[AEIOU]/.test(name) ? 'an' : 'a';
}

/** True when a model will exist in `models.go` after this run. */
export function emittableModelPredicate(models: Model[], ctx: EmitterContext): (modelName: string) => boolean {
  // Mirror models.ts: in a scoped run only models that are in scope (emitted
  // fresh) or already on disk (left untouched) exist after the run.
  // A model that models.ts skips (a list envelope the pagination iterator
  // replaces, for example) is never declared, in any run.
  const skipped = skippedModelNames(models, ctx);
  if (!isScopedRun(ctx)) {
    const known = new Set(models.map((m) => m.name));
    return (name) => known.has(name) && !skipped.has(name);
  }
  const prior = new Set(parseFlatGoBlocks(readPriorFile('models.go', ctx) ?? '').blocks.flatMap((b) => b.names));
  return (name) => (isModelInScope(name, ctx) && !skipped.has(name)) || prior.has(className(name));
}

/** A named run of lines in a generated file: one wrapper, or one wrapper test. */
interface Section {
  name: string;
  text: string;
}

/** First line of a wrapper (or wrapper alias) in `unions.go`. */
const UNION_SECTION_START = /^\/\/ (\w+) is (?:a discriminated union\b|an alias for\b)/;
/** First line of a wrapper test in `unions_test.go`. */
const TEST_SECTION_START = /^func Test(\w+)\(t \*testing\.T\) \{$/;

/**
 * Split a generated file into its sections. A section runs from a line that
 * matches `start` to the line before the next match; the text before the first
 * match (header, package clause, imports) belongs to no section.
 */
function parseSections(content: string, start: RegExp): Section[] {
  const sections: Section[] = [];
  let current: { name: string; lines: string[] } | null = null;
  const close = (): void => {
    if (current) sections.push({ name: current.name, text: current.lines.join('\n').trimEnd() });
  };
  for (const line of content.split('\n')) {
    const match = line.match(start);
    if (match) {
      close();
      current = { name: match[1], lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  close();
  return sections;
}

/**
 * The sections a run writes. A full run writes every fresh section. A scoped
 * run follows the rules `models.go` follows (see `reconcileFlatBlocks`):
 *   - a section the selected services reach is written from the current spec;
 *   - any other section keeps its prior text, so that a change outside the
 *     selection does not enter the batch;
 *   - a prior section this run no longer produces is carried over, because a
 *     frozen model may still name that wrapper.
 */
function reconcileSections(
  fresh: Array<Section & { inScope: boolean }>,
  relPath: string,
  start: RegExp,
  ctx: EmitterContext,
  retired: ReadonlySet<string> = new Set<string>(),
): string[] {
  if (!isScopedRun(ctx)) return fresh.map((s) => s.text);

  const prior = parseSections(readPriorFile(relPath, ctx) ?? '', start);
  const priorByName = new Map(prior.map((s) => [s.name, s]));
  const out: string[] = [];
  const written = new Set<string>(retired);
  for (const section of fresh) {
    out.push(section.inScope ? section.text : (priorByName.get(section.name)?.text ?? section.text));
    written.add(section.name);
  }
  for (const section of prior) {
    if (!written.has(section.name)) out.push(section.text);
  }
  return out;
}

/**
 * Whether this run writes a wrapper from the current spec. A scoped run keeps
 * the prior text of a wrapper that no selected service reaches.
 */
function writtenFromSpec(u: GoUnion, ctx: EmitterContext): boolean {
  if (!isScopedRun(ctx) || u.inScope) return true;
  const prior = parseSections(readPriorFile('unions.go', ctx) ?? '', UNION_SECTION_START);
  return !prior.some((s) => s.name === u.name);
}

/**
 * Render `unions.go` from the wrappers {@link prepareGoUnions} resolved.
 * Returns no file when this run produced none.
 */
export function generateUnions(unions: GoUnion[], ctx: EmitterContext): GeneratedFile[] {
  const sections = reconcileSections(
    unions.map((u) => ({ name: u.name, text: renderUnion(u), inScope: u.inScope })),
    'unions.go',
    UNION_SECTION_START,
    ctx,
  );
  if (sections.length === 0) return [];

  const lines: string[] = [];
  lines.push(`package ${ctx.namespace}`);
  lines.push('');
  lines.push('import "encoding/json"');
  lines.push('');
  // A variant struct holds its discriminator in an ordinary string field, and
  // a caller who builds the variant can leave it empty. The payload would then
  // decode to no variant. So the wrapper writes the value of the arm it
  // encodes. The fields stay raw JSON, so no number changes on the way.
  lines.push(`// ${MARSHAL_VARIANT} encodes a union variant and sets its discriminator, so that`);
  lines.push('// the payload decodes to the same variant.');
  lines.push(`func ${MARSHAL_VARIANT}(variant interface{}, property, value string) ([]byte, error) {`);
  lines.push('\tdata, err := json.Marshal(variant)');
  lines.push('\tif err != nil {');
  lines.push('\t\treturn nil, err');
  lines.push('\t}');
  lines.push('\tvar fields map[string]json.RawMessage');
  lines.push('\tif err := json.Unmarshal(data, &fields); err != nil {');
  lines.push('\t\treturn nil, err');
  lines.push('\t}');
  lines.push('\tdiscriminator, err := json.Marshal(value)');
  lines.push('\tif err != nil {');
  lines.push('\t\treturn nil, err');
  lines.push('\t}');
  lines.push('\tfields[property] = discriminator');
  lines.push('\treturn json.Marshal(fields)');
  lines.push('}');
  lines.push('');
  for (const section of sections) {
    lines.push(section);
    lines.push('');
  }

  return [{ path: 'unions.go', content: lines.join('\n'), overwriteExisting: true }];
}

/** A discriminator value that no arm of the union uses. */
function unknownDiscriminator(u: GoUnion): string {
  let value = 'unknown_variant';
  while (u.arms.some((arm) => arm.value === value)) value = `${value}_`;
  return value;
}

/**
 * One test function for a wrapper. The generated SDK's own CI is the only
 * place where the wrapper's code runs, so the test holds the behavior a caller
 * depends on: each discriminator value decodes into its own variant and
 * round trips, a variant encodes when the discriminator is not set, an
 * unrecognized discriminator keeps its payload, and an accessor on a nil
 * union does not panic.
 */
function renderUnionTest(u: GoUnion, pkg: string): string {
  const l: string[] = [];
  const type = `${pkg}.${u.name}`;
  const df = u.discriminatorField;

  l.push(`func Test${u.name}(t *testing.T) {`);
  for (const arm of u.arms) {
    const payload = goStringLiteral(JSON.stringify({ [u.property]: arm.value }));
    l.push(`\tt.Run(${goStringLiteral(`decodes ${arm.value}`)}, func(t *testing.T) {`);
    l.push(`\t\tvar u ${type}`);
    l.push(`\t\trequire.NoError(t, json.Unmarshal([]byte(${payload}), &u))`);
    l.push(`\t\trequire.Equal(t, ${pkg}.${arm.constName}, u.${df})`);
    l.push(`\t\tvariant, ok := u.As${arm.field}()`);
    l.push('\t\trequire.True(t, ok)');
    l.push('\t\trequire.NotNil(t, variant)');
    for (const other of u.arms) {
      if (other === arm) continue;
      l.push(`\t\t_, ok = u.As${other.field}()`);
      l.push('\t\trequire.False(t, ok)');
    }
    l.push('');
    l.push('\t\tencoded, err := json.Marshal(u)');
    l.push('\t\trequire.NoError(t, err)');
    l.push(`\t\tvar decoded ${type}`);
    l.push('\t\trequire.NoError(t, json.Unmarshal(encoded, &decoded))');
    l.push(`\t\trequire.Equal(t, u.${df}, decoded.${df})`);
    l.push(`\t\t_, ok = decoded.As${arm.field}()`);
    l.push('\t\trequire.True(t, ok)');
    l.push('\t})');
    l.push('');
    // A caller builds the variant and sets no discriminator, on the wrapper or
    // on the variant. The payload must still decode to this variant.
    l.push(`\tt.Run(${goStringLiteral(`encodes ${arm.value} without the discriminator`)}, func(t *testing.T) {`);
    l.push(`\t\tencoded, err := json.Marshal(${type}{${arm.field}: &${pkg}.${arm.goType}{}})`);
    l.push('\t\trequire.NoError(t, err)');
    l.push(`\t\tvar decoded ${type}`);
    l.push('\t\trequire.NoError(t, json.Unmarshal(encoded, &decoded))');
    l.push(`\t\trequire.Equal(t, ${pkg}.${arm.constName}, decoded.${df})`);
    l.push(`\t\t_, ok := decoded.As${arm.field}()`);
    l.push('\t\trequire.True(t, ok)');
    l.push('\t})');
    l.push('');
  }

  const unknown = goStringLiteral(JSON.stringify({ [u.property]: unknownDiscriminator(u), extra: true }));
  l.push('\tt.Run("keeps the payload of an unrecognized discriminator", func(t *testing.T) {');
  l.push(`\t\tpayload := ${unknown}`);
  l.push(`\t\tvar u ${type}`);
  l.push('\t\trequire.NoError(t, json.Unmarshal([]byte(payload), &u))');
  for (const [index, arm] of u.arms.entries()) {
    l.push(`\t\t_, ok ${index === 0 ? ':=' : '='} u.As${arm.field}()`);
    l.push('\t\trequire.False(t, ok)');
  }
  l.push('');
  l.push('\t\tencoded, err := json.Marshal(u)');
  l.push('\t\trequire.NoError(t, err)');
  l.push('\t\trequire.JSONEq(t, payload, string(encoded))');
  l.push('\t})');

  if (u.arms.length > 0) {
    l.push('');
    l.push('\tt.Run("reads a nil union", func(t *testing.T) {');
    l.push(`\t\tvar u *${type}`);
    for (const [index, arm] of u.arms.entries()) {
      l.push(`\t\tvariant${index}, ok${index} := u.As${arm.field}()`);
      l.push(`\t\trequire.False(t, ok${index})`);
      l.push(`\t\trequire.Nil(t, variant${index})`);
    }
    l.push('\t})');
  }
  l.push('}');

  return l.join('\n');
}

/**
 * Render `unions_test.go` for the wrappers of this run. An alias has no test
 * of its own: it is the same Go type as the wrapper it points at.
 *
 * `modulePath` is the import path of the SDK package. Returns no file when the
 * registry belongs to another run, so a caller that did not generate models
 * first never gets tests for another spec's wrappers.
 */
export function generateUnionTests(ctx: EmitterContext, modulePath: string): GeneratedFile[] {
  if (!ownsUnionRegistry(ctx)) return [];

  const unions = [...registry.values()];
  // A wrapper that this run writes as an alias has no constants of its own
  // any more, so a test it had on disk no longer compiles and must not be
  // carried over. An alias that keeps its prior text keeps its prior test.
  const retired = new Set(unions.filter((u) => u.aliasOf && writtenFromSpec(u, ctx)).map((u) => u.name));
  const sections = reconcileSections(
    unions
      .filter((u) => !u.aliasOf)
      .map((u) => ({ name: u.name, text: renderUnionTest(u, ctx.namespace), inScope: u.inScope })),
    'unions_test.go',
    TEST_SECTION_START,
    ctx,
    retired,
  );
  if (sections.length === 0) return [];

  const lines: string[] = [];
  lines.push(`package ${ctx.namespace}_test`);
  lines.push('');
  lines.push('import (');
  lines.push('\t"encoding/json"');
  lines.push('\t"testing"');
  lines.push('');
  lines.push('\t"github.com/stretchr/testify/require"');
  lines.push(`\t${goStringLiteral(modulePath)}`);
  lines.push(')');
  lines.push('');
  for (const section of sections) {
    lines.push(section);
    lines.push('');
  }

  return [{ path: 'unions_test.go', content: lines.join('\n'), overwriteExisting: true }];
}
