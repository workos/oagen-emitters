import { tsStringLiteral, tsPropertyAccess } from './strings.js';
import type { Model, Field, EmitterContext, TypeRef, UnionType, PrimitiveType } from '@workos/oagen';
import { collectFieldDependencies } from '@workos/oagen';
import { mapTypeRef as tsMapTypeRef } from './type-map.js';
import { fieldName, wireFieldName, fileName, resolveInterfaceName, wireInterfaceName } from './naming.js';
import {
  relativeImport,
  buildKnownTypeNames,
  isBaselineGeneric,
  createServiceDirResolver,
  modelHasNewFields,
  assignModelsToServices,
  baselineFieldCompatible,
  emittedCatchAllField,
} from './utils.js';
import {
  liveSurfaceHasFunction,
  liveSurfaceHasFile,
  liveSurfaceFunctionPath,
  liveSurfaceHasAutogenFile,
} from './live-surface.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import type { DiscriminatedBaseUnion } from '../shared/discriminated-base.js';
import { holdsVariantDispatcher, variantDispatchOf } from './variant-dispatch.js';
import { isNodeOwnedService, isRemappedEnum, enumValueRemap, nodeOptions, wireEnumName } from './options.js';

/**
 * Names of every remapped enum the model deserializes (see
 * NodeEmitterOptions.enumValueRemaps), sorted for stable output. Drives both
 * the domain-type import and the local mapper emission in the serializer file.
 */
function collectRemappedEnumDeps(model: Model, ctx: EmitterContext): string[] {
  if (!nodeOptions(ctx).enumValueRemaps) return [];
  const used = collectFieldDependencies(model).enums;
  return [...used].filter((name) => isRemappedEnum(ctx, name)).sort();
}

// Emit a local mapper for each direction used by this file. The wire
// companion and public enum can have different literal unions.
function renderEnumMapper(enumName: string, ctx: EmitterContext, direction: 'serialize' | 'deserialize'): string[] {
  const wireName = wireEnumName(enumName);
  const reverse = direction === 'serialize';
  const [from, to] = reverse ? [enumName, wireName] : [wireName, enumName];
  const lines = [`const ${direction}${enumName} = (value: ${from}): ${to} => {`];
  for (const [wire, domain] of Object.entries(enumValueRemap(ctx, enumName) ?? {})) {
    lines.push(
      `  if (value === ${tsStringLiteral(reverse ? domain : wire)}) {`,
      `    return ${tsStringLiteral(reverse ? wire : domain)};`,
      '  }',
    );
  }
  lines.push(`  return value as ${to};`, '};');
  return lines;
}

// ---------------------------------------------------------------------------
// Guard strategy
// ---------------------------------------------------------------------------

type GuardStrategy =
  | { kind: 'direct' }
  | { kind: 'null-check'; fallback: string }
  | { kind: 'coalesce'; fallback: string }
  | { kind: 'non-null-assert' };

interface BaselineFieldInfo {
  type: string;
  optional: boolean;
}

interface BaselineInterface {
  fields?: Record<string, BaselineFieldInfo>;
  sourceFile?: string;
}

// ---------------------------------------------------------------------------
// Expression builders
// ---------------------------------------------------------------------------

/**
 * Decide whether a `deserialize${X}` / `serialize${X}` helper will be
 * resolvable at compile time. A helper is callable when:
 *   - the live SDK already exports it (live-surface knows), OR
 *   - the emitter is producing the dep model's serializer this run, which
 *     happens when `modelHasNewFields(dep, ctx)` says the dep needs
 *     regeneration.
 *
 * When neither condition holds, expression builders fall back to passing
 * the value through unchanged — `deserializeX(wire)` and `serializeX(model)`
 * become `wire` / `model` respectively. Safe because elided cases imply
 * the wire and domain shapes are identical (no IR additions).
 */
function helperExists(helperName: string, depModelName: string, ctx: EmitterContext): boolean {
  if (liveSurfaceHasFunction(helperName)) return true;
  const depModel = ctx.spec.models.find((m) => m.name === depModelName);
  if (!depModel) return false;
  const modelToService = assignModelsToServices(ctx.spec.models, ctx.spec.services, ctx.modelHints);
  const depService = modelToService.get(depModelName);
  const resolvedName = resolveInterfaceName(depModelName, ctx);
  const siblingPrefix = helperName.startsWith('serialize') ? 'deserialize' : 'serialize';
  const siblingPath = liveSurfaceFunctionPath(`${siblingPrefix}${resolvedName}`);
  if (siblingPath && liveSurfaceHasFile(siblingPath) && !liveSurfaceHasAutogenFile(siblingPath)) return false;
  const sourceFile = (ctx.apiSurface?.interfaces?.[resolvedName] as { sourceFile?: string } | undefined)?.sourceFile;
  const { resolveDir } = createServiceDirResolver(ctx.spec.models, ctx.spec.services, ctx);
  const generatedPath = `src/${resolveDir(depService)}/serializers/${fileName(depModelName)}.serializer.ts`;
  const candidate = sourceFile
    ? sourceFile.replace('/interfaces/', '/serializers/').replace('.interface.ts', '.serializer.ts')
    : generatedPath;
  if (liveSurfaceHasFile(candidate) && !liveSurfaceHasAutogenFile(candidate)) {
    // A hand-written file sits where the helper would live, and it does not
    // export the helper (the first line asked the live surface). One case is
    // still a yes: `generateSerializers` replaces that very file this run, and
    // the new file has the `deserialize<X>` half. `buildSerializerImports`
    // already imports the helper for an owned dep, so the body must call it
    // too. If it does not, a nested model passes through as wire data the
    // first time the emitter replaces a legacy file. The `serialize<X>` half
    // stays a no: `generateSerializers` skips it for a model whose file on
    // disk has none.
    const generatedThisRun = (ctx as { _generatedSerializerModels?: Set<string> })._generatedSerializerModels;
    return (
      helperName.startsWith('deserialize') &&
      candidate === generatedPath &&
      isNodeOwnedService(ctx, depService) &&
      isModelInScope(depModelName, ctx) &&
      generatedThisRun?.has(depModelName) === true
    );
  }
  if (isNodeOwnedService(ctx, depService)) return true;
  return modelHasNewFields(depModel, ctx);
}

export function deserializeExpression(
  ref: TypeRef,
  wireExpr: string,
  ctx: EmitterContext,
  nullFallback = 'null',
): string {
  switch (ref.kind) {
    case 'primitive':
      return deserializePrimitive(ref, wireExpr);
    case 'enum':
      // A remapped enum routes its wire value through the file-local
      // `deserialize<Enum>` mapper emitted by `emitSerializerBody`.
      if (isRemappedEnum(ctx, ref.name)) {
        return `deserialize${ref.name}(${wireExpr})`;
      }
      return wireExpr;
    case 'literal':
      return wireExpr;
    case 'model': {
      const name = resolveInterfaceName(ref.name, ctx);
      // The deserialize helper may not exist if its serializer file was
      // elided (no baseline serializer + no new fields ⇒ no generation).
      // Fall back to passing the wire value through — the runtime shape
      // is identical to the domain shape in those cases.
      if (!helperExists(`deserialize${name}`, ref.name, ctx)) return wireExpr;
      return `deserialize${name}(${wireExpr})`;
    }
    case 'array':
      if (ref.items.kind === 'model') {
        const name = resolveInterfaceName(ref.items.name, ctx);
        if (!helperExists(`deserialize${name}`, ref.items.name, ctx)) return wireExpr;
        return `${wireExpr}.map(deserialize${name})`;
      }
      return convertElements(ref, wireExpr, ctx, deserializeExpression);
    case 'nullable': {
      const innerExpr = deserializeExpression(ref.inner, wireExpr, ctx, nullFallback);
      if (innerExpr !== wireExpr) {
        return `${wireExpr} != null ? ${innerExpr} : ${nullFallback}`;
      }
      return `${wireExpr} ?? ${nullFallback}`;
    }
    case 'union': {
      if (ref.discriminator) {
        return renderDiscriminatorSwitch(ref, wireExpr, 'deserialize', ctx);
      }
      if (ref.compositionKind === 'allOf') {
        return renderAllOfMerge(ref, wireExpr, 'deserialize', ctx);
      }
      const models = uniqueModelVariants(ref);
      if (models.length === 1) {
        const name = resolveInterfaceName(models[0], ctx);
        return `deserialize${name}(${wireExpr})`;
      }
      return wireExpr;
    }
    case 'map':
      return convertElements(ref, wireExpr, ctx, deserializeExpression);
  }
}

export function serializeExpression(
  ref: TypeRef,
  domainExpr: string,
  ctx: EmitterContext,
  nullFallback = 'null',
): string {
  switch (ref.kind) {
    case 'primitive':
      return serializePrimitive(ref, domainExpr);
    case 'enum':
      return isRemappedEnum(ctx, ref.name) ? `serialize${ref.name}(${domainExpr})` : domainExpr;
    case 'literal':
      return domainExpr;
    case 'model': {
      const name = resolveInterfaceName(ref.name, ctx);
      if (!helperExists(`serialize${name}`, ref.name, ctx)) return domainExpr;
      return `serialize${name}(${domainExpr})`;
    }
    case 'array':
      if (ref.items.kind === 'model') {
        const name = resolveInterfaceName(ref.items.name, ctx);
        if (!helperExists(`serialize${name}`, ref.items.name, ctx)) return domainExpr;
        return `${domainExpr}.map(serialize${name})`;
      }
      return convertElements(ref, domainExpr, ctx, serializeExpression);
    case 'nullable': {
      const innerExpr = serializeExpression(ref.inner, domainExpr, ctx, nullFallback);
      if (innerExpr !== domainExpr) {
        return `${domainExpr} != null ? ${innerExpr} : ${nullFallback}`;
      }
      return domainExpr;
    }
    case 'union': {
      if (ref.discriminator) {
        return renderDiscriminatorSwitch(ref, domainExpr, 'serialize', ctx);
      }
      if (ref.compositionKind === 'allOf') {
        return renderAllOfMerge(ref, domainExpr, 'serialize', ctx);
      }
      const models = uniqueModelVariants(ref);
      if (models.length === 1) {
        const name = resolveInterfaceName(models[0], ctx);
        return `serialize${name}(${domainExpr})`;
      }
      return domainExpr;
    }
    case 'map':
      return convertElements(ref, domainExpr, ctx, serializeExpression);
  }
}

/**
 * The expression for an array whose items are not a model, or for a map.
 *
 * Such a value passes through as it is, with two exceptions. If these values
 * passed through, the SDK would give wire data the type of the domain model.
 *
 * - An array of timestamps, big integers or nested models. The models
 *   that a variant dispatcher reaches have such a field
 *   (`also_matched_lists`), and each item goes through `convert`.
 * - A map whose values hold a timestamp, a big integer, a remapped enum or a
 *   variant dispatcher. Each value goes through `convert`: the interface
 *   declares `Record<string, Date>` for a map of timestamps, as it declares
 *   `Date[]` for an array of them. A map of an ordinary model still passes
 *   through.
 */
function convertElements(
  ref: Extract<TypeRef, { kind: 'array' | 'map' }>,
  expr: string,
  ctx: EmitterContext,
  convert: (ref: TypeRef, expr: string, ctx: EmitterContext) => string,
): string {
  if (!convertsElements(ref, ctx)) return expr;
  if (ref.kind === 'array') {
    const item = convert(ref.items, 'item', ctx);
    return item === 'item' ? expr : `${expr}.map((item) => ${item})`;
  }
  const value = convert(ref.valueType, 'value', ctx);
  if (value === 'value') return expr;
  return `Object.fromEntries(Object.entries(${expr}).map(([key, value]) => [key, ${value}] as const))`;
}

/**
 * Whether the serializer converts the items of the array `ref` or the values
 * of the map `ref` (see `convertElements`). Without `ctx` the variant
 * dispatchers are not known, and a map does not convert.
 */
function convertsElements(ref: Extract<TypeRef, { kind: 'array' | 'map' }>, ctx: EmitterContext | undefined): boolean {
  const needsConversion = (inner: TypeRef, inMap = false): boolean => {
    switch (inner.kind) {
      case 'primitive':
        return hasFormatConversion(inner);
      case 'enum':
        return ctx !== undefined && isRemappedEnum(ctx, inner.name);
      case 'model':
        return !inMap || (ctx !== undefined && holdsVariantDispatcher(inner, ctx));
      case 'nullable':
        return needsConversion(inner.inner, inMap);
      case 'array':
        return needsConversion(inner.items, inMap);
      case 'map':
        return needsConversion(inner.valueType, true);
      default:
        return false;
    }
  };
  return needsConversion(ref.kind === 'array' ? ref.items : ref);
}

// ---------------------------------------------------------------------------
// Primitive format conversions
// ---------------------------------------------------------------------------

function deserializePrimitive(ref: PrimitiveType, wireExpr: string): string {
  if (ref.format === 'date-time') return `new Date(${wireExpr})`;
  if (ref.format === 'int64') return `BigInt(${wireExpr})`;
  return wireExpr;
}

function serializePrimitive(ref: PrimitiveType, domainExpr: string): string {
  if (ref.format === 'date-time') return `${domainExpr}.toISOString()`;
  // The wire type of a big integer is `number` (`mapWirePrimitive`), and the
  // API reads a JSON number. `JSON.stringify` does not accept a bigint.
  if (ref.format === 'int64') return `Number(${domainExpr})`;
  return domainExpr;
}

// ---------------------------------------------------------------------------
// Union helpers
// ---------------------------------------------------------------------------

export function uniqueModelVariants(ref: UnionType): string[] {
  const modelNames = new Set<string>();
  for (const v of ref.variants) {
    if (v.kind === 'model') modelNames.add(v.name);
  }
  return [...modelNames];
}

function renderDiscriminatorSwitch(
  ref: UnionType,
  expr: string,
  direction: 'deserialize' | 'serialize',
  ctx: EmitterContext,
): string {
  const disc = ref.discriminator!;
  const cases: string[] = [];
  for (const [value, modelName] of Object.entries(disc.mapping)) {
    const resolved = resolveInterfaceName(modelName, ctx);
    const fn = `${direction}${resolved}`;
    cases.push(`case ${tsStringLiteral(value)}: return ${fn}(${expr} as any)`);
  }
  // No mapping → passthrough. Without this guard, an empty `disc.mapping`
  // emits `switch { ; default: ... }` which is invalid TypeScript syntax
  // (the leading `;` looks like a stray statement before the first case).
  if (cases.length === 0) return expr;

  return `(() => { switch ((${expr} as any)${tsPropertyAccess(disc.property)}) { ${cases.join('; ')}; default: return ${expr} } })()`;
}

function renderAllOfMerge(
  ref: UnionType,
  expr: string,
  direction: 'deserialize' | 'serialize',
  ctx: EmitterContext,
): string {
  const models = uniqueModelVariants(ref);
  if (models.length === 0) return expr;
  const spreads = models.map((name) => {
    const resolved = resolveInterfaceName(name, ctx);
    return `...${direction}${resolved}(${expr} as any)`;
  });
  return `({ ${spreads.join(', ')} })`;
}

// ---------------------------------------------------------------------------
// Type inspection helpers
// ---------------------------------------------------------------------------

export function needsNullGuard(ref: TypeRef, ctx?: EmitterContext): boolean {
  switch (ref.kind) {
    case 'model':
      return true;
    case 'enum':
      return ctx !== undefined && isRemappedEnum(ctx, ref.name);
    case 'primitive':
      return hasFormatConversion(ref);
    case 'array':
    case 'map':
      // Only a conversion needs the guard: `.map` and `Object.entries` read the value.
      return convertsElements(ref, ctx);
    case 'nullable':
      return needsNullGuard(ref.inner, ctx);
    case 'union':
      if (ref.discriminator) return true;
      if (ref.compositionKind === 'allOf' && uniqueModelVariants(ref).length > 0) return true;
      return uniqueModelVariants(ref).length === 1;
    default:
      return false;
  }
}

/**
 * Whether the serializer converts `ref` because of its format: a timestamp or
 * a big integer, or an array or a map of them (`convertElements` converts
 * each item and each value).
 *
 * The interface emitter and `buildSkipFormatFields` use these checks to decide
 * if a field keeps the type of the existing SDK. They must see each value that
 * the serializer converts. If they do not, the interface keeps `string[]`
 * while the deserializer returns `Date[]`.
 */
export function hasFormatConversion(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'primitive':
      return ref.format === 'date-time' || ref.format === 'int64';
    case 'nullable':
      return hasFormatConversion(ref.inner);
    case 'array':
      return hasFormatConversion(ref.items);
    case 'map':
      return hasFormatConversion(ref.valueType);
    default:
      return false;
  }
}

/** Whether `ref` is a timestamp, or an array or a map of timestamps (see `hasFormatConversion`). */
export function hasDateTimeConversion(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'primitive':
      return ref.format === 'date-time';
    case 'nullable':
      return hasDateTimeConversion(ref.inner);
    case 'array':
      return hasDateTimeConversion(ref.items);
    case 'map':
      return hasDateTimeConversion(ref.valueType);
    default:
      return false;
  }
}

export function collectSerializedModelRefs(ref: TypeRef): string[] {
  switch (ref.kind) {
    case 'model':
      return [ref.name];
    case 'array':
      if (ref.items.kind === 'model') return [ref.items.name];
      return collectSerializedModelRefs(ref.items);
    case 'nullable':
      return collectSerializedModelRefs(ref.inner);
    case 'union': {
      const models = uniqueModelVariants(ref);
      if (ref.discriminator && models.length > 0) return models;
      if (ref.compositionKind === 'allOf' && models.length > 0) return models;
      if (models.length === 1) return models;
      return [];
    }
    case 'map':
    case 'primitive':
    case 'literal':
    case 'enum':
      return [];
  }
}

export function defaultForType(ref: TypeRef): string | null {
  switch (ref.kind) {
    case 'literal':
      return typeof ref.value === 'string' ? tsStringLiteral(ref.value) : String(ref.value);
    case 'enum':
      return null;
    case 'map':
      return '{}';
    case 'nullable':
      return 'null';
    case 'primitive':
      switch (ref.type) {
        case 'boolean':
          return 'false';
        case 'string':
          return "''";
        case 'integer':
        case 'number':
          return '0';
        default:
          return null;
      }
    case 'array':
      return '[]';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Serializer type params
// ---------------------------------------------------------------------------

export function renderSerializerTypeParams(model: Model, ctx?: EmitterContext): { decl: string; usage: string } {
  if (model.typeParams?.length) {
    const params = model.typeParams.map((tp) => {
      const def = tp.default ? ` = ${tsMapTypeRef(tp.default)}` : '';
      return `${tp.name}${def}`;
    });
    const names = model.typeParams.map((tp) => tp.name);
    return { decl: `<${params.join(', ')}>`, usage: `<${names.join(', ')}>` };
  }
  if (ctx?.apiSurface?.interfaces) {
    const domainName = resolveInterfaceName(model.name, ctx);
    const baseline = ctx.apiSurface.interfaces[domainName];
    if (baseline?.fields) {
      const baselineSourceFile = (baseline as any).sourceFile as string | undefined;
      const { modelToService, resolveDir } = createServiceDirResolver(ctx.spec.models, ctx.spec.services, ctx);
      const generatedPath = `src/${resolveDir(modelToService.get(model.name))}/interfaces/${fileName(model.name)}.interface.ts`;
      const pathMatches = !baselineSourceFile || baselineSourceFile === generatedPath;
      const knownNames = buildKnownTypeNames(ctx.spec.models, ctx);
      if (pathMatches && isBaselineGeneric(baseline.fields, knownNames)) {
        return {
          decl: '<GenericType extends Record<string, unknown> = Record<string, unknown>>',
          usage: '<GenericType>',
        };
      }
    }
  }
  return { decl: '', usage: '' };
}

// ---------------------------------------------------------------------------
// Baseline incompatibility detection
// ---------------------------------------------------------------------------

export function serializerHasBaselineIncompatibility(
  model: Model,
  baselineResponse: BaselineInterface | undefined,
  baselineDomain?: BaselineInterface,
  ctx?: EmitterContext,
): boolean {
  if (!baselineResponse?.fields) return false;

  const irWireFields = new Set<string>();
  const irDomainFields = new Set<string>();
  const catchAll = emittedCatchAllField(model);
  for (const field of model.fields) {
    // The catch-all map is a domain field, but it names no wire key.
    if (field !== catchAll) irWireFields.add(wireFieldName(field.name));
    irDomainFields.add(fieldName(field.domainName ?? field.name));
  }

  for (const [wireField2, fieldDef] of Object.entries(baselineResponse.fields)) {
    if (fieldDef.optional) continue;
    if (!irWireFields.has(wireField2)) {
      return true;
    }
  }

  if (baselineDomain?.fields) {
    const baselineRequiredFields = Object.entries(baselineDomain.fields)
      .filter(([, f]) => !f.optional)
      .map(([name]) => name);
    const unmatchedCount = baselineRequiredFields.filter((n) => !irDomainFields.has(n)).length;
    if (unmatchedCount > 0 && baselineRequiredFields.length > 0) {
      const unmatchedRatio = unmatchedCount / baselineRequiredFields.length;
      if (unmatchedRatio > 0.3) {
        return true;
      }
    }
  }

  if (ctx?.apiSurface?.interfaces) {
    const modelSourceFile = (baselineResponse as any)?.sourceFile as string | undefined;
    const responseDir = modelSourceFile ? modelSourceFile.split('/').slice(0, 2).join('/') : null;

    for (const field of model.fields) {
      let fieldType = field.type;
      if (fieldType.kind === 'nullable') fieldType = fieldType.inner;
      if (fieldType.kind !== 'array' && fieldType.kind !== 'model') continue;
      const innerType = fieldType.kind === 'array' ? fieldType.items : fieldType;
      if (innerType.kind !== 'model') continue;

      const nestedWireName = wireInterfaceName(resolveInterfaceName(innerType.name, ctx));
      const wireField3 = wireFieldName(field.name);
      const baselineWireField2 = baselineResponse.fields![wireField3];
      if (!baselineWireField2) continue;

      const baselineTypeNames: string[] = baselineWireField2.type.match(/\b[A-Z][a-zA-Z0-9]*Response\b/g) || [];
      if (baselineTypeNames.length > 0 && !baselineTypeNames.includes(nestedWireName)) {
        return true;
      }

      if (baselineWireField2.type.includes(nestedWireName) || baselineWireField2.type.match(/\b[A-Z]\w*Response\b/)) {
        const typeNames: string[] = baselineWireField2.type.match(/\b[A-Z][a-zA-Z0-9]*\b/g) || [];
        for (const typeName of typeNames) {
          if (typeName === 'Record' || typeName === 'Array') continue;
          const nestedIface = ctx.apiSurface!.interfaces![typeName];
          if (!nestedIface) continue;
          const nestedSrc = (nestedIface as any).sourceFile as string | undefined;
          if (!nestedSrc || !responseDir) continue;
          const nestedDir = nestedSrc.split('/').slice(0, 2).join('/');
          if (nestedDir !== responseDir) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Field assignment planning
// ---------------------------------------------------------------------------

export function planDeserializeField(
  field: Field,
  baselineDomain: BaselineInterface | undefined,
  baselineResponse: BaselineInterface | undefined,
  skipFormatFields: Set<string>,
  ctx: EmitterContext,
): { line: string; skip: boolean } {
  const domain = fieldName(field.domainName ?? field.name);
  const wire = wireFieldName(field.name);
  const wireAccess = `response.${wire}`;
  const skip = skipFormatFields.has(field.name);

  // Fallback selection considers both the IR field type and the baseline
  // domain field. When baseline declares the field as `optional`
  // (undefined-permitting) but the IR is nullable (null-only), prefer
  // `undefined` so the deserialize output matches the baseline interface
  // signature. Otherwise the assignment becomes
  // `Record<...> | null → Record<...> | undefined` (TS2322).
  const baselineDomainField = baselineDomain?.fields?.[domain];
  const baselineDomainAcceptsNull = baselineDomainField?.type?.includes('null') ?? false;
  let fallbackForNullable: string;
  if (field.type.kind === 'nullable') {
    fallbackForNullable =
      baselineDomainField && baselineDomainField.optional && !baselineDomainAcceptsNull ? 'undefined' : 'null';
  } else {
    fallbackForNullable = 'undefined';
  }
  // An optional, nullable nested value can be missing on older payloads.
  // Preserve the distinction between absent and explicitly cleared.
  if (
    field.type.kind === 'nullable' &&
    field.type.inner.kind === 'model' &&
    (!field.required || baselineDomainField?.optional || (baselineDomain && !baselineDomainField)) &&
    (!baselineDomainField || (baselineDomainField.optional && baselineDomainAcceptsNull))
  ) {
    fallbackForNullable = wireAccess;
  }
  const expr = skip ? wireAccess : deserializeExpression(field.type, wireAccess, ctx, fallbackForNullable);

  const isNewField = baselineDomain && !baselineDomain.fields?.[domain];
  // An API can require a collection that older SDK responses still omit.
  // Guard the conversion using the wire interface we actually emitted.
  const effectivelyOptional = !field.required || isNewField || baselineResponse?.fields?.[wire]?.optional;

  const guard = planDeserializeGuard(
    field,
    expr,
    wireAccess,
    effectivelyOptional,
    isNewField,
    baselineResponse,
    ctx,
    baselineDomainField?.optional ?? false,
  );
  return { line: emitAssignment(domain, expr, wireAccess, guard), skip: false };
}

function planDeserializeGuard(
  field: Field,
  expr: string,
  wireAccess: string,
  effectivelyOptional: boolean | null | undefined,
  isNewField: boolean | null | undefined,
  baselineResponse: BaselineInterface | undefined,
  ctx: EmitterContext,
  domainFieldOptional: boolean | null | undefined,
): GuardStrategy {
  if (effectivelyOptional && expr !== wireAccess && needsNullGuard(field.type, ctx)) {
    const fallback = field.type.kind === 'nullable' ? 'null' : 'undefined';
    return { kind: 'null-check', fallback };
  }

  if (field.required && expr === wireAccess) {
    const wire = wireFieldName(field.name);
    const responseFieldInfo = baselineResponse?.fields?.[wire];
    const responseFieldOptional = responseFieldInfo?.optional ?? false;
    // Required maps are collections. Older payloads can omit them, and the
    // generated response type keeps that optionality on the next run.
    // Keep the empty map default when the generated SDK becomes the baseline.
    if (responseFieldOptional && field.type.kind === 'map') return { kind: 'coalesce', fallback: '{}' };
    // Only fabricate a default (e.g. `''`) when the emitted DOMAIN field is
    // required — it must carry a value. When the domain field is optional
    // (preserved from a baseline that declared it optional, even though the IR
    // marks it required), coalescing to `''` violates the `?:` contract and
    // changes runtime behavior vs. the hand-written serializer (an absent value
    // was `undefined`, not `''`). Pass through instead so `undefined` is kept.
    const needsFallback = (responseFieldOptional || !!isNewField) && !domainFieldOptional;
    const fallback = needsFallback ? defaultForType(field.type) : null;
    if (fallback) {
      return { kind: 'coalesce', fallback };
    }
  }

  return { kind: 'direct' };
}

export function planSerializeField(
  field: Field,
  baselineDomain: BaselineInterface | undefined,
  baselineResponse: BaselineInterface | undefined,
  skipFormatFields: Set<string>,
  ctx: EmitterContext,
): { line: string; skip: boolean } {
  const wire = wireFieldName(field.name);
  const domain = fieldName(field.domainName ?? field.name);
  const domainAccess = `model.${domain}`;
  const skip = skipFormatFields.has(field.name);

  // Symmetric to `planDeserializeField`: when the baseline wire is
  // `optional` (undefined) but the IR is nullable, fall back to
  // `undefined` so the serialized output matches the baseline wire shape.
  const baselineWireField = baselineResponse?.fields?.[wire];
  const baselineWireAcceptsNull = baselineWireField?.type?.includes('null') ?? false;
  let fallbackForNullable: string;
  if (field.type.kind === 'nullable') {
    fallbackForNullable =
      baselineWireField && baselineWireField.optional && !baselineWireAcceptsNull ? 'undefined' : 'null';
  } else {
    fallbackForNullable = 'undefined';
  }
  // On optional request fields, omission and an explicit null have
  // different API semantics. Keep both through date and model conversions.
  if (
    field.type.kind === 'nullable' &&
    !field.required &&
    (!baselineWireField || (baselineWireField.optional && baselineWireAcceptsNull))
  ) {
    fallbackForNullable = domainAccess;
  }
  const expr = skip ? domainAccess : serializeExpression(field.type, domainAccess, ctx, fallbackForNullable);

  const isNewSerField = baselineDomain && !baselineDomain.fields?.[domain];
  const effectivelyOptionalSer = !field.required || isNewSerField;

  const guard = planSerializeGuard(
    field,
    expr,
    domainAccess,
    effectivelyOptionalSer,
    isNewSerField,
    baselineDomain,
    baselineResponse,
    ctx,
  );
  return { line: emitAssignment(wire, expr, domainAccess, guard), skip: false };
}

/**
 * Whether the wire field must carry a value on serialize. Mirrors the interface
 * emitter's optionality decision: a captured baseline's `optional` flag is only
 * authoritative when the baseline is compatible with the IR field
 * (`baselineFieldCompatible`). When it isn't — e.g. the IR marks the field
 * optional+nullable but a stale baseline snapshot recorded the wire field as
 * required — the interface layer re-derives optionality from the IR and emits
 * the field as optional (`models.ts` `baselineFieldCompatible` gate). The
 * serializer must follow suit; otherwise it coalesces omitted values to
 * `?? null` for a field its own response interface declares optional, turning
 * every partial update into an unintended field clear.
 */
function baselineWireRequired(baselineWireField: BaselineFieldInfo | undefined, field: Field): boolean {
  if (baselineWireField && baselineFieldCompatible(baselineWireField, field)) {
    return !baselineWireField.optional;
  }
  return field.required;
}

function planSerializeGuard(
  field: Field,
  expr: string,
  domainAccess: string,
  effectivelyOptionalSer: boolean | null | undefined,
  isNewSerField: boolean | null | undefined,
  baselineDomain: BaselineInterface | undefined,
  baselineResponse: BaselineInterface | undefined,
  ctx: EmitterContext,
): GuardStrategy {
  const wire = wireFieldName(field.name);
  const domain = fieldName(field.name);

  // The interface keeps a field optional when the existing SDK declares it so,
  // also when the spec requires the field. A conversion reads the value
  // (`.toISOString()`, `Object.entries`), so it needs the guard then too.
  const declaredOptional = baselineDomain?.fields?.[domain]?.optional ?? false;
  const shouldGuardSer = effectivelyOptionalSer || field.type.kind === 'nullable' || declaredOptional;
  if (expr !== domainAccess && needsNullGuard(field.type, ctx) && shouldGuardSer) {
    let fallback: string = field.type.kind === 'nullable' ? 'null' : 'undefined';
    // If the wire side is required but the field guard would otherwise emit
    // `undefined`, the assignment becomes `string | undefined → string`.
    // Pick a non-undefined fallback that satisfies the wire type:
    //   - `null` when the wire type accepts null
    //   - the string-defaulting `defaultForType(field.type)` (e.g. `''`)
    //     for required-string wires
    const baselineWireField = baselineResponse?.fields?.[wire];
    const wireRequired = baselineWireField ? !baselineWireField.optional : field.required;
    if (fallback === 'undefined' && wireRequired) {
      const wireAcceptsNull = baselineWireField?.type?.includes('null');
      fallback = wireAcceptsNull ? 'null' : (defaultForType(field.type) ?? 'undefined');
    }
    return { kind: 'null-check', fallback };
  }

  const baselineWireField = baselineResponse?.fields?.[wire];
  const baselineDomainField = baselineDomain?.fields?.[domain];
  const isNewFieldOnExistingDomain = baselineDomain && !baselineDomainField;
  const domainFieldIsOptional =
    !field.required || (baselineDomainField?.optional ?? false) || !!isNewFieldOnExistingDomain;
  const wireFieldIsRequired = baselineWireRequired(baselineWireField, field);
  const needsUndefinedCoalesce = domainFieldIsOptional && wireFieldIsRequired && expr === domainAccess;

  if (needsUndefinedCoalesce) {
    const wireHasNull = baselineWireField?.type?.includes('null') || field.type.kind === 'nullable';
    if (wireHasNull) {
      return { kind: 'coalesce', fallback: 'null' };
    }
    return { kind: 'non-null-assert' };
  }

  if (field.type.kind === 'nullable' && expr === domainAccess) {
    const domainWireField2 = wireFieldName(field.name);
    const responseBaselineField2 = baselineResponse?.fields?.[domainWireField2];
    const baselineDomainField2 = baselineDomain?.fields?.[domain];
    const domainResponseMismatch =
      baselineDomainField2 &&
      !baselineDomainField2.optional &&
      responseBaselineField2 &&
      responseBaselineField2.optional;
    const fieldEffectivelyOptional = !field.required || !!isNewSerField || !!domainResponseMismatch;
    // Only coalesce when the wire field is REQUIRED — it must carry a value, so
    // a nullish domain value has to become `null` (or `undefined` if the wire
    // rejects null). When the wire field is itself optional, a passthrough is
    // correct and compat-faithful: `undefined` omits the field (matching the
    // hand-written serializers) and an explicit `null` is preserved. Inventing
    // `?? null` here would send `description: null` for an omitted optional
    // field, turning a partial update into an unintended clear (and
    // `organization_id: null` for an absent optional, non-nullable-per-spec
    // body field — a wire behavior change).
    const wireFieldIsRequired2 = baselineWireRequired(responseBaselineField2, field);
    if (fieldEffectivelyOptional && wireFieldIsRequired2) {
      // The wire side may not accept `null` (e.g. `metadata?: Record<...>`).
      // Fall back to `undefined` in that case so the assignment matches the
      // baseline wire field's actual type.
      const wireAcceptsNull = responseBaselineField2?.type?.includes('null') ?? true;
      const fallback = wireAcceptsNull ? 'null' : 'undefined';
      return { kind: 'coalesce', fallback };
    }
  }

  return { kind: 'direct' };
}

function emitAssignment(lhs: string, expr: string, accessExpr: string, guard: GuardStrategy): string {
  switch (guard.kind) {
    case 'direct':
      return `  ${lhs}: ${expr},`;
    case 'null-check':
      if (expr.includes(`${accessExpr} != null ?`)) {
        return `  ${lhs}: ${expr},`;
      }
      return `  ${lhs}: ${accessExpr} != null ? ${expr} : ${guard.fallback},`;
    case 'coalesce':
      return `  ${lhs}: ${expr} ?? ${guard.fallback},`;
    case 'non-null-assert':
      return `  ${lhs}: ${expr}!,`;
  }
}

// ---------------------------------------------------------------------------
// Serializer file emission helpers
// ---------------------------------------------------------------------------

interface SerializerContext {
  modelToService: Map<string, string>;
  /** Enum name → IR service, so a remapped enum's domain type can be imported
   *  from its owning service directory. */
  enumToService: Map<string, string>;
  resolveDir: (irService: string | undefined) => string;
  dedup: Map<string, string>;
  skippedSerializeModels: Set<string>;
  /** Models reachable from any response — anything outside this set is
   *  request-only and won't have a `deserialize<X>` emitted. `undefined`
   *  means "no usage info available, assume deserialize exists". */
  responseReachableModels: Set<string> | undefined;
  ctx: EmitterContext;
}

export function buildSerializerImports(
  model: Model,
  serializerPath: string,
  dirName: string,
  domainName: string,
  responseName: string,
  sctx: SerializerContext,
): string[] {
  const lines: string[] = [];
  const interfacePath = `src/${dirName}/interfaces/${fileName(model.name)}.interface.ts`;
  // Single-form baselines (`wireInterfaceName` returns the same name as
  // `domainName`) only export one symbol — don't duplicate the import.
  const symbols = domainName === responseName ? domainName : `${domainName}, ${responseName}`;
  lines.push(`import type { ${symbols} } from '${relativeImport(serializerPath, interfacePath)}';`);

  const nestedModelRefs = new Set<string>();
  for (const type of serializedFieldTypes(model, sctx.ctx)) {
    for (const ref of collectSerializedModelRefs(type)) {
      if (ref !== model.name) nestedModelRefs.add(ref);
    }
  }

  for (const dep of nestedModelRefs) {
    const depService = sctx.modelToService.get(dep);
    const depDir = sctx.resolveDir(depService);
    const depName = resolveInterfaceName(dep, sctx.ctx);
    const depIsOwned = isNodeOwnedService(sctx.ctx, depService);

    // Locate the serializer file, in priority order:
    //   1. The actual file containing `deserialize${depName}` per
    //      live-surface (e.g. `deserializeAuditLogSchema` lives in
    //      `create-audit-log-schema.serializer.ts`, not in the predictable
    //      `audit-log-schema.serializer.ts`).
    //   2. The baseline interface's adjacent serializer file path.
    //   3. The IR-name path — this is where the emitter writes the
    //      serializer it's producing this run.
    const baselineSrc = depIsOwned
      ? undefined
      : (sctx.ctx.apiSurface?.interfaces?.[depName] as { sourceFile?: string } | undefined)?.sourceFile;
    const baselineSerializerPath = baselineSrc
      ? baselineSrc.replace('/interfaces/', '/serializers/').replace('.interface.ts', '.serializer.ts')
      : null;
    const irNameSerializerPath = `src/${depDir}/serializers/${fileName(dep)}.serializer.ts`;

    const liveDeserPath = depIsOwned ? undefined : liveSurfaceFunctionPath(`deserialize${depName}`);
    const liveSerPath = depIsOwned ? undefined : liveSurfaceFunctionPath(`serialize${depName}`);
    const depSerializerPath =
      liveDeserPath ??
      liveSerPath ??
      (baselineSerializerPath && liveSurfaceHasFile(baselineSerializerPath)
        ? baselineSerializerPath
        : irNameSerializerPath);

    const rel = relativeImport(serializerPath, depSerializerPath);
    const canon = sctx.dedup.get(dep);
    const depSkipSerialize =
      sctx.skippedSerializeModels.has(dep) || (canon != null && sctx.skippedSerializeModels.has(canon));
    const depSkipDeserialize =
      sctx.responseReachableModels !== undefined &&
      !sctx.responseReachableModels.has(dep) &&
      (canon == null || !sctx.responseReachableModels.has(canon));

    // Decide whether this serializer is reachable at runtime:
    //   - file on disk → honor what it exports (hasDeser/hasSer)
    //   - file NOT on disk → only safe to import if the emitter is
    //     producing the dep's serializer this run, which only happens
    //     when `modelHasNewFields` says the dep needs regeneration.
    //
    // Skip the import otherwise. The serializer body falls back to a
    // pass-through expression when it can't call the helper.
    const hasDeser = liveSurfaceHasFunction(`deserialize${depName}`);
    const hasSer = liveSurfaceHasFunction(`serialize${depName}`);
    const fileExists = !depIsOwned && liveSurfaceHasFile(depSerializerPath);
    if (fileExists && !hasDeser && !hasSer) continue;
    if (!fileExists) {
      const depModel = sctx.ctx.spec.models.find((m) => m.name === dep);
      const willGenerateSerializer = depModel ? depIsOwned || modelHasNewFields(depModel, sctx.ctx) : true;
      if (!willGenerateSerializer) continue;
    }

    // Mixed: file exists, only one of the pair is exported. Import only
    // what's present so we don't synthesize a missing symbol. The body
    // emitter's `bodyArgExpr` already falls through when it sees a missing
    // serialize function.
    if (fileExists && depSkipSerialize) {
      if (hasDeser) lines.push(`import { deserialize${depName} } from '${rel}';`);
      continue;
    }
    if (fileExists && !hasSer) {
      lines.push(`import { deserialize${depName} } from '${rel}';`);
      continue;
    }
    if (fileExists && !hasDeser) {
      lines.push(`import { serialize${depName} } from '${rel}';`);
      continue;
    }

    if (depSkipSerialize && depSkipDeserialize) continue;
    if (depSkipSerialize) {
      lines.push(`import { deserialize${depName} } from '${rel}';`);
    } else if (depSkipDeserialize) {
      lines.push(`import { serialize${depName} } from '${rel}';`);
    } else {
      lines.push(`import { deserialize${depName}, serialize${depName} } from '${rel}';`);
    }
  }

  // Type imports for any remapped enum the model deserializes — the file-local
  // mapper's return type (domain, e.g. `): DirectoryState =>`) and its param
  // type (wire companion, e.g. `(value: DirectoryStateResponse)`). Both are
  // declared in the same interface file.
  for (const enumName of collectRemappedEnumDeps(model, sctx.ctx)) {
    const enumDir = sctx.resolveDir(sctx.enumToService.get(enumName));
    const enumInterfacePath = `src/${enumDir}/interfaces/${fileName(enumName)}.interface.ts`;
    lines.push(
      `import type { ${enumName}, ${wireEnumName(enumName)} } from '${relativeImport(serializerPath, enumInterfacePath)}';`,
    );
  }
  lines.push('');
  return lines;
}

/**
 * The type each field's serializer line converts. A named field converts its
 * own type, and a map of models passes through as it is. The catch-all map is
 * the exception: its lines convert every entry (`catchAllDeserializeLine`), so
 * it stands for its value type here and pulls in the helpers its values need.
 * A map whose values hold a variant dispatcher does the same, because its
 * line converts each value (`convertElements`).
 *
 * A variant dispatcher converts no field of its own. Its serializer calls the
 * serializer of each variant, so the variants are its types.
 */
function serializedFieldTypes(model: Model, ctx: EmitterContext): TypeRef[] {
  const dispatch = variantDispatchOf(model);
  if (dispatch) return dispatch.variants;
  const catchAll = emittedCatchAllField(model);
  return model.fields.map((field) =>
    field === catchAll ? catchAllValueType(field) : withoutDispatcherMaps(field.type, ctx),
  );
}

/** `ref`, with each map whose values hold a variant dispatcher changed into its value type. */
function withoutDispatcherMaps(ref: TypeRef, ctx: EmitterContext): TypeRef {
  switch (ref.kind) {
    case 'map':
      return holdsVariantDispatcher(ref.valueType, ctx) ? withoutDispatcherMaps(ref.valueType, ctx) : ref;
    case 'array': {
      const items = withoutDispatcherMaps(ref.items, ctx);
      return items === ref.items ? ref : { ...ref, items };
    }
    case 'nullable': {
      const inner = withoutDispatcherMaps(ref.inner, ctx);
      return inner === ref.inner ? ref : { ...ref, inner };
    }
    default:
      return ref;
  }
}

function catchAllValueType(catchAll: Field): TypeRef {
  return (catchAll.type as { valueType: TypeRef }).valueType;
}

/**
 * The wire keys the named fields of a model claim, each as a string literal.
 * Every other key of the wire object is an entry of the catch-all map.
 */
function namedWireKeys(model: Model, catchAll: Field): string[] {
  const keys = new Set<string>();
  for (const field of model.fields) {
    if (field !== catchAll) keys.add(wireFieldName(field.name));
  }
  return [...keys].map((key) => tsStringLiteral(key));
}

/** The name of the constant that holds a model's `namedWireKeys`. */
function namedKeysConstant(domainName: string): string {
  return `${domainName.charAt(0).toLowerCase()}${domainName.slice(1)}NamedKeys`;
}

/**
 * The deserializer line of the catch-all map: every key of the wire object no
 * named field claims, each value converted as the map's values are.
 *
 * A model that is only the map reads its values through the index signature
 * of its wire interface, which types them. Beside named fields that signature
 * is `unknown` (see `generateModels`), so the line casts the entries once and
 * the conversion types each value again.
 */
function catchAllDeserializeLine(model: Model, catchAll: Field, domainName: string, ctx: EmitterContext): string {
  const domain = fieldName(catchAll.domainName ?? catchAll.name);
  const converted = deserializeExpression(catchAllValueType(catchAll), 'value', ctx);
  if (namedWireKeys(model, catchAll).length === 0) {
    if (converted === 'value') return `  ${domain}: { ...response },`;
    return `  ${domain}: Object.fromEntries(Object.entries(response).map(([key, value]) => [key, ${converted}] as const)),`;
  }
  const entries = `(Object.entries(response) as [string, any][]).filter(([key]) => !${namedKeysConstant(domainName)}.has(key))`;
  if (converted === 'value') return `  ${domain}: Object.fromEntries(${entries}),`;
  return `  ${domain}: Object.fromEntries(${entries}.map(([key, value]) => [key, ${converted}] as const)),`;
}

/**
 * The serializer line of the catch-all map: its entries spread into the wire
 * object, each value converted as the map's values are.
 *
 * An entry never reaches the wire under the key of a named field, and the
 * line needs no filter for that. It comes first in the object literal, and
 * `emitSerializerBody` writes each named field after it as an explicit key,
 * also when the value is `undefined`. The named key then hides an entry of
 * the same key, and `JSON.stringify` leaves out a key whose value is
 * `undefined`. A named field written as a conditional spread would break
 * this, so the tests run the generated serializers.
 */
function catchAllSerializeLine(catchAll: Field, ctx: EmitterContext): string {
  const access = `model.${fieldName(catchAll.domainName ?? catchAll.name)}`;
  const converted = serializeExpression(catchAllValueType(catchAll), 'value', ctx);
  if (converted === 'value') return `  ...${access},`;
  return `  ...Object.fromEntries(Object.entries(${access} ?? {}).map(([key, value]) => [key, ${converted}] as const)),`;
}

/**
 * The fields of `model` whose wire value the serializer keeps, with no format
 * conversion: a big integer that the existing SDK declares with another type
 * (`number`). A timestamp always converts.
 *
 * An SDK that declares `bigint` has the converted type already. The generator
 * writes that type on the first run, so the conversion must stay on each
 * later run. Without it, the deserializer returns a `number` for a `bigint`
 * field.
 *
 * The serializer tests call this function too (see tests.ts), so that a test
 * expects the value that the serializer returns.
 */
export function buildSkipFormatFields(model: Model, baselineDomain: BaselineInterface | undefined): Set<string> {
  const skipFormatFields = new Set<string>();
  if (baselineDomain) {
    for (const field of model.fields) {
      if (skipFormatFields.has(field.name)) continue;
      const baselineField = baselineDomain.fields?.[fieldName(field.name)];
      if (baselineField && !baselineField.type.includes('Date') && hasFormatConversion(field.type)) {
        if (hasDateTimeConversion(field.type)) continue;
        if (/\bbigint\b/.test(baselineField.type)) continue;
        skipFormatFields.add(field.name);
      }
    }
  }
  return skipFormatFields;
}

export function shouldSkipSerializeForModel(
  model: Model,
  baselineResponse: BaselineInterface | undefined,
  baselineDomain: BaselineInterface | undefined,
  dedup: Map<string, string>,
  skippedSerializeModels: Set<string>,
  ctx: EmitterContext,
): boolean {
  let shouldSkip =
    serializerHasBaselineIncompatibility(model, baselineResponse, baselineDomain, ctx) ||
    hasUnsafeSerializePassthrough(model, baselineDomain, baselineResponse, ctx);
  if (!shouldSkip) {
    for (const type of serializedFieldTypes(model, ctx)) {
      for (const ref of collectSerializedModelRefs(type)) {
        if (skippedSerializeModels.has(ref)) {
          shouldSkip = true;
          break;
        }
        const canon = dedup.get(ref);
        if (canon && skippedSerializeModels.has(canon)) {
          shouldSkip = true;
          break;
        }
        const resolved = resolveInterfaceName(ref, ctx);
        if (wireInterfaceName(resolved) !== resolved && !helperExists(`serialize${resolved}`, ref, ctx)) {
          shouldSkip = true;
          break;
        }
      }
      if (shouldSkip) break;
    }
  }
  return shouldSkip;
}

export function emitSerializerBody(
  model: Model,
  domainName: string,
  responseName: string,
  typeParams: { decl: string; usage: string },
  baselineDomain: BaselineInterface | undefined,
  baselineResponse: BaselineInterface | undefined,
  skipFormatFields: Set<string>,
  shouldSkipSerialize: boolean,
  shouldSkipDeserialize: boolean,
  ctx: EmitterContext,
): string[] {
  const dispatch = variantDispatchOf(model);
  if (dispatch) {
    return emitVariantDispatcherBody(
      dispatch,
      domainName,
      responseName,
      shouldSkipSerialize,
      shouldSkipDeserialize,
      ctx,
    );
  }

  const lines: string[] = [];
  const effectiveShouldSkipSerialize =
    shouldSkipSerialize || hasUnsafeSerializePassthrough(model, baselineDomain, baselineResponse, ctx);

  // The catch-all `additionalProperties` map (oagen pushes it last) is no wire
  // key: the deserializer fills it with every entry no named field claims,
  // and the serializer writes its entries back at the top level.
  const catchAll = emittedCatchAllField(model);

  if (!shouldSkipDeserialize) {
    const namedKeys = catchAll ? namedWireKeys(model, catchAll) : [];
    if (namedKeys.length > 0) {
      lines.push(`const ${namedKeysConstant(domainName)} = new Set<string>([${namedKeys.join(', ')}]);`);
      lines.push('');
    }
    // File-local wire→domain mappers for remapped enum fields, emitted before
    // the deserializer that calls them (see deserializeExpression's enum case).
    for (const enumName of collectRemappedEnumDeps(model, ctx)) {
      lines.push(...renderEnumMapper(enumName, ctx, 'deserialize'), '');
    }
    const seenDeserFields = new Set<string>();
    const deserParamPrefix = model.fields.length === 0 ? '_' : '';
    lines.push(`export const deserialize${domainName} = ${typeParams.decl}(`);
    lines.push(`  ${deserParamPrefix}response: ${responseName}${typeParams.usage},`);
    lines.push(`): ${domainName}${typeParams.usage} => ({`);
    for (const field of model.fields) {
      const domain = fieldName(field.name);
      if (seenDeserFields.has(domain)) continue;
      seenDeserFields.add(domain);
      if (field === catchAll) {
        lines.push(catchAllDeserializeLine(model, field, domainName, ctx));
        continue;
      }
      const plan = planDeserializeField(field, baselineDomain, baselineResponse, skipFormatFields, ctx);
      if (!plan.skip) lines.push(plan.line);
    }
    lines.push('});');
  }

  if (!effectiveShouldSkipSerialize) {
    if (!shouldSkipDeserialize) lines.push('');
    for (const enumName of collectRemappedEnumDeps(model, ctx)) {
      lines.push(...renderEnumMapper(enumName, ctx, 'serialize'), '');
    }
    const serParamPrefix = model.fields.length === 0 ? '_' : '';
    lines.push(`export const serialize${domainName} = ${typeParams.decl}(`);
    lines.push(`  ${serParamPrefix}model: ${domainName}${typeParams.usage},`);
    lines.push(`): ${responseName}${typeParams.usage} => ({`);
    if (catchAll) lines.push(catchAllSerializeLine(catchAll, ctx));
    const seenSerFields = new Set<string>();
    for (const field of model.fields) {
      if (field === catchAll) continue;
      const wire = wireFieldName(field.name);
      if (seenSerFields.has(wire)) continue;
      seenSerFields.add(wire);
      const plan = planSerializeField(field, baselineDomain, baselineResponse, skipFormatFields, ctx);
      if (!plan.skip) lines.push(plan.line);
    }
    lines.push('});');
  }

  return lines;
}

/**
 * The serializer functions of a variant dispatcher (see `variant-dispatch.ts`).
 *
 * Each function reads the discriminator property and calls the function of
 * the variant that the mapping gives. A value that the mapping does not have
 * is no error: it stays as it is, as an unknown value of a union field does
 * (`renderDiscriminatorSwitch`). Thus an SDK that is older than the API still
 * decodes the response, and `serialize(deserialize(x))` keeps `x`.
 *
 * When each variant pins the property to its mapping value, TypeScript
 * narrows the parameter in each `case` and the functions need no cast. A
 * mapping that sends two values to one variant, or a variant that does not
 * declare the property as a literal, has no such narrowing. Then the switch
 * reads the property through `any` and compares its text.
 */
function emitVariantDispatcherBody(
  dispatch: DiscriminatedBaseUnion,
  domainName: string,
  responseName: string,
  shouldSkipSerialize: boolean,
  shouldSkipDeserialize: boolean,
  ctx: EmitterContext,
): string[] {
  const property = dispatch.discriminator.property;
  const modelsByName = new Map(ctx.spec.models.map((model) => [model.name, model]));
  const cases = Object.entries(dispatch.discriminator.mapping).map(([value, variant]) => {
    const field = modelsByName.get(variant)?.fields.find((candidate) => candidate.name === property);
    // The variant pins the property when it declares the mapping value as a literal.
    const pin = field?.type.kind === 'literal' && String(field.type.value) === value ? field.type.value : undefined;
    return {
      value,
      variant,
      // The literal as the variant declares it: a boolean or a number has no quotes.
      label: pin !== undefined && typeof pin !== 'string' ? String(pin) : tsStringLiteral(value),
      domainKey: field && pin !== undefined ? fieldName(field.domainName ?? field.name) : undefined,
    };
  });
  const wireKey = wireFieldName(property);
  const domainKeys = new Set(cases.map((entry) => entry.domainKey));
  const narrows = cases.length > 0 && cases.every((entry) => entry.domainKey !== undefined);
  const domainKey = narrows && domainKeys.size === 1 ? cases[0].domainKey! : fieldName(property);

  const lines: string[] = [];
  const emit = (direction: 'deserialize' | 'serialize'): void => {
    const deserialize = direction === 'deserialize';
    const param = deserialize ? 'response' : 'model';
    const [from, to] = deserialize ? [responseName, domainName] : [domainName, responseName];
    const key = deserialize ? wireKey : domainKey;
    const typed = narrows && (deserialize || domainKeys.size === 1);
    const subject = typed ? `${param}${tsPropertyAccess(key)}` : `String((${param} as any)${tsPropertyAccess(key)})`;
    const argument = typed ? param : `${param} as any`;
    const convert = deserialize ? deserializeExpression : serializeExpression;
    const unchanged = `return ${param} as unknown as ${to};`;

    if (lines.length > 0) lines.push('');
    lines.push(
      `/** ${deserialize ? 'Deserializes' : 'Serializes'} the variant that \`${key}\` selects. A value with an unknown \`${key}\` stays as it is. */`,
    );
    lines.push(`export const ${direction}${domainName} = (`);
    lines.push(`  ${param}: ${from},`);
    lines.push(`): ${to} => {`);
    lines.push(`  switch (${subject}) {`);
    for (const entry of cases) {
      const expr = convert({ kind: 'model', name: entry.variant }, argument, ctx);
      lines.push(`    case ${typed ? entry.label : tsStringLiteral(entry.value)}:`);
      // No helper for the variant: its wire shape and its domain shape are the same.
      lines.push(expr === argument ? `      ${unchanged}` : `      return ${expr};`);
    }
    lines.push('    default:');
    lines.push(`      ${unchanged}`);
    lines.push('  }');
    lines.push('};');
  };

  if (!shouldSkipDeserialize) emit('deserialize');
  if (!shouldSkipSerialize) emit('serialize');
  return lines;
}

function hasUnsafeSerializePassthrough(
  model: Model,
  baselineDomain: BaselineInterface | undefined,
  baselineResponse: BaselineInterface | undefined,
  ctx: EmitterContext,
): boolean {
  if (!baselineDomain?.fields || !baselineResponse?.fields) return false;

  const catchAll = emittedCatchAllField(model);
  for (const field of model.fields) {
    // The catch-all map names no wire key, so it has no wire field to compare.
    if (field === catchAll) continue;
    const domain = fieldName(field.name);
    const wire = wireFieldName(field.name);
    const domainField = baselineDomain.fields[domain];
    const wireField = baselineResponse.fields[wire];
    if (!domainField || !wireField || domainField.type === wireField.type) continue;

    const domainAccess = `model.${domain}`;
    if (serializeExpression(field.type, domainAccess, ctx) === domainAccess) {
      return true;
    }
  }

  return false;
}
