import type { Model, EmitterContext, GeneratedFile, TypeRef, Field } from '@workos/oagen';
import { mapTypeRef, discriminatedUnions } from './type-map.js';
import { findLossyDiscriminatedBases } from '../shared/discriminated-base.js';
import { readPriorFile } from '../shared/scoped-aggregate-merge.js';
import {
  className,
  deprecatedAnnotation,
  domainPropertyName,
  ktStringLiteral,
  humanize,
  primeReservedTypeNames,
  typealiasFile,
  KTLINT_MAX_LINE_LENGTH,
} from './naming.js';
import { enumCanonicalMap } from './enums.js';
import {
  isListWrapperModel,
  isListMetadataModel,
  collectNonPaginatedResponseModelNames,
  collectReferencedListMetadataModels,
  dedupedCatchAllField,
  catchAllHashMark,
  CATCH_ALL_FIELD_DESCRIPTION,
} from '../shared/model-utils.js';
import {
  isModelInScope,
  isScopedRun,
  fileExistsAfterRun,
  collectErrorOnlyModelNames,
  preferLiveCanonical,
  forcedModelNames,
} from '../shared/resolved-ops.js';
import { baselineConstructorParams, preserveConstructorOrder } from '../shared/baseline-constructor.js';

const KOTLIN_SRC_PREFIX = 'src/main/kotlin/';
const MODELS_PACKAGE = 'com.workos.models';
const MODELS_DIR = 'com/workos/models';

/**
 * The relative path (target-root-relative, matching the prior manifest) of the
 * per-model `.kt` FILE the emitter writes for a model. The aggregate gate
 * ({@link fileExistsAfterRun}) checks this exact path against the freshly-emitted
 * in-scope set and the prior manifest. Must stay in sync with the path used in
 * {@link emitDataClass} / {@link emitSealedUnion} / the typealias branch.
 */
function modelFilePath(modelName: string): string {
  return `${KOTLIN_SRC_PREFIX}${MODELS_DIR}/${className(modelName)}.kt`;
}

/**
 * Some specs leave string fields without `format: date-time` even though the
 * description (or the example) makes clear they carry an ISO-8601 timestamp.
 * Detect that here so we can promote the type to `OffsetDateTime` in the
 * Kotlin output.
 */
const ISO_8601_DESCRIPTION_RE = /\bISO[-_ ]?8601\b/i;

function looksLikeIso8601String(description: string | undefined): boolean {
  if (!description) return false;
  return ISO_8601_DESCRIPTION_RE.test(description);
}

function promoteIso8601TypeRef(type: TypeRef, description: string | undefined): TypeRef {
  if (!looksLikeIso8601String(description)) return type;
  const promote = (t: TypeRef): TypeRef => {
    if (t.kind === 'primitive' && t.type === 'string' && !t.format) {
      return { kind: 'primitive', type: 'string', format: 'date-time' };
    }
    if (t.kind === 'nullable') return { kind: 'nullable', inner: promote(t.inner) };
    return t;
  };
  return promote(type);
}

export function promoteFieldType(f: Field): Field {
  const promoted = promoteIso8601TypeRef(f.type, f.description);
  return promoted === f.type ? f : { ...f, type: promoted };
}

/**
 * Decide which models collapse onto another: structurally identical models
 * become `typealias`es of a canonical class (two passes, so models that only
 * differed by referencing aliased nested types collide too). Java callers
 * cannot see a `typealias`, so the Java snippet emitter uses this map to name
 * the class that actually exists.
 */
export function computeModelAliases(
  models: Model[],
  ctx: EmitterContext,
): {
  aliasOf: Map<string, string>;
  skipAsListWrapper: (m: Model) => boolean;
  skipAsListMetadata: (m: Model) => boolean;
} {
  // First pass: call mapTypeRef on every model field so discriminator info is
  // registered before we start emitting parents.
  for (const model of models) {
    for (const field of model.fields) mapTypeRef(field.type);
  }

  // Wrappers referenced as a non-paginated response (e.g. `VersionListResponse`
  // for `GET /vault/v1/kv/{id}/versions`) must still be emitted — the resource
  // code references them by name and pagination iterators don't unwrap them.
  const nonPaginatedRefs = collectNonPaginatedResponseModelNames(ctx.spec.services);
  const skipAsListWrapper = (m: Model): boolean => isListWrapperModel(m) && !nonPaginatedRefs.has(m.name);
  // A `ListMetadata`-shape model referenced by a surviving non-paginated
  // wrapper (e.g. vault's `VersionListResponse`) must still emit a data class
  // — otherwise the wrapper's class references a type that was never declared.
  const listMetadataNeeded = collectReferencedListMetadataModels(models, nonPaginatedRefs);
  const skipAsListMetadata = (m: Model): boolean => isListMetadataModel(m) && !listMetadataNeeded.has(m.name);

  // A sealed base is an interface, and each of its variants has that interface
  // as a supertype. A `typealias` to or from a model of another shape of class
  // would change that, so these models stay out of the deduplication.
  const sealedFamily = sealedFamilyNames(sealedBases(models, ctx));

  // Deduplication: identical structures become typealiases.
  // Pass 1: hash without nested-alias resolution.
  modelAliasMap = null;
  const hashGroupsPass1 = new Map<string, string[]>();
  for (const model of models) {
    if (skipAsListWrapper(model) || skipAsListMetadata(model)) continue;
    if (sealedFamily.has(model.name)) continue;
    if (model.fields.length === 0 && discriminatedUnions.has(className(model.name))) continue;
    const hash = structuralHash(model);
    if (!hashGroupsPass1.has(hash)) hashGroupsPass1.set(hash, []);
    hashGroupsPass1.get(hash)!.push(model.name);
  }

  // A model only error responses reach never takes a domain model's name,
  // however short its own.
  const errorOnly = collectErrorOnlyModelNames({ services: ctx.spec.services, models });
  const preferCanonical = preferLiveCanonical(errorOnly, preferShorterCanonical);
  const aliasOf = new Map<string, string>();
  for (const [hash, names] of hashGroupsPass1) {
    if (names.length <= 1 || hash === '') continue;
    const sorted = [...names].sort(preferCanonical);
    const canonical = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      if (hasRequestSuffix(sorted[i]) !== hasRequestSuffix(canonical)) continue;
      aliasOf.set(sorted[i], canonical);
    }
  }

  // Pass 2: re-hash with the alias map so models whose only difference was
  // referencing aliased vs canonical nested types now collide.
  modelAliasMap = aliasOf;
  const hashGroupsPass2 = new Map<string, string[]>();
  for (const model of models) {
    if (skipAsListWrapper(model) || skipAsListMetadata(model)) continue;
    if (sealedFamily.has(model.name)) continue;
    if (model.fields.length === 0 && discriminatedUnions.has(className(model.name))) continue;
    if (aliasOf.has(model.name)) continue; // already aliased in pass 1
    const hash = structuralHash(model);
    if (!hashGroupsPass2.has(hash)) hashGroupsPass2.set(hash, []);
    hashGroupsPass2.get(hash)!.push(model.name);
  }
  for (const [hash, names] of hashGroupsPass2) {
    if (names.length <= 1 || hash === '') continue;
    const sorted = [...names].sort(preferCanonical);
    const canonical = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      if (aliasOf.has(sorted[i])) continue;
      if (hasRequestSuffix(sorted[i]) !== hasRequestSuffix(canonical)) continue;
      aliasOf.set(sorted[i], canonical);
    }
  }

  return { aliasOf, skipAsListWrapper, skipAsListMetadata };
}

/**
 * Generate Kotlin `data class` models. Each model becomes a separate `.kt`
 * file under `com.workos.models`. Discriminated unions emit a sealed class
 * with Jackson `@JsonTypeInfo` / `@JsonSubTypes` annotations so the base type
 * picks the right variant at deserialization time.
 *
 * A lossy discriminated base (see `sealedBases`) becomes a sealed interface,
 * and the data class of each of its variants implements that interface.
 *
 * List wrappers (`{ data, list_metadata }`) and the shared `ListMetadata`
 * model are skipped — the hand-maintained runtime provides [Page]/[ListMetadata].
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  primeReservedTypeNames(ctx.spec);
  if (models.length === 0) return [];

  const { aliasOf, skipAsListWrapper, skipAsListMetadata } = computeModelAliases(models, ctx);
  const files: GeneratedFile[] = [];

  // A canonical an in-scope alias points at must exist after the run even
  // when it is itself out of scope and brand-new (it would be dropped) or on
  // disk as the former alias of that very model (the two files would alias
  // each other) — and so must every model its fields reach, under the names
  // it uses for them: force-emit that closure (see forcedModelNames).
  const forcedModels = forcedModelNames(models, aliasOf, ctx);
  const isWritten = (name: string): boolean => isModelInScope(name, ctx) || forcedModels.has(name);

  // The sealed interfaces that exist after the run, and the interfaces that
  // each variant implements. A variant must not name an interface that the
  // run does not write and the disk does not hold (see `isSealedAfterRun`).
  const sealed = sealedBases(models, ctx);
  const sealedSupertypes = new Map<string, SealedBase[]>();
  for (const base of sealed.values()) {
    if (!isSealedAfterRun(base, isWritten(base.model.name), ctx)) continue;
    for (const variant of base.variants) {
      sealedSupertypes.set(variant.name, [...(sealedSupertypes.get(variant.name) ?? []), base]);
    }
  }

  for (const model of models) {
    if (skipAsListWrapper(model) || skipAsListMetadata(model)) continue;
    const typeName = className(model.name);
    // FR-1.4: write per-model FILES only when in scope. Each model is its own
    // `.kt` file (no barrel), so an out-of-scope model left untouched on disk
    // stays importable. The WorkOSEvent sealed interface below is an aggregate
    // built from many event models, so it is NOT gated.
    const modelInScope = isWritten(model.name);

    // A lossy discriminated base: emit a sealed interface. Jackson reads the
    // discriminator and gives the data class of the variant.
    const sealedBase = sealed.get(model.name);
    if (sealedBase) {
      if (modelInScope) files.push(emitSealedBase(sealedBase, isWritten, ctx));
      continue;
    }

    // Parent of a discriminated union: emit a sealed class.
    if (model.fields.length === 0 && discriminatedUnions.has(typeName)) {
      if (modelInScope) {
        files.push(emitSealedUnion(typeName, discriminatedUnions.get(typeName)!, ctx));
      }
      continue;
    }

    const canonical = aliasOf.get(model.name);
    if (canonical) {
      const canonicalType = className(canonical);
      // Skip when different IR names collapse to the same output name
      if (typeName === canonicalType) continue;
      const aliasContent = typealiasFile(MODELS_PACKAGE, typeName, canonicalType);
      if (modelInScope) {
        files.push({
          path: `${KOTLIN_SRC_PREFIX}${MODELS_DIR}/${typeName}.kt`,
          content: aliasContent,
          overwriteExisting: true,
        });
      }
      continue;
    }

    if (modelInScope) {
      files.push(emitDataClass(model, ctx, sealedSupertypes.get(model.name)));
    }
  }

  // Generate the sealed WorkOSEvent interface. Collect all event envelope
  // models that have a literal `event` field and build the @JsonSubTypes
  // mapping so Jackson can deserialize directly to the correct concrete type.
  //
  // This is an AGGREGATE: it enumerates many event models by name. A scoped
  // (`--services`) run emits per-model `.kt` files only for in-scope models, so
  // listing a brand-new OUT-OF-SCOPE event model here would reference a
  // `ModelName::class` whose file is never written → "Unresolved reference"
  // (the WorkOSEvent.kt build break). Gate each entry so it appears only if its
  // model file will EXIST on disk after the run = in-scope (emitted now) ∪
  // already-on-disk (prior manifest; scoped runs never prune). Renamed/
  // removed-but-on-disk models still present under the same name in the spec are
  // retained; full runs include everything (gate is inert).
  const eventMapping: Array<{ wireValue: string; modelName: string }> = [];
  for (const model of models) {
    if (skipAsListWrapper(model) || skipAsListMetadata(model)) continue;
    if (aliasOf.has(model.name)) continue;
    // A sealed base is an interface of its own. It is not a class that
    // implements `WorkOSEvent`.
    if (sealed.has(model.name)) continue;
    if (!isEventEnvelopeModel(model)) continue;
    if (!fileExistsAfterRun(modelFilePath(model.name), isModelInScope(model.name, ctx), ctx)) continue;
    const eventField = model.fields.find((f) => f.name === 'event');
    if (eventField && eventField.type.kind === 'literal' && typeof eventField.type.value === 'string') {
      eventMapping.push({ wireValue: eventField.type.value, modelName: model.name });
    }
  }
  if (eventMapping.length > 0) {
    files.push(emitWorkOSEvent(eventMapping));
  }

  return files;
}

/**
 * Detect whether a model follows the webhook event envelope pattern:
 * has required `id`, `event`, `created_at` fields plus a `data` field.
 */
function isEventEnvelopeModel(model: Model): boolean {
  const fieldNames = new Set(model.fields.map((f) => f.name));
  return fieldNames.has('id') && fieldNames.has('event') && fieldNames.has('created_at') && fieldNames.has('data');
}

/**
 * The catch-all map field that the data class of `model` holds
 * (`dedupedCatchAllField`), or undefined. `renderFields` keeps the first
 * field of each property name. Thus a named field that has the property name
 * of the map leaves the class with no catch-all property.
 *
 * The map is not a wire key. Jackson fills it with each key that no named
 * property claims: `@JsonAnySetter` on the constructor parameter, which
 * Jackson 2.18 and later read. Jackson writes its entries at the top level:
 * `@JsonAnyGetter` on the getter.
 *
 * The map cannot hold one key: the name of the property itself. The Kotlin
 * module gives each constructor parameter a JSON name. Thus Jackson reads a
 * wire key `additionalProperties` as the full map, and then loses or refuses
 * the other entries. `@JsonIgnoreProperties` on the class makes Jackson
 * ignore that one key (`catchAllIgnoredKey`).
 */
export function dataClassCatchAll(model: Pick<Model, 'fields'>): Field | undefined {
  return dedupedCatchAllField(model, domainPropertyName);
}

/**
 * The one wire key that the catch-all map of a data class cannot hold. It is
 * the JSON name that the Kotlin module gives the constructor parameter: the
 * name of the property, with no backticks.
 */
function catchAllIgnoredKey(catchAll: Field): string {
  return domainPropertyName(catchAll).replace(/`/g, '');
}

function emitDataClass(model: Model, ctx: EmitterContext, sealedSupertypes: SealedBase[] = []): GeneratedFile {
  const typeName = className(model.name);
  const catchAll = dataClassCatchAll(model);
  const imports = collectImports(model.fields, catchAll);
  const implementsEvent = isEventEnvelopeModel(model);
  const isVariant = sealedSupertypes.length > 0;
  if (isVariant) imports.add('com.fasterxml.jackson.annotation.JsonTypeInfo');
  // WorkOSEvent sealed interface is generated in the same package — no import needed.
  const lines: string[] = [];
  lines.push(`package ${MODELS_PACKAGE}`);
  lines.push('');
  for (const imp of [...imports].sort()) lines.push(`import ${imp}`);
  if (imports.size > 0) lines.push('');

  appendKdoc(lines, model.description ?? `${typeName} model.`, 0);

  // When implementing WorkOSEvent, matching fields need `override`. So do
  // the properties that a sealed interface of the model declares.
  const overrideFields = new Set<string>(implementsEvent ? ['id', 'event', 'createdAt'] : []);
  for (const base of sealedSupertypes) {
    for (const member of base.members) overrideFields.add(domainPropertyName(member));
  }
  lines.push(
    ...classDeclaration(typeName, constructorFieldOrder(model, ctx), catchAll, {
      supertypes: [
        ...(implementsEvent ? ['WorkOSEvent'] : []),
        ...sealedSupertypes.map((base) => className(base.model.name)),
      ],
      overrideFields,
      plainTypeInfo: isVariant,
    }),
  );
  lines.push('');

  return {
    path: `${KOTLIN_SRC_PREFIX}${MODELS_DIR}/${typeName}.kt`,
    content: lines.join('\n'),
    overwriteExisting: true,
  };
}

/**
 * The lines of the declaration of a class, from its annotations to the end of
 * its constructor. `fields` is in constructor order. `indent` comes before
 * each line: it is the indent of a nested class.
 *
 * A class with no field is a plain `class`: a Kotlin data class needs one
 * primary constructor parameter or more.
 *
 * `plainTypeInfo` is for a class that implements a sealed interface. The
 * interface has a `@JsonTypeInfo` annotation, and a class gets the annotations
 * of its supertypes. `@JsonTypeInfo(use = NONE)` on the class stops that:
 * Jackson then reads and writes the class by itself as it does each data
 * class, with or without the discriminator in the payload. Jackson reads the
 * annotation of the interface when the type of a value is the interface.
 */
function classDeclaration(
  typeName: string,
  fields: Field[],
  catchAll: Field | undefined,
  options: { supertypes?: string[]; overrideFields?: Set<string>; plainTypeInfo?: boolean; indent?: string } = {},
): string[] {
  const lines: string[] = [];
  const indent = options.indent ?? '';
  const supertypes = options.supertypes ?? [];
  const implClause = supertypes.length > 0 ? ` : ${supertypes.join(', ')}` : '';
  if (options.plainTypeInfo) lines.push('@JsonTypeInfo(use = JsonTypeInfo.Id.NONE)');

  if (fields.length === 0) {
    // Kotlin data classes require at least one primary constructor param.
    // Use a regular empty class instead.
    lines.push(`class ${typeName}${implClause}`);
  } else {
    if (catchAll) lines.push(`@JsonIgnoreProperties(${ktStringLiteral(catchAllIgnoredKey(catchAll))})`);
    lines.push(`data class ${typeName}(`);

    const rendered = renderFields(fields, options.overrideFields, catchAll, indent.length);
    for (let i = 0; i < rendered.length; i++) {
      const suffix = i === rendered.length - 1 ? '' : ',';
      lines.push(`${rendered[i]}${suffix}`);
      // Visually separate properties: KDoc + annotations for the next field
      // get their own paragraph. Kotlin requires the comma to come *before*
      // the blank line; we already appended it above.
      if (i < rendered.length - 1) {
        lines.push('');
      }
    }

    lines.push(`)${implClause}`);
  }

  if (indent === '') return lines;
  // An entry of `renderFields` holds more than one line.
  return lines
    .join('\n')
    .split('\n')
    .map((line) => (line === '' ? '' : `${indent}${line}`));
}

// --- Sealed bases ---

/**
 * A lossy discriminated base that the SDK has as a sealed interface.
 *
 * The IR model of such a base has the fields of the base object only, and
 * each variant is a full model (see `findLossyDiscriminatedBases`). A data
 * class of the base fields drops each field that only a variant has. Thus
 * the SDK writes the base as a sealed interface, and the data class of each
 * variant implements it. The interface keeps the name of the base, so each
 * field, list, map and response that has the type of the base reads the
 * correct variant, and the type of no property changes.
 */
export interface SealedBase {
  /** The model of the base. */
  model: Model;
  /** The wire name of the property that selects the variant. */
  property: string;
  /** Each value of the discriminator and the model that it selects, in the sequence of the mapping. */
  mapping: Array<{ wireValue: string; variant: Model }>;
  /** The models of the variants, each one time, in the sequence of the mapping. */
  variants: Model[];
  /**
   * The fields of the base that the interface declares as properties. Each
   * variant has the field with the same property name and the same Kotlin
   * type, so the property of its data class can override the declaration.
   */
  members: Field[];
}

/** The result of `sealedBases` for a list of models, with the models of the spec that it read. */
const sealedBasesByModels = new WeakMap<Model[], { specModels: Model[]; bases: Map<string, SealedBase> }>();

/** The lossy bases that have the warning of `sealedBases`. */
const warnedDataClassBases = new Set<string>();

/**
 * The sealed bases of `models`, by the name of the base. `models` is the
 * list that the caller writes or reads: the models after the preparation of
 * the emitter.
 *
 * A lossy base (`findLossyDiscriminatedBases`) stays a data class when Jackson
 * cannot read its variants from the annotations of one interface:
 *
 * - A variant is not in `models`, or it is a list wrapper or a list metadata
 *   model, which the SDK does not write.
 * - A variant has a discriminator of its own. Jackson reads one discriminator
 *   for each value.
 * - A variant has the class name of the base.
 *
 * The function writes one warning for each such base.
 */
export function sealedBases(models: Model[], ctx: EmitterContext): Map<string, SealedBase> {
  const cached = sealedBasesByModels.get(models);
  if (cached?.specModels === ctx.spec.models) return cached.bases;

  const byName = new Map(models.map((m) => [m.name, m]));
  const result = new Map<string, SealedBase>();
  for (const [baseName, union] of findLossyDiscriminatedBases(ctx.spec.models)) {
    const model = byName.get(baseName);
    if (!model) continue;
    const entries = Object.entries(union.discriminator.mapping).map(([wireValue, name]) => ({
      wireValue,
      variant: byName.get(name),
    }));
    const isVariantClass = (variant: Model | undefined): variant is Model =>
      !!variant &&
      !variant.discriminator &&
      !isListWrapperModel(variant) &&
      !isListMetadataModel(variant) &&
      className(variant.name) !== className(baseName);
    if (!entries.every((entry) => isVariantClass(entry.variant))) {
      // The data loss must not be silent. One line for each base is sufficient.
      if (!warnedDataClassBases.has(baseName)) {
        warnedDataClassBases.add(baseName);
        console.warn(
          `[oagen] kotlin: ${className(baseName)} stays a data class and drops the fields of its variants: ` +
            'the emitter cannot write one of its variants as a class of a sealed interface',
        );
      }
      continue;
    }

    const mapping = entries as SealedBase['mapping'];
    const variants = [...new Set(mapping.map((entry) => entry.variant))];
    result.set(baseName, {
      model,
      property: union.discriminator.property,
      mapping,
      variants,
      members: sealedBaseMembers(model, variants),
    });
  }
  sealedBasesByModels.set(models, { specModels: ctx.spec.models, bases: result });
  return result;
}

/** The names of the sealed bases and of their variants. */
function sealedFamilyNames(sealed: Map<string, SealedBase>): Set<string> {
  const names = new Set<string>();
  for (const base of sealed.values()) {
    names.add(base.model.name);
    for (const variant of base.variants) names.add(variant.name);
  }
  return names;
}

/**
 * The fields of `base` that each variant has with the same property name,
 * the same wire name and the same Kotlin type (see `SealedBase.members`).
 * The catch-all map of the base is not one of them: each class holds its own
 * map.
 */
function sealedBaseMembers(base: Model, variants: Model[]): Field[] {
  const baseCatchAll = dataClassCatchAll(base);
  const seen = new Set<string>();
  const members: Field[] = [];
  for (const field of base.fields) {
    const kotlinName = domainPropertyName(field);
    if (seen.has(kotlinName)) continue;
    seen.add(kotlinName);
    if (field === baseCatchAll) continue;
    const { kotlinType } = propertyType(field);
    const inEachVariant = variants.every((variant) => {
      // The data class keeps the first field of each property name (`renderFields`).
      const own = variant.fields.find((f) => domainPropertyName(f) === kotlinName);
      return (
        !!own &&
        own !== dataClassCatchAll(variant) &&
        own.name === field.name &&
        propertyType(own).kotlinType === kotlinType
      );
    });
    if (inEachVariant) members.push(field);
  }
  return members;
}

/**
 * Tells if the file of `base` holds the sealed interface after the run. The
 * data class of a variant names the interface as its supertype only then.
 *
 * A run that writes the base writes the interface. A scoped run can write a
 * variant and not the base. The file of the base on the disk is then the
 * interface, or it is the data class that an earlier version of the emitter
 * wrote, or it does not exist. A data class cannot be a supertype, so the
 * function reads the file.
 */
function isSealedAfterRun(base: SealedBase, isWritten: boolean, ctx: EmitterContext): boolean {
  if (isWritten) return true;
  if (!isScopedRun(ctx)) return false;
  const typeName = className(base.model.name);
  const prior = readPriorFile(modelFilePath(base.model.name), ctx);
  return !!prior && new RegExp(`^sealed interface ${typeName}\\b`, 'm').test(prior);
}

/**
 * The model of the `Unknown` class of a sealed base: the properties that the
 * interface declares, and one catch-all map. Jackson reads a payload into
 * this class when its discriminator is not a value of the mapping. The map
 * holds the discriminator and each other key that is not a property, and
 * Jackson writes them back. Thus a new variant of the API does not make a
 * read fail, and a round trip keeps its data.
 *
 * The required properties come first and the map is last. The class has no
 * entry in the api-surface baseline, so it does not use `constructorFieldOrder`.
 */
function unknownVariantModel(base: SealedBase): Model {
  const catchAll: Field = {
    name: 'additionalProperties',
    type: { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } },
    required: true,
    description: CATCH_ALL_FIELD_DESCRIPTION,
  };
  const hasDefault = (f: Field): boolean => !f.required || f.type.kind === 'literal';
  return {
    name: SEALED_UNKNOWN_CLASS,
    fields: [...base.members.filter((f) => !hasDefault(f)), ...base.members.filter(hasDefault), catchAll],
  };
}

/** The class name of the fallback variant, inside the sealed interface. */
export const SEALED_UNKNOWN_CLASS = 'Unknown';

/**
 * Tells if the `Unknown` class of a sealed base has its catch-all map. It has
 * no map when a property of the interface has the name of the map
 * (`dataClassCatchAll`). The class then keeps the declared properties only.
 */
export function sealedUnknownKeepsPayload(base: SealedBase): boolean {
  return dataClassCatchAll(unknownVariantModel(base)) !== undefined;
}

/**
 * Emit the sealed interface of a lossy discriminated base.
 *
 * `@JsonTypeInfo` tells Jackson to read the discriminator property, which
 * stays in the payload (`EXISTING_PROPERTY`), and to give it to the variant
 * too (`visible`). `@JsonSubTypes` maps each value to the data class of its
 * variant. `defaultImpl` is the nested `Unknown` class: it gets each payload
 * that has no discriminator or a value that the mapping does not have (see
 * `unknownVariantModel`).
 *
 * `isWritten` tells if the run writes the file of a model.
 */
function emitSealedBase(base: SealedBase, isWritten: (name: string) => boolean, ctx: EmitterContext): GeneratedFile {
  const typeName = className(base.model.name);
  const unknown = unknownVariantModel(base);
  // The field object of `unknown` itself: `renderFields` compares the objects.
  const unknownCatchAll = dataClassCatchAll(unknown);

  const imports = collectImports(unknown.fields, unknownCatchAll);
  imports.add('com.fasterxml.jackson.annotation.JsonTypeInfo');

  // AGGREGATE gate: `@JsonSubTypes` names the class of each variant. A scoped
  // run can leave out the file of a new variant that is not in scope, so the
  // list holds only the variants whose file exists after the run. A full run
  // keeps each variant.
  const entries = base.mapping.filter(({ variant }) =>
    fileExistsAfterRun(modelFilePath(variant.name), isWritten(variant.name), ctx),
  );
  if (entries.length > 0) imports.add('com.fasterxml.jackson.annotation.JsonSubTypes');
  const exampleVariantType = entries.length > 0 ? className(entries[0].variant.name) : null;
  const property = ktStringLiteral(base.property);

  const lines: string[] = [];
  lines.push(`package ${MODELS_PACKAGE}`);
  lines.push('');
  for (const imp of [...imports].sort()) lines.push(`import ${imp}`);
  lines.push('');

  const summary = (base.model.description ?? `${typeName} model.`).split('\n').find((l) => l.trim()) ?? '';
  lines.push('/**');
  lines.push(` * ${escapeKdoc(summary.trim())}`);
  lines.push(' *');
  lines.push(` * The \`${escapeKdoc(base.property)}\` field of the payload selects the variant. A value that this`);
  lines.push(` * version of the SDK does not know gives [${SEALED_UNKNOWN_CLASS}].`);
  if (exampleVariantType) {
    lines.push(' *');
    lines.push(' * Usage from Kotlin:');
    lines.push(' * ```kotlin');
    lines.push(` * when (val v: ${typeName} = receivedFromApi()) {`);
    lines.push(` *   is ${exampleVariantType} -> handle(v)`);
    lines.push(' *   else -> handleOther(v)');
    lines.push(' * }');
    lines.push(' * ```');
    lines.push(' *');
    lines.push(' * Usage from Java:');
    lines.push(' * ```java');
    lines.push(` * ${typeName} v = receivedFromApi();`);
    lines.push(` * if (v instanceof ${exampleVariantType}) {`);
    lines.push(` *     handle((${exampleVariantType}) v);`);
    lines.push(' * }');
    lines.push(' * ```');
  }
  lines.push(' */');
  lines.push('@JsonTypeInfo(');
  lines.push('  use = JsonTypeInfo.Id.NAME,');
  lines.push('  include = JsonTypeInfo.As.EXISTING_PROPERTY,');
  lines.push(`  property = ${property},`);
  lines.push('  visible = true,');
  lines.push(`  defaultImpl = ${typeName}.${SEALED_UNKNOWN_CLASS}::class`);
  lines.push(')');
  if (entries.length > 0) {
    lines.push('@JsonSubTypes(');
    entries.forEach(({ wireValue, variant }, i) => {
      const suffix = i === entries.length - 1 ? '' : ',';
      lines.push(
        `  JsonSubTypes.Type(value = ${className(variant.name)}::class, name = ${ktStringLiteral(wireValue)})${suffix}`,
      );
    });
    lines.push(')');
  }
  lines.push(`sealed interface ${typeName} {`);

  for (const member of base.members) {
    lines.push(`  ${propertyKdoc(member)}`);
    if (member.deprecated) lines.push(`  ${deprecatedAnnotation(member.description, 'field')}`);
    lines.push(`  val ${domainPropertyName(member)}: ${propertyType(member).kotlinType}`);
    lines.push('');
  }

  lines.push('  /**');
  lines.push('   * A variant that this version of the SDK does not know.');
  if (unknownCatchAll) {
    const mapName = domainPropertyName(unknownCatchAll).replace(/`/g, '');
    lines.push('   *');
    lines.push(`   * [${mapName}] holds the \`${escapeKdoc(base.property)}\` value and each other field`);
    lines.push('   * of the payload that is not a property of this class.');
  }
  lines.push('   */');
  lines.push(
    ...classDeclaration(SEALED_UNKNOWN_CLASS, unknown.fields, unknownCatchAll, {
      supertypes: [typeName],
      overrideFields: new Set(base.members.map((member) => domainPropertyName(member))),
      plainTypeInfo: true,
      indent: '  ',
    }),
  );
  lines.push('}');
  lines.push('');

  return {
    path: `${KOTLIN_SRC_PREFIX}${MODELS_DIR}/${typeName}.kt`,
    content: lines.join('\n'),
    overwriteExisting: true,
  };
}

function emitSealedUnion(
  typeName: string,
  disc: { property: string; mapping: Record<string, string>; variantTypes: string[] },
  ctx: EmitterContext,
): GeneratedFile {
  const lines: string[] = [];
  lines.push(`package ${MODELS_PACKAGE}`);
  lines.push('');
  lines.push('import com.fasterxml.jackson.annotation.JsonSubTypes');
  lines.push('import com.fasterxml.jackson.annotation.JsonTypeInfo');
  lines.push('');
  // AGGREGATE gate: @JsonSubTypes enumerates each variant model by name
  // (`VariantClass::class`). The sealed parent itself is in scope here, but a
  // scoped run may not emit a brand-new OUT-OF-SCOPE variant's `.kt` file — so
  // only list variants whose model file will exist on disk after the run
  // (in-scope ∪ prior manifest). A full run keeps every variant (gate is inert).
  const entries = Object.entries(disc.mapping).filter(([, modelName]) =>
    fileExistsAfterRun(modelFilePath(modelName), isModelInScope(modelName, ctx), ctx),
  );
  // KDoc with worked Kotlin + Java consumption examples. These unions are
  // returned by Jackson; callers branch on the concrete subtype to access
  // variant-specific data. Use a surviving variant so the example never names a
  // class whose file the scoped run skipped.
  const exampleVariantType = entries.length > 0 ? className(entries[0][1]) : null;
  lines.push('/**');
  lines.push(` * Discriminated union over ${typeName} variants. Selected by \`${disc.property}\`.`);
  if (exampleVariantType) {
    lines.push(' *');
    lines.push(' * Usage from Kotlin:');
    lines.push(' * ```kotlin');
    lines.push(` * when (val v: ${typeName} = receivedFromApi()) {`);
    lines.push(` *   is ${exampleVariantType} -> handle(v)`);
    lines.push(' *   else -> handleOther(v)');
    lines.push(' * }');
    lines.push(' * ```');
    lines.push(' *');
    lines.push(' * Usage from Java:');
    lines.push(' * ```java');
    lines.push(` * ${typeName} v = receivedFromApi();`);
    lines.push(` * if (v instanceof ${exampleVariantType}) {`);
    lines.push(` *     handle((${exampleVariantType}) v);`);
    lines.push(' * }');
    lines.push(' * ```');
  }
  lines.push(' */');
  lines.push('@JsonTypeInfo(');
  lines.push('  use = JsonTypeInfo.Id.NAME,');
  lines.push('  include = JsonTypeInfo.As.EXISTING_PROPERTY,');
  lines.push(`  property = ${ktStringLiteral(disc.property)},`);
  lines.push('  visible = true');
  lines.push(')');
  lines.push('@JsonSubTypes(');
  for (let i = 0; i < entries.length; i++) {
    const [wireValue, modelName] = entries[i];
    const variantType = className(modelName);
    const suffix = i === entries.length - 1 ? '' : ',';
    lines.push(`  JsonSubTypes.Type(value = ${variantType}::class, name = ${ktStringLiteral(wireValue)})${suffix}`);
  }
  lines.push(')');
  lines.push(`sealed class ${typeName}`);
  lines.push('');

  return {
    path: `${KOTLIN_SRC_PREFIX}${MODELS_DIR}/${typeName}.kt`,
    content: lines.join('\n'),
    overwriteExisting: true,
  };
}

/**
 * Emit the sealed `WorkOSEvent` interface with Jackson discriminated
 * deserialization. Each concrete event model (UserCreated, DsyncUserUpdated,
 * etc.) already extends this interface. The `@JsonSubTypes` annotation lets
 * Jackson pick the right subclass when deserializing JSON with an `event`
 * discriminator field. `EventSchema` is the fallback for unknown event types.
 */
function emitWorkOSEvent(eventMapping: Array<{ wireValue: string; modelName: string }>): GeneratedFile {
  const lines: string[] = [];
  lines.push(`package ${MODELS_PACKAGE}`);
  lines.push('');
  lines.push('import com.fasterxml.jackson.annotation.JsonSubTypes');
  lines.push('import com.fasterxml.jackson.annotation.JsonTypeInfo');
  lines.push('import java.time.OffsetDateTime');
  lines.push('');

  lines.push('/**');
  lines.push(' * Sealed interface for all webhook/event envelope models.');
  lines.push(' *');
  lines.push(' * Jackson deserializes incoming event JSON to the correct concrete type');
  lines.push(' * based on the `event` discriminator field. Unknown event types fall back');
  lines.push(' * to [EventSchema] with untyped `data: Map<String, Any>`.');
  lines.push(' *');
  lines.push(' * ```kotlin');
  lines.push(' * val event: WorkOSEvent = objectMapper.readValue(json, WorkOSEvent::class.java)');
  lines.push(' * when (event) {');
  lines.push(' *   is UserCreated -> println("User created: ${event.data.id}")');
  lines.push(' *   is EventSchema -> println("Unknown event: ${event.event}")');
  lines.push(' * }');
  lines.push(' * ```');
  lines.push(' */');

  lines.push('@JsonTypeInfo(');
  lines.push('  use = JsonTypeInfo.Id.NAME,');
  lines.push('  include = JsonTypeInfo.As.EXISTING_PROPERTY,');
  lines.push('  property = "event",');
  lines.push('  visible = true,');
  lines.push('  defaultImpl = EventSchema::class');
  lines.push(')');
  lines.push('@JsonSubTypes(');
  // Sort entries for stable output
  const sorted = [...eventMapping].sort((a, b) => a.wireValue.localeCompare(b.wireValue));
  for (let i = 0; i < sorted.length; i++) {
    const { wireValue, modelName } = sorted[i];
    const typeName = className(modelName);
    const suffix = i === sorted.length - 1 ? '' : ',';
    lines.push(`  JsonSubTypes.Type(value = ${typeName}::class, name = ${ktStringLiteral(wireValue)})${suffix}`);
  }
  lines.push(')');
  lines.push('sealed interface WorkOSEvent {');
  lines.push('  /** Unique identifier for this event. */');
  lines.push('  val id: String');
  lines.push('');
  lines.push('  /** The event type identifier. */');
  lines.push('  val event: String');
  lines.push('');
  lines.push('  /** Timestamp when the event was created. */');
  lines.push('  val createdAt: OffsetDateTime');
  lines.push('}');
  lines.push('');

  return {
    path: `${KOTLIN_SRC_PREFIX}${MODELS_DIR}/WorkOSEvent.kt`,
    content: lines.join('\n'),
    overwriteExisting: true,
  };
}

/**
 * A model's fields in data-class constructor order. The Java snippet emitter
 * passes constructor arguments in this order.
 *
 * Without a baseline, parameters without a default come first, then the
 * parameters with a default, each group in schema order. A caller can then
 * omit each trailing parameter. Literal-typed fields always receive a
 * default, so they sort after plain required fields. Duplicate property names
 * keep the first field (see [renderFields]).
 *
 * When the api-surface baseline states the constructor of the class
 * (`baselineConstructorParams`), the fields that it has keep their order, and
 * each newer field comes after them (`preserveConstructorOrder`). A
 * positional call that compiles against the shipped class then keeps its
 * meaning. Kotlin accepts a parameter without a default after a parameter
 * with one, so a new required field is the last group: an old positional call
 * does not compile, and it cannot bind an old argument to the new parameter.
 */
export function constructorFieldOrder(model: Model, ctx: EmitterContext): Field[] {
  const hasDefault = (f: Field): boolean => !f.required || f.type.kind === 'literal';
  const schemaOrder = [...model.fields].sort((a, b) => {
    const aDef = hasDefault(a);
    const bDef = hasDefault(b);
    if (aDef === bDef) return 0;
    return aDef ? 1 : -1;
  });
  return preserveConstructorOrder(schemaOrder, baselineConstructorParams(ctx, className(model.name)), {
    name: constructorParamName,
    hasDefault,
    defaultsLast: false,
  }).fields;
}

/** The name of a constructor parameter as the baseline spells it: the property name without backticks. */
function constructorParamName(field: Field): string {
  return domainPropertyName(field).replace(/`/g, '');
}

/**
 * The wire keys of the named properties that the data class of `model` has
 * beside its catch-all map. The result is empty when the class has no
 * catch-all map, or is only the map. The test emitter uses it.
 */
export function dataClassNamedWireKeys(model: Model, ctx: EmitterContext): string[] {
  const catchAll = dataClassCatchAll(model);
  return catchAll ? namedWireKeys(constructorFieldOrder(model, ctx), catchAll) : [];
}

/**
 * The wire keys of the named properties of a data class that has the
 * catch-all map `catchAll`: the `@JsonProperty` name of each field that
 * `renderFields` keeps. `fields` is in constructor order, as `renderFields`
 * gets it, so the two keep the same field of each property name.
 */
function namedWireKeys(fields: Field[], catchAll: Field): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const field of fields) {
    const kotlinName = domainPropertyName(field);
    if (seen.has(kotlinName)) continue;
    seen.add(kotlinName);
    if (field !== catchAll) keys.push(field.name);
  }
  return keys;
}

/**
 * The annotation that keeps an entry of the catch-all map out of the key of a
 * named property on write. `@JsonAnyGetter` gives Jackson the full map.
 * Without this annotation, an entry that has the JSON name of a named
 * property gives that key two times, also when the property is null: the
 * mapper of the SDK writes null properties. A read of that JSON moves the
 * entry into the named property, or fails.
 *
 * `@JsonIgnoreProperties` on a map property makes Jackson ignore the entries
 * with those keys. It has this effect on the map of an any-getter too. The
 * result is one line, or one key on each line when one line is too long.
 */
function ignoredEntryKeysAnnotation(keys: string[], classIndent = 0): string[] {
  const literals = keys.map((key) => ktStringLiteral(key));
  const oneLine = `@get:JsonIgnoreProperties(${literals.join(', ')})`;
  // Two spaces of indent come before the annotation in the class body, after
  // the indent of the class itself.
  if (oneLine.length + 2 + classIndent <= KTLINT_MAX_LINE_LENGTH) return [oneLine];
  return [
    '@get:JsonIgnoreProperties(',
    ...literals.map((literal, i) => `  ${literal}${i === literals.length - 1 ? '' : ','}`),
    ')',
  ];
}

/**
 * The Kotlin type of the property of a field, and the default value of its
 * constructor parameter (null for a parameter with no default).
 */
function propertyType(rawField: Field): { kotlinType: string; defaultExpr: string | null } {
  const field = promoteFieldType(rawField);
  const baseType = mapTypeRef(field.type);
  // Const literal fields: emit a hardcoded default matching the literal
  // value so callers don't have to pass it — but only when the field is
  // required. Optional literal fields must default to null so that absent
  // keys round-trip correctly.
  const literalDefault = literalDefaultExpr(field.type);
  if (literalDefault !== null && field.required) return { kotlinType: baseType, defaultExpr: literalDefault };
  if (!field.required) {
    const kotlinType = baseType.endsWith('?') ? baseType : `${baseType}?`;
    return { kotlinType, defaultExpr: 'null' };
  }
  // A required field. Its type can be nullable already.
  return { kotlinType: baseType, defaultExpr: null };
}

/** The one-line KDoc of the property of a field. */
function propertyKdoc(field: Field): string {
  if (field.description?.trim()) {
    const line = field.description.split('\n').find((l) => l.trim()) ?? '';
    return `/** ${escapeKdoc(line.trim())} */`;
  }
  const literalDefault = literalDefaultExpr(promoteFieldType(field).type);
  if (literalDefault !== null) return `/** Always \`${literalDefault}\`. */`;
  return `/** The ${humanize(field.name)}. */`;
}

/**
 * The constructor parameters of a class, one entry for each property.
 * `classIndent` is the count of spaces before the class, for the line length
 * of an annotation.
 */
function renderFields(
  fields: Field[],
  overrideFields: Set<string> = new Set(),
  catchAll?: Field,
  classIndent = 0,
): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  const namedKeys = catchAll ? namedWireKeys(fields, catchAll) : [];

  for (const rawField of fields) {
    const field = promoteFieldType(rawField);
    // DOMAIN identifier: the data class property name. Honors a `domainName`
    // override (e.g. connection_type -> type); the `@JsonProperty(...)` wire
    // key below still derives from `field.name`.
    const kotlinName = domainPropertyName(field);
    if (seen.has(kotlinName)) continue;
    seen.add(kotlinName);

    const { kotlinType, defaultExpr } = propertyType(field);

    const isOverride = overrideFields.has(kotlinName);
    const annotations: string[] = [];
    // Omit @JvmField so Kotlin generates proper getter methods (getId(),
    // isEmailVerified(), etc.) for Java callers — matching the accessor
    // convention used by Stripe, AWS SDK v2, and Twilio.
    if (rawField === catchAll) {
      // No `@JsonProperty`: the map is not a wire key. The use-site targets
      // are necessary. Without them, Kotlin selects the targets, and Jackson
      // then fails on some payloads.
      annotations.push('@param:JsonAnySetter');
      annotations.push('@get:JsonAnyGetter');
      // A model that is only the map has no named key, and needs no filter.
      if (namedKeys.length > 0) annotations.push(...ignoredEntryKeysAnnotation(namedKeys, classIndent));
    } else {
      annotations.push(`@JsonProperty(${ktStringLiteral(field.name)})`);
    }
    if (field.deprecated) annotations.push(deprecatedAnnotation(field.description, 'field'));

    const paramParts: string[] = [];
    lines.push(`  ${propertyKdoc(field)}`);
    for (const anno of annotations) lines.push(`  ${anno}`);

    const overridePrefix = isOverride ? 'override ' : '';
    const rendered = `  ${overridePrefix}val ${kotlinName}: ${kotlinType}`;
    paramParts.push(rendered);
    if (defaultExpr !== null) paramParts[0] = `${paramParts[0]} = ${defaultExpr}`;
    lines.push(paramParts[0]);
  }
  // Collapse annotation + val pairs into a list where each contiguous block
  // becomes one field entry, preserving order.
  return collapseFieldEntries(lines);
}

function collapseFieldEntries(rawLines: string[]): string[] {
  // `rawLines` intermixes kdoc comments, annotations, and `val` declarations.
  // Group them so each field is a single multi-line entry, so the caller can
  // append a trailing comma at the right spot.
  const entries: string[] = [];
  let current: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trimStart();
    const isDeclaration = trimmed.startsWith('val ') || trimmed.startsWith('override val ');
    current.push(line);
    if (isDeclaration) {
      entries.push(current.join('\n'));
      current = [];
    }
  }
  if (current.length > 0) entries.push(current.join('\n'));
  return entries;
}

/**
 * If the TypeRef is a literal (const) with a string, number, or boolean value,
 * return the Kotlin expression for that default. Otherwise return null.
 */
function literalDefaultExpr(ref: TypeRef): string | null {
  if (ref.kind !== 'literal' || ref.value === null) return null;
  if (typeof ref.value === 'string') return ktStringLiteral(ref.value);
  if (typeof ref.value === 'number') return Number.isInteger(ref.value) ? `${ref.value}L` : String(ref.value);
  if (typeof ref.value === 'boolean') return ref.value ? 'true' : 'false';
  return null;
}

function collectImports(fields: Field[], catchAll?: Field): Set<string> {
  const imports = new Set<string>();
  if (fields.length === 0) return imports;
  // A model that is only a catch-all map has no `@JsonProperty` to import.
  if (fields.some((f) => f !== catchAll)) imports.add('com.fasterxml.jackson.annotation.JsonProperty');
  if (catchAll) {
    imports.add('com.fasterxml.jackson.annotation.JsonAnyGetter');
    imports.add('com.fasterxml.jackson.annotation.JsonAnySetter');
    imports.add('com.fasterxml.jackson.annotation.JsonIgnoreProperties');
  }
  for (const rawField of fields) {
    const field = promoteFieldType(rawField);
    const mapped = mapTypeRef(field.type);
    if (/\bOffsetDateTime\b/.test(mapped)) imports.add('java.time.OffsetDateTime');
    for (const enumName of collectEnumNames(field.type)) {
      // Resolve through the canonical map so imports point at the actual
      // enum class, not an alias that may not have its own file.
      const canonical = enumCanonicalMap.get(enumName) ?? enumName;
      imports.add(`com.workos.types.${className(canonical)}`);
    }
  }
  return imports;
}

function collectEnumNames(ref: TypeRef, acc: Set<string> = new Set()): Set<string> {
  if (ref.kind === 'enum') acc.add(ref.name);
  else if (ref.kind === 'array') collectEnumNames(ref.items, acc);
  else if (ref.kind === 'map') collectEnumNames(ref.valueType, acc);
  else if (ref.kind === 'nullable') collectEnumNames(ref.inner, acc);
  else if (ref.kind === 'union') for (const v of ref.variants) collectEnumNames(v, acc);
  return acc;
}

function appendKdoc(lines: string[], text: string, indent: number): void {
  const pad = ' '.repeat(indent);
  const firstLine = text.split('\n').find((l) => l.trim()) ?? '';
  lines.push(`${pad}/** ${escapeKdoc(firstLine.trim())} */`);
}

function escapeKdoc(s: string): string {
  return s.replace(/\*\//g, '*\u200b/');
}

// Re-exported so downstream emitters (resources, tests) can filter wrapper models.
export { isListWrapperModel, isListMetadataModel };

// --- Canonical name selection ---

/**
 * When picking which model name should be the concrete class (canonical) vs.
 * a typealias, prefer shorter names first (they tend to be the public-facing
 * names like `User`, `Role`), then fall back to alphabetical order for
 * stability. This avoids situations where `User = EmailChangeConfirmationUser`
 * or `SlimRole = AddRolePermission`.
 */
function preferShorterCanonical(a: string, b: string): number {
  const aName = className(a);
  const bName = className(b);
  if (aName.length !== bName.length) return aName.length - bName.length;
  return aName.localeCompare(bName);
}

// --- Unsafe typealias guard ---

/** Suffixes that indicate a request / mutation DTO. */
const REQUEST_SUFFIXES = /(?:Dto|Request|Create|Update|Add|Remove|Set)$/i;

/**
 * Returns true when [name] looks like a request DTO based on its suffix.
 * Used to prevent aliasing request DTOs to response models that happen to
 * share the same field shapes today.
 */
function hasRequestSuffix(name: string): boolean {
  return REQUEST_SUFFIXES.test(className(name));
}

// --- Structural dedup ---

/**
 * Resolve a model name through the alias map so that two models referencing
 * aliased nested types produce the same structural hash. Called after the
 * first alias pass to catch transitive matches.
 */
let modelAliasMap: Map<string, string> | null = null;

function normalizeTypeForHash(ref: TypeRef): unknown {
  if (ref.kind === 'enum') {
    const vals = ref.values ? [...ref.values].sort() : [];
    return { kind: 'enum', values: vals };
  }
  if (ref.kind === 'model') {
    // Resolve through the alias map so `FooData` and `BarData` (aliased to
    // FooData) produce the same hash when referenced as nested types.
    const resolved = modelAliasMap?.get(ref.name) ?? ref.name;
    return { kind: 'model', name: resolved };
  }
  if (ref.kind === 'nullable') return { kind: 'nullable', inner: normalizeTypeForHash(ref.inner) };
  if (ref.kind === 'array') return { kind: 'array', items: normalizeTypeForHash(ref.items) };
  if (ref.kind === 'union') return { kind: 'union', variants: ref.variants.map(normalizeTypeForHash) };
  if (ref.kind === 'map') return { kind: 'map', valueType: normalizeTypeForHash(ref.valueType) };
  return ref;
}

function structuralHash(model: Model): string {
  const catchAllMark = catchAllHashMark(model);
  return model.fields
    .map((f) => `${f.name}:${JSON.stringify(normalizeTypeForHash(f.type))}:${f.required}${catchAllMark(f)}`)
    .sort()
    .join('|');
}
