import type { TypeRef, UnionType } from '@workos/oagen';
import { discriminatedBaseName, type LossyDiscriminatedBases } from '../shared/discriminated-base.js';
import { FALLBACK_VARIANT_NAMES } from './enums.js';
import { typeName } from './naming.js';

/** One arm of a registered union: the name of the Rust variant, and the type that it holds. */
interface UnionArm {
  name: string;
  type: string;
  /** The discriminator value of the arm, for a union that serde tags. */
  rename?: string;
  /** Each discriminator value that selects the arm, for a union that reads its discriminator. */
  tags?: string[];
}

/** A union that the registry holds. */
interface RegisteredUnion {
  name: string;
  /** The discriminator property. A union without one is `#[serde(untagged)]`. */
  tag?: string;
  arms: UnionArm[];
  /** Set when the enum reads its discriminator (see `UnionRegistry.readsDiscriminator`). */
  dispatch?: {
    /** The lossy discriminated base that the union replaces, if it replaces one. */
    base?: string;
    /** The name of the arm that keeps a value with an unknown discriminator. */
    fallback: string;
  };
}

/**
 * Lightweight registry that synthesises a named Rust enum for every IR union
 * encountered in field positions. Models reference the synthesised name; the
 * generator emits the enum bodies into a separate module so the crate stays
 * self-contained.
 */
export class UnionRegistry {
  private byKey = new Map<string, RegisteredUnion>();
  private hintCounts = new Map<string, number>();
  /** The variant models of the lossy discriminated bases of the run. */
  private baseVariants = new Set<string>();

  /** Total number of registered unions (used by callers to skip emit). */
  size(): number {
    return this.byKey.size;
  }

  /**
   * Drop all collected unions. Call at the start of every emit run, with the
   * lossy discriminated bases of the run (`findLossyDiscriminatedBases`).
   */
  reset(lossy?: LossyDiscriminatedBases): void {
    this.byKey.clear();
    this.hintCounts.clear();
    this.baseVariants.clear();
    for (const union of lossy?.values() ?? []) {
      for (const variant of union.variants) {
        const name = variantModelName(variant);
        if (name) this.baseVariants.add(name);
      }
    }
  }

  /**
   * Whether the enum of `union` reads its discriminator, with a `Deserialize`
   * that the emitter writes. The other discriminated unions get
   * `#[serde(tag = ...)]`.
   *
   * serde removes the tag from the body of a variant. Thus the variant struct
   * of a tagged union cannot hold its discriminator field: the model emitter
   * gives that field `default` and `skip_serializing`, and the field is empty
   * after a read. A tagged union also fails on a discriminator value that it
   * does not know.
   *
   * A union that replaces a lossy discriminated base
   * (`discriminatedBaseName`) must keep each field of the variant, and must
   * not fail on an unknown value. Thus its enum reads the discriminator: the
   * variant struct gets the full JSON object, and an unknown value goes into
   * a fallback arm.
   *
   * A variant struct has its discriminator field in one form only. Thus a
   * union of the IR that shares a variant model with such a union reads its
   * discriminator too.
   */
  readsDiscriminator(union: UnionType): boolean {
    if (discriminatedBaseName(union) !== undefined) return true;
    if (!union.discriminator?.property) return false;
    return union.variants.some((variant) => {
      const name = variantModelName(variant);
      return name !== null && this.baseVariants.has(name);
    });
  }

  /**
   * Register a union and return the Rust type name to reference.  Unions with
   * identical structure (same variants + discriminator) are deduplicated.
   */
  register(union: UnionType, hint: string): string {
    const variants = arms(union, this);
    const dispatch = this.readsDiscriminator(union);
    const base = discriminatedBaseName(union);

    // Apply discriminator mapping (`{spec-value: '#/components/schemas/Foo'}`)
    // as `#[serde(rename = "spec-value")]` on the matching variant. Without
    // this, serde's tagged-union deserialization expects the discriminator
    // value to literally equal the Rust variant name, which it never does
    // when the OAS uses snake/kebab-case spec-side keys.
    const mapping = union.discriminator?.mapping ?? {};
    const inverseMapping = new Map<string, string>();
    // A union that reads its discriminator accepts each value of the mapping.
    const tagsByType = new Map<string, string[]>();
    for (const [specKey, ref] of Object.entries(mapping)) {
      const schemaName = ref.replace(/^#\/components\/schemas\//, '');
      // Last value wins — matches spec semantics where the final mapping for
      // a schema is canonical.
      inverseMapping.set(typeName(schemaName), specKey);
      const tags = tagsByType.get(typeName(schemaName));
      if (tags) tags.push(specKey);
      else tagsByType.set(typeName(schemaName), [specKey]);
    }
    const armsWithRename: UnionArm[] = variants.map((v) => {
      if (dispatch) return { ...v, tags: tagsByType.get(v.name) ?? [] };
      const rename = inverseMapping.get(v.name);
      return rename !== undefined ? { ...v, rename } : v;
    });

    const key = JSON.stringify({
      variants: armsWithRename.map((v) => ({ type: v.type, rename: v.rename ?? null })),
      discriminator: union.discriminator?.property ?? null,
      mapping: union.discriminator?.mapping ?? null,
      // A union that reads its discriminator is not the enum of a tagged
      // union with the same variants.
      ...(dispatch ? { dispatch: base ?? true } : {}),
    });
    const existing = this.byKey.get(key);
    if (existing) return existing.name;

    // The enum of a lossy discriminated base has the name of the base. Each
    // reference to the base then gets one type, in a field and in a response.
    const name = this.uniqueName(`${typeName(base ?? hint)}OneOf`);
    const registered: RegisteredUnion = { name, tag: union.discriminator?.property, arms: armsWithRename };
    if (dispatch) {
      const taken = new Set(armsWithRename.map((arm) => arm.name));
      const fallback = FALLBACK_VARIANT_NAMES.find((candidate) => !taken.has(candidate)) ?? 'OagenUnknown';
      registered.dispatch = base !== undefined ? { base, fallback } : { fallback };
    }
    this.byKey.set(key, registered);
    return name;
  }

  /** The arms of the registered union named `name`, in declaration order. */
  armsOf(name: string): readonly { name: string; type: string }[] | undefined {
    for (const u of this.byKey.values()) if (u.name === name) return u.arms;
    return undefined;
  }

  /**
   * The name of the arm that keeps a value with an unknown discriminator, for
   * the registered union named `name`. It is `undefined` for a union that has
   * no such arm (see `readsDiscriminator`).
   */
  fallbackArmOf(name: string): string | undefined {
    for (const u of this.byKey.values()) if (u.name === name) return u.dispatch?.fallback;
    return undefined;
  }

  /**
   * Render every registered union as a Rust source file (including a leading
   * `use serde::...;` line).
   */
  render(): string {
    if (this.byKey.size === 0) return '';
    const blocks: string[] = [];
    blocks.push('#[allow(unused_imports)]');
    blocks.push('use super::*;');
    blocks.push('#[allow(unused_imports)]');
    blocks.push('use crate::enums::*;');
    blocks.push('use serde::{Deserialize, Serialize};');
    blocks.push('');

    for (const u of this.byKey.values()) {
      if (u.dispatch) {
        blocks.push(...renderDispatchUnion(u, u.dispatch));
        blocks.push('');
        continue;
      }
      blocks.push('#[derive(Debug, Clone, Serialize, Deserialize)]');
      if (u.tag) {
        blocks.push(`#[serde(tag = ${JSON.stringify(u.tag)})]`);
      } else {
        blocks.push('#[serde(untagged)]');
      }
      blocks.push(`pub enum ${u.name} {`);
      for (const a of u.arms) {
        if (a.rename !== undefined) {
          blocks.push(`    #[serde(rename = ${JSON.stringify(a.rename)})]`);
        }
        blocks.push(...armLines(a));
      }
      blocks.push('}');
      blocks.push('');
    }

    return blocks.join('\n').replace(/\n+$/g, '\n');
  }

  private uniqueName(base: string): string {
    const taken = new Set(Array.from(this.byKey.values()).map((u) => u.name));
    if (!taken.has(base)) return base;
    const n = (this.hintCounts.get(base) ?? 1) + 1;
    this.hintCounts.set(base, n);
    return `${base}${n}`;
  }
}

/** The lines of one tuple variant of an enum. */
function armLines(arm: UnionArm): string[] {
  const single = `    ${arm.name}(${arm.type}),`;
  if (single.length <= 100) return [single];
  // Match rustfmt's break-shape for over-long tuple variants:
  //   Variant(
  //       LongType,
  //   ),
  return [`    ${arm.name}(`, `        ${arm.type},`, '    ),'];
}

/**
 * The enum of a union that reads its discriminator (see
 * `UnionRegistry.readsDiscriminator`), and its `Deserialize`.
 *
 * `Deserialize` reads the JSON value, then the discriminator property. For a
 * value of the mapping, it reads the full value into the variant struct, so
 * the struct holds its discriminator field. A value with a discriminator that
 * the mapping does not have, or with no discriminator, goes into the fallback
 * arm as it is. This is the rule of the enum emitter for an unknown value:
 * `#[non_exhaustive]`, and a fallback variant that keeps the value.
 *
 * `Serialize` is `#[serde(untagged)]`: it writes the variant struct, which
 * has the discriminator field, or the JSON value of the fallback arm. Thus a
 * value is the same after a read and a write.
 */
function renderDispatchUnion(u: RegisteredUnion, dispatch: NonNullable<RegisteredUnion['dispatch']>): string[] {
  const property = u.tag ?? '';
  const { base, fallback } = dispatch;
  const lines: string[] = [];

  lines.push(base !== undefined ? `/// The variants of \`${typeName(base)}\`.` : '/// The variants of a union.');
  lines.push('///');
  lines.push(`/// The \`${property}\` property of a value selects its variant. A value with a`);
  lines.push(`/// \`${property}\` that this SDK version does not know goes into \`${fallback}\`.`);
  lines.push('#[derive(Debug, Clone, Serialize)]');
  lines.push('#[serde(untagged)]');
  lines.push('#[non_exhaustive]');
  // The variant structs have different sizes, and the spec can change them.
  lines.push('#[allow(clippy::large_enum_variant)]');
  lines.push(`pub enum ${u.name} {`);
  for (const arm of u.arms) lines.push(...armLines(arm));
  lines.push(`    /// A value with a \`${property}\` that this SDK version does not know. The arm`);
  lines.push('    /// holds the JSON value as the API sent it.');
  lines.push(`    ${fallback}(serde_json::Value),`);
  lines.push('}');
  lines.push('');

  lines.push(`impl<'de> Deserialize<'de> for ${u.name} {`);
  lines.push("    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {");
  const selectable = u.arms.filter((arm) => (arm.tags?.length ?? 0) > 0);
  if (selectable.length === 0) {
    lines.push(`        serde_json::Value::deserialize(deserializer).map(Self::${fallback})`);
  } else {
    lines.push('        let value = serde_json::Value::deserialize(deserializer)?;');
    lines.push(`        let tag = value.get(${JSON.stringify(property)}).and_then(serde_json::Value::as_str);`);
    lines.push('        let variant = match tag {');
    for (const arm of selectable) {
      const pattern = `Some(${arm.tags!.map((tag) => JSON.stringify(tag)).join(' | ')})`;
      const read = `serde_json::from_value(value).map(Self::${arm.name})`;
      const single = `            ${pattern} => ${read},`;
      if (single.length <= 100) {
        lines.push(single);
      } else {
        // Match rustfmt's break-shape for an over-long match arm.
        lines.push(`            ${pattern} => {`);
        lines.push(`                ${read}`);
        lines.push('            }');
      }
    }
    lines.push(`            _ => return Ok(Self::${fallback}(value)),`);
    lines.push('        };');
    lines.push('        variant.map_err(serde::de::Error::custom)');
  }
  lines.push('    }');
  lines.push('}');
  return lines;
}

/** Resolve the underlying model name of a union arm, unwrapping a nullable. */
export function variantModelName(ref: TypeRef): string | null {
  if (ref.kind === 'model') return ref.name;
  if (ref.kind === 'nullable') return variantModelName(ref.inner);
  return null;
}

/**
 * Map an IR `TypeRef` to a Rust type expression (e.g., `String`, `Vec<u32>`,
 * `Option<HashMap<String, serde_json::Value>>`).
 *
 * The caller decides whether to wrap the result in `Option<...>` based on the
 * field's `required` flag — `mapTypeRef` itself only emits `Option` for the
 * `nullable` IR variant.
 *
 * When `ctx.registry` is supplied, encountered unions are registered as
 * synthesised Rust enums (using `ctx.hint` to name the generated type); when
 * no registry is provided, unions degrade to `serde_json::Value`.
 *
 * A union that replaces a lossy discriminated base (`discriminatedBaseName`)
 * takes its name from the base. Thus `ctx.registry` without `ctx.hint`
 * registers such a union, and no other. A response type uses this form: the
 * response of an operation that is a union of the IR stays
 * `serde_json::Value`.
 */
export function mapTypeRef(ref: TypeRef, ctx?: { hint?: string; registry?: UnionRegistry }): string {
  switch (ref.kind) {
    case 'primitive':
      return primitiveType(ref.type, ref.format);
    case 'array':
      return `Vec<${mapTypeRef(ref.items, ctx)}>`;
    case 'model':
      return typeName(ref.name);
    case 'enum':
      return typeName(ref.name);
    case 'nullable':
      return `Option<${mapTypeRef(ref.inner, ctx)}>`;
    case 'literal':
      return literalType(ref.value);
    case 'map':
      return `std::collections::HashMap<String, ${mapTypeRef(ref.valueType, ctx)}>`;
    case 'union': {
      // The enum of a lossy discriminated base keeps a value with an unknown
      // discriminator. One variant type cannot do that, so the union gets its
      // enum also when it has one variant.
      const base = discriminatedBaseName(ref);
      if (base !== undefined && ctx?.registry) return ctx.registry.register(ref, base);
      const variants = ref.variants;
      const mapped = variants.map((v) => mapTypeRef(v, ctx));
      const unique = Array.from(new Set(mapped));
      if (unique.length === 1) return unique[0]!;
      if (ctx?.registry && ctx.hint) {
        return ctx.registry.register(ref, ctx.hint);
      }
      return 'serde_json::Value';
    }
  }
}

/** Variants for the registry: each gets a Rust variant name + a payload type. */
function arms(union: UnionType, registry: UnionRegistry): { name: string; type: string }[] {
  const seen = new Set<string>();
  const out: { name: string; type: string }[] = [];
  for (const v of union.variants) {
    // No hint — variants must already be named. The registry is for a variant
    // that is the union of a lossy discriminated base, which has a name.
    const t = mapTypeRef(v, { registry });
    const armName = variantArmName(v, t);
    let unique = armName;
    let n = 1;
    while (seen.has(unique)) {
      n += 1;
      unique = `${armName}${n}`;
    }
    seen.add(unique);
    out.push({ name: unique, type: t });
  }
  return out;
}

function variantArmName(ref: TypeRef, mappedType: string): string {
  if (ref.kind === 'model' || ref.kind === 'enum') return typeName(ref.name);
  // Strip generics for arm naming and PascalCase.
  const base = mappedType.replace(/[<>:,\s]/g, '');
  return typeName(base);
}

/**
 * Wrap a type in `Option<...>` if not already optional. Used for non-required
 * fields where the IR did not produce a `nullable` wrapper.
 */
export function makeOptional(rustType: string): string {
  if (rustType.startsWith('Option<')) return rustType;
  return `Option<${rustType}>`;
}

function primitiveType(type: 'string' | 'integer' | 'number' | 'boolean' | 'unknown', format?: string): string {
  switch (type) {
    case 'string':
      if (format === 'binary') return 'Vec<u8>';
      return 'String';
    case 'integer':
      if (format === 'int32') return 'i32';
      return 'i64';
    case 'number':
      if (format === 'float') return 'f32';
      return 'f64';
    case 'boolean':
      return 'bool';
    case 'unknown':
      return 'serde_json::Value';
  }
}

function literalType(value: string | number | boolean | null): string {
  if (value === null) return 'serde_json::Value';
  if (typeof value === 'string') return 'String';
  if (typeof value === 'number') return Number.isInteger(value) ? 'i64' : 'f64';
  if (typeof value === 'boolean') return 'bool';
  return 'serde_json::Value';
}
