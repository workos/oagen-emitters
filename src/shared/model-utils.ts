import type { Model, Field, TypeRef, Enum, Operation, Service } from '@workos/oagen';
import { collectFieldDependencies, toSnakeCase, toUpperSnakeCase, walkTypeRef } from '@workos/oagen';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-ignore -- js-yaml has no type declarations in this project
import { load as yamlLoad } from 'js-yaml';

/**
 * Collect model names referenced as the return type of any non-paginated
 * operation. The list-wrapper skip rule below assumes a wrapper is always
 * replaced by the SDK's pagination machinery — but a few endpoints
 * (e.g. `GET /vault/v1/kv/{id}/versions`) have a list-envelope response
 * shape with no pagination params, so the parser leaves them as a plain
 * model reference. We must still emit those wrappers as regular models;
 * otherwise the generated resource code references an undefined name.
 */
export function collectNonPaginatedResponseModelNames(services: Service[]): Set<string> {
  const names = new Set<string>();
  for (const service of services) {
    for (const op of service.operations) {
      if (op.pagination) continue;
      walkTypeRef(op.response, { model: (r) => names.add(r.name) });
      for (const sr of op.successResponses ?? []) walkTypeRef(sr.type, { model: (r) => names.add(r.name) });
    }
  }
  return names;
}

/**
 * Detect whether a model is a list wrapper -- the standard paginated
 * list envelope with `data` (array), `list_metadata`, and optionally `object: 'list'`.
 *
 * These models are redundant because each language SDK already has its own
 * pagination wrapper, and the runtime handles deserialization.
 */
export function isListWrapperModel(model: Model): boolean {
  const fieldsByName = new Map(model.fields.map((f) => [f.name, f]));

  // Must have a `data` field that is an array type
  const dataField = fieldsByName.get('data');
  if (!dataField) return false;
  if (dataField.type.kind !== 'array') return false;

  // Must have a `list_metadata` field (IR may use snake_case or camelCase)
  const listMetadataField = fieldsByName.get('list_metadata') ?? fieldsByName.get('listMetadata');
  if (!listMetadataField) return false;

  // Optionally has an `object` field with literal value 'list'
  const objectField = fieldsByName.get('object');
  if (objectField) {
    if (objectField.type.kind !== 'literal' || objectField.type.value !== 'list') {
      return false;
    }
  }

  return true;
}

/**
 * Detect a paginated operation whose IR response is a bare array: the parser
 * dropped the `{ data, list_metadata }` envelope, but `op.pagination` says the
 * wire response still carries it. Every emitter path that chooses between
 * "list wrapper" and "plain array" handling (runtime body, return-type docs,
 * type signatures, generated tests) must agree on this, so keep the predicate
 * in one place.
 */
export function isPaginatedBareArray(
  op: Operation,
): op is Operation & { response: Extract<TypeRef, { kind: 'array' }> } {
  return op.response.kind === 'array' && !!op.pagination;
}

/**
 * Resolve the element type a paginated operation's `data` array actually holds.
 *
 * `op.pagination.itemType` is the operation's *response* type. When the spec
 * names a list envelope for that response (`data` + `list_metadata`), the
 * response type is the envelope, not the element — so emitters that
 * deserialize items one at a time must unwrap one level first. Endpoints whose
 * response has no named wrapper already carry the element type; those are
 * returned unchanged.
 *
 * Passing the envelope through to per-item deserialization is silently wrong:
 * every element parses as an empty envelope and its real fields are dropped.
 */
export function resolvePaginationItemType(itemType: TypeRef, modelMap: Map<string, Model>): TypeRef {
  if (itemType.kind === 'nullable') return resolvePaginationItemType(itemType.inner, modelMap);
  if (itemType.kind !== 'model') return itemType;

  const model = modelMap.get(itemType.name);
  if (!model || !isListWrapperModel(model)) return itemType;

  const dataField = model.fields.find((f) => f.name === 'data');
  // isListWrapperModel already guarantees `data` is an array; re-narrow for TS.
  if (dataField?.type.kind !== 'array') return itemType;
  return dataField.type.items;
}

/**
 * Resolve the inner item model of a list-wrapper envelope (`data` array +
 * `list_metadata`). Returns the item model when the wrapper convention
 * matches and the item is a named model present in `modelMap`, else null.
 *
 * Fixture/test emitters use this to generate the item fixture instead of the
 * envelope: the SDK's pagination machinery replaces the wrapper at runtime.
 */
export function unwrapListModel(model: Model, modelMap: Map<string, Model>): Model | null {
  const dataField = model.fields.find((f) => f.name === 'data');
  const hasListMetadata = model.fields.some((f) => f.name === 'list_metadata' || f.name === 'listMetadata');
  if (dataField && hasListMetadata && dataField.type.kind === 'array') {
    const itemType = dataField.type.items;
    if (itemType.kind === 'model') {
      return modelMap.get(itemType.name) ?? null;
    }
  }
  return null;
}

/**
 * The name of the item model a paginated response actually yields.
 *
 * A spec's pagination `itemType` frequently resolves to the list *wrapper*
 * (`OrganizationList { data: [Organization], list_metadata }`) rather than the
 * item, which would make a generated signature read `Page<OrganizationList>` and
 * fail to decode. Unwraps one level when the wrapper convention matches, and
 * returns `name` unchanged otherwise.
 */
export function resolvePaginatedItemModelName(name: string, models: readonly Model[]): string {
  const model = models.find((m) => m.name === name);
  if (!model) return name;
  const modelMap = new Map(models.map((m) => [m.name, m]));
  return unwrapListModel(model, modelMap)?.name ?? name;
}

/** Strip one `nullable` layer off a type reference. */
/**
 * The doc text that the parser of oagen gives the catch-all map field, and
 * no other field. It is `CATCH_ALL_FIELD_DESCRIPTION` in `@workos/oagen`
 * (`src/ir/body-field.ts`), which the package does not export yet.
 */
export const CATCH_ALL_FIELD_DESCRIPTION = 'Additional properties not captured by named fields';

/**
 * The catch-all map field a model carries its `additionalProperties` values
 * in. oagen's `extractModel` pushes it after the named properties, or alone
 * for a component that declares none (a map of keys by key ID, say). It names
 * no wire key: on the wire its entries are every key no named field claims.
 *
 * The field has the name `additionalProperties`, a map type, and the doc text
 * `CATCH_ALL_FIELD_DESCRIPTION`. A document can also declare a property with
 * that name and a map type. Such a property is a field as each other: its
 * wire key is `additionalProperties`. Only the doc text tells the two apart,
 * as in `isCatchAllField` of oagen, so a model can have the two: the
 * property, and after it the field of the keyword.
 */
export function catchAllField(model: Pick<Model, 'fields'>): Model['fields'][number] | undefined {
  for (let index = model.fields.length - 1; index >= 0; index--) {
    const field = model.fields[index]!;
    if (
      field.name === 'additionalProperties' &&
      field.type.kind === 'map' &&
      field.description === CATCH_ALL_FIELD_DESCRIPTION
    ) {
      return field;
    }
  }
  return undefined;
}

/**
 * Returns the mark that the hash of the shape of `model` takes for one of its
 * fields: `:catch-all` for the catch-all field (see `catchAllField`), and an
 * empty text for each other field.
 *
 * An emitter that gives one type to models of the same shape compares the
 * name, the type and the `required` value of each field. A property that a
 * document names `additionalProperties` and the catch-all field are equal in
 * these three. Their wire shapes are different: the property has the wire key
 * `additionalProperties`, and the entries of the catch-all are top-level
 * keys. With one type for the two models, one of them reads and writes the
 * wire shape of the other. Each such emitter adds this mark to the hash of
 * each field.
 */
export function catchAllHashMark(model: Pick<Model, 'fields'>): (field: Model['fields'][number]) => string {
  const catchAll = catchAllField(model);
  return (field) => (field === catchAll ? ':catch-all' : '');
}

/**
 * The catch-all field of `model` (see `catchAllField`), or undefined when an
 * earlier field takes the same member name. An emitter that keeps the first
 * field of each member name drops the catch-all then (a spec can declare a
 * real `additionalProperties` property beside the keyword), so the model has
 * no member to hold the entries. `memberName` is the name the emitter
 * deduplicates fields by.
 */
export function dedupedCatchAllField(
  model: Pick<Model, 'fields'>,
  memberName: (field: Model['fields'][number]) => string,
): Model['fields'][number] | undefined {
  const catchAll = catchAllField(model);
  if (!catchAll) return undefined;
  const name = memberName(catchAll);
  for (const field of model.fields) {
    if (field === catchAll) break;
    if (memberName(field) === name) return undefined;
  }
  return catchAll;
}

/** Whether `field` is the catch-all map field of `model` (see `catchAllField`). */
export function isCatchAllField(model: Pick<Model, 'fields'>, field: Model['fields'][number]): boolean {
  return catchAllField(model) === field;
}

/**
 * The key a fixture writes the sample entry of the catch-all map under: `key`,
 * or `extra_key`, `extra_key_2`, … when a named field already claims each
 * earlier one. Undefined for a model with no catch-all field.
 */
export function catchAllFixtureKey(model: Pick<Model, 'fields'>): string | undefined {
  const catchAll = catchAllField(model);
  if (!catchAll) return undefined;
  const named = new Set(model.fields.filter((f) => f !== catchAll).map((f) => f.name));
  if (!named.has('key')) return 'key';
  let key = 'extra_key';
  for (let n = 2; named.has(key); n++) key = `extra_key_${n}`;
  return key;
}

export function unwrapNullableRef(ref: TypeRef): TypeRef {
  return ref.kind === 'nullable' ? ref.inner : ref;
}

/** Whether a type reference is an enum, ignoring nullability. */
export function isEnumTypeRef(ref: TypeRef): boolean {
  return unwrapNullableRef(ref).kind === 'enum';
}

/**
 * Whether `type` names a model of `names`, at any depth of its own structure:
 * the items of an array, the values of a map, the variants of a union. It
 * does not look into the fields of a model. A fixture builder uses it to find
 * a value that leads back to a model in progress.
 */
export function typeRefersToModel(type: TypeRef, names: ReadonlySet<string>): boolean {
  switch (type.kind) {
    case 'model':
      return names.has(type.name);
    case 'array':
      return typeRefersToModel(type.items, names);
    case 'map':
      return typeRefersToModel(type.valueType, names);
    case 'nullable':
      return typeRefersToModel(type.inner, names);
    case 'union':
      return type.variants.some((variant) => typeRefersToModel(variant, names));
    default:
      return false;
  }
}

/**
 * Detect whether a model is a list metadata model (e.g., ListMetadata).
 * These models typically have exactly `before` and `after` nullable string fields.
 */
export function isListMetadataModel(model: Model): boolean {
  if (model.fields.length !== 2) return false;

  const fieldsByName = new Map(model.fields.map((f) => [f.name, f]));
  const before = fieldsByName.get('before');
  const after = fieldsByName.get('after');

  if (!before || !after) return false;

  return isNullableString(before) && isNullableString(after);
}

/**
 * Like {@link isListMetadataModel}, but also matches the degenerate one-cursor
 * shape some specs declare (e.g. `EventListListMetadata`, which has `after`
 * only). Such a model is the same redundant pagination scaffolding, so an
 * emitter that skips list metadata wants to skip these too — otherwise it emits
 * a model whose only referent was the envelope it just dropped.
 *
 * Opt-in rather than folded into `isListMetadataModel`: widening the shared
 * shape test would remove types from every SDK's public surface at once.
 */
export function isPartialListMetadataModel(model: Model): boolean {
  if (model.fields.length === 0 || model.fields.length > 2) return false;

  return model.fields.every((f) => (f.name === 'before' || f.name === 'after') && isNullableString(f));
}

/**
 * Compute the `ListMetadata`-shape model names that must still be emitted
 * because some surviving wrapper references them.
 *
 * Each language emitter blanket-skips `isListMetadataModel` models on the
 * assumption that the SDK's shared pagination wrapper subsumes them. That
 * is correct for paginated list envelopes (the iterator unwraps the
 * envelope and `list_metadata` is handled at runtime), but a *non-paginated*
 * wrapper like vault's `VersionListResponse` still has a
 * `list_metadata: ListMetadata` field — and skipping emission of
 * `ListMetadata` leaves the wrapper's interface importing from a file that
 * was never written.
 *
 * Pass the same `nonPaginatedRefs` set the emitter uses for its own
 * wrapper-survival decision so the two answers stay in sync.
 */
export function collectReferencedListMetadataModels(
  models: Model[],
  nonPaginatedRefs: Set<string>,
  isMetadata: (model: Model) => boolean = isListMetadataModel,
): Set<string> {
  const listMetadataNames = new Set<string>();
  for (const m of models) {
    if (isMetadata(m)) listMetadataNames.add(m.name);
  }
  if (listMetadataNames.size === 0) return new Set();

  const referenced = new Set<string>();
  for (const model of models) {
    if (isMetadata(model)) continue;
    if (isListWrapperModel(model) && !nonPaginatedRefs.has(model.name)) continue;
    const deps = collectFieldDependencies(model);
    for (const dep of deps.models) {
      if (listMetadataNames.has(dep)) referenced.add(dep);
    }
  }
  return referenced;
}

/**
 * Build the predicate for "this model is redundant list scaffolding": a list
 * wrapper (`data` + `list_metadata`) or its `ListMetadata` companion. Each SDK
 * has its own pagination type that replaces the envelope at runtime, so these
 * are not emitted as models.
 *
 * The exception both survival rules encode: a wrapper returned by a
 * *non-paginated* operation (e.g. vault's `VersionListResponse`) is still
 * referenced by name in the resource code, and must be emitted along with any
 * `ListMetadata` model its fields reach.
 *
 * Emitters that decide model emission in more than one place (models, tests,
 * fixtures) should share a single predicate so the answers cannot drift.
 */
export function buildListScaffoldingSkip(
  models: Model[],
  services: Service[],
  /**
   * Which models count as list metadata. Defaults to the strict two-cursor
   * shape; pass {@link isPartialListMetadataModel} to also sweep one-cursor
   * variants. Callers that omit it get byte-identical output to before.
   */
  isMetadata: (model: Model) => boolean = isListMetadataModel,
): (model: Model) => boolean {
  const nonPaginatedRefs = collectNonPaginatedResponseModelNames(services);
  const listMetadataNeeded = collectReferencedListMetadataModels(models, nonPaginatedRefs, isMetadata);

  return (model: Model): boolean =>
    (isListWrapperModel(model) && !nonPaginatedRefs.has(model.name)) ||
    (isMetadata(model) && !listMetadataNeeded.has(model.name));
}

/** Check if a field type is nullable string (nullable<string> or just string). */
function isNullableString(field: Field): boolean {
  if (field.type.kind === 'primitive' && field.type.type === 'string') return true;
  if (field.type.kind === 'nullable' && field.type.inner.kind === 'primitive' && field.type.inner.type === 'string')
    return true;
  return false;
}

// ---------------------------------------------------------------------------
// oneOf / allOf+oneOf flattening
// ---------------------------------------------------------------------------

/**
 * Discover the OpenAPI spec path from CLI args or environment.
 * Returns null if not found.
 */
function discoverSpecPath(): string | null {
  // Check --spec CLI arg
  const args = process.argv;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--spec' && args[i + 1]) return resolve(args[i + 1]);
    if (args[i]?.startsWith('--spec=')) return resolve(args[i].slice('--spec='.length));
  }
  // Check OPENAPI_SPEC_PATH env
  if (process.env.OPENAPI_SPEC_PATH) return resolve(process.env.OPENAPI_SPEC_PATH);
  return null;
}

/** Cached raw spec to avoid re-reading on multiple calls. */
let _rawSpecCache: Record<string, any> | null = null;
let _rawSpecLoaded = false;

export function loadRawSpec(): Record<string, any> | null {
  if (_rawSpecLoaded) return _rawSpecCache;
  _rawSpecLoaded = true;
  const specPath = discoverSpecPath();
  if (!specPath || !existsSync(specPath)) return null;
  try {
    const content = readFileSync(specPath, 'utf-8');
    _rawSpecCache = yamlLoad(content) as Record<string, any>;
    return _rawSpecCache;
  } catch {
    return null;
  }
}

/** Look up a schema by name in the raw spec's components/schemas. */
function lookupRawSchema(name: string): Record<string, any> | null {
  const spec = loadRawSpec();
  if (!spec) return null;
  return spec?.components?.schemas?.[name] ?? null;
}

// ---------------------------------------------------------------------------
// Synthetic model / enum collection
// ---------------------------------------------------------------------------

/**
 * Accumulator for synthetic models and enums generated from inline
 * definitions encountered during oneOf flattening.
 */
interface SyntheticCollector {
  models: Model[];
  enums: Array<{
    name: string;
    values: Array<{ value: string; description?: string }>;
  }>;
  /** Track names already used to avoid duplicates. */
  usedNames: Set<string>;
  /**
   * Synthetic name → the model whose inline schema minted it. A synthetic type
   * is never in the engine's IR-derived scope allow-lists, so scoped runs place
   * it wherever its parent lives (see `isModelInScope` / `isEnumInScope`).
   */
  parents: Map<string, string>;
}

function createCollector(): SyntheticCollector {
  return { models: [], enums: [], usedNames: new Set(), parents: new Map() };
}

/**
 * Singularize a snake_case name for use as an array-item model name.
 * `redirect_uris` -> `redirect_uri`, `scopes` -> `scope`.
 */
function singularizeSnake(name: string): string {
  if (name.endsWith('ies') && name.length > 3) {
    return `${name.slice(0, -3)}y`;
  }
  if (name.endsWith('s') && !name.endsWith('ss')) {
    return name.slice(0, -1);
  }
  return name;
}

// ---------------------------------------------------------------------------
// rawSchemaToTypeRef  -- with synthetic model/enum generation
// ---------------------------------------------------------------------------

/**
 * Convert a raw OpenAPI type+format to an IR TypeRef.
 *
 * When `parentModelName` and `fieldName` are provided, inline objects and
 * enums generate synthetic models/enums instead of degrading to `unknown`
 * or `string`.
 */
function rawSchemaToTypeRef(
  schema: Record<string, any>,
  parentModelName?: string,
  fName?: string,
  collector?: SyntheticCollector,
): TypeRef {
  if (schema.const !== undefined) {
    return { kind: 'literal', value: schema.const };
  }
  if (schema.enum && collector && parentModelName && fName) {
    // Generate a synthetic enum
    const syntheticName = `${parentModelName}_${fName}`;
    if (!collector.usedNames.has(syntheticName) && !collector.usedNames.has(toSnakeCase(syntheticName))) {
      collector.usedNames.add(syntheticName);
      collector.parents.set(syntheticName, parentModelName);
      collector.enums.push({
        name: syntheticName,
        values: (schema.enum as string[]).map((v: string) => ({
          value: v,
          description: undefined,
        })),
      });
    }
    return {
      kind: 'enum',
      name: syntheticName,
      values: schema.enum as string[],
    } as TypeRef;
  }
  if (schema.enum) {
    // Simple string enum -- represent as primitive string (no collector)
    return { kind: 'primitive', type: 'string' } as TypeRef;
  }
  if (schema.$ref) {
    const refName = schema.$ref.split('/').pop()!;
    return { kind: 'model', name: refName } as TypeRef;
  }

  // Handle nullable type arrays like [string, null]
  let baseType = schema.type;
  let isNullable = false;
  if (Array.isArray(baseType)) {
    const nonNull = baseType.filter((t: string) => t !== 'null');
    isNullable = baseType.includes('null');
    baseType = nonNull[0] ?? 'string';
  }

  let ref: TypeRef;
  if (baseType === 'object' && schema.properties && collector && parentModelName && fName) {
    // Inline object -- generate a synthetic model
    const syntheticName = `${parentModelName}_${fName}`;
    if (!collector.usedNames.has(syntheticName) && !collector.usedNames.has(toSnakeCase(syntheticName))) {
      collector.usedNames.add(syntheticName);
      collector.parents.set(syntheticName, parentModelName);
      const fields: Field[] = [];
      const requiredSet = new Set<string>(schema.required ?? []);
      for (const [propName, propSchema] of Object.entries(schema.properties) as [string, Record<string, any>][]) {
        fields.push({
          name: propName,
          type: rawSchemaToTypeRef(propSchema, syntheticName, propName, collector),
          required: requiredSet.has(propName),
          description: propSchema.description,
          deprecated: propSchema.deprecated,
        });
      }
      collector.models.push({
        name: syntheticName,
        fields,
        description: schema.description,
      } as Model);
    }
    ref = { kind: 'model', name: syntheticName } as TypeRef;
  } else if (baseType === 'object' && schema.properties) {
    // Inline object -- treat as unknown (no collector)
    ref = { kind: 'primitive', type: 'unknown' } as TypeRef;
  } else if (baseType === 'array' && schema.items) {
    // For array items that are inline objects, use the singular field name
    const itemFieldName = fName ? singularizeSnake(fName) : undefined;
    ref = {
      kind: 'array',
      items: rawSchemaToTypeRef(schema.items, parentModelName, itemFieldName, collector),
    } as TypeRef;
  } else if (baseType === 'boolean') {
    ref = { kind: 'primitive', type: 'boolean' } as TypeRef;
  } else if (baseType === 'integer' || baseType === 'number') {
    ref = { kind: 'primitive', type: baseType } as TypeRef;
  } else {
    ref = { kind: 'primitive', type: 'string' } as TypeRef;
  }

  if (isNullable) {
    return { kind: 'nullable', inner: ref } as TypeRef;
  }
  return ref;
}

/**
 * Extract fields from a raw OpenAPI object schema.
 * All fields are returned as optional (not required) since they come from
 * oneOf variants where only one variant is active at a time.
 */
function extractFieldsFromRawSchema(
  schema: Record<string, any>,
  parentModelName?: string,
  collector?: SyntheticCollector,
): Field[] {
  const fields: Field[] = [];
  const props = schema.properties ?? {};
  for (const [name, propSchema] of Object.entries(props) as [string, Record<string, any>][]) {
    fields.push({
      name,
      type: rawSchemaToTypeRef(propSchema, parentModelName, name, collector),
      required: false, // All oneOf variant fields are optional
      description: propSchema.description,
      deprecated: propSchema.deprecated,
    });
  }
  return fields;
}

/**
 * Recursively collect all fields from a oneOf schema, flattening nested
 * allOf+oneOf compositions. All fields are marked optional.
 */
function collectOneOfFields(
  schema: Record<string, any>,
  parentModelName?: string,
  collector?: SyntheticCollector,
): Field[] {
  const allFields: Field[] = [];
  const seenFieldNames = new Set<string>();

  function walkSchema(s: Record<string, any>): void {
    // Direct properties
    if (s.properties) {
      for (const f of extractFieldsFromRawSchema(s, parentModelName, collector)) {
        if (!seenFieldNames.has(f.name)) {
          seenFieldNames.add(f.name);
          allFields.push(f);
        }
      }
    }
    // allOf composition
    if (s.allOf) {
      for (const sub of s.allOf) {
        walkSchema(sub);
      }
    }
    // oneOf composition (flatten all variants)
    if (s.oneOf) {
      for (const variant of s.oneOf) {
        walkSchema(variant);
      }
    }
    // anyOf composition
    if (s.anyOf) {
      for (const variant of s.anyOf) {
        walkSchema(variant);
      }
    }
  }

  walkSchema(schema);
  return allFields;
}

// ---------------------------------------------------------------------------
// Array-item type upgrade
// ---------------------------------------------------------------------------

/**
 * Check if a TypeRef is `unknown` (the degraded type for inline objects).
 */
function isUnknownType(ref: TypeRef): boolean {
  return ref.kind === 'primitive' && (ref as any).type === 'unknown';
}

/**
 * If a field is an `array<unknown>` (or `nullable<array<unknown>>`) and the
 * raw spec defines inline object/enum items, replace the item type with a
 * synthetic model/enum. Returns the original field unchanged when no upgrade
 * is needed.
 */
function upgradeArrayItemType(
  field: Field,
  rawSchema: Record<string, any>,
  parentModelName: string,
  collector: SyntheticCollector,
): Field {
  // Unwrap nullable to find the array
  let arrayRef: TypeRef | null = null;
  let isNullableWrapper = false;
  if (field.type.kind === 'array') {
    arrayRef = field.type;
  } else if (field.type.kind === 'nullable' && field.type.inner.kind === 'array') {
    arrayRef = field.type.inner;
    isNullableWrapper = true;
  }
  if (!arrayRef || arrayRef.kind !== 'array') return field;
  if (!isUnknownType(arrayRef.items)) return field;

  // Look up the raw spec for this field
  const rawProp = rawSchema.properties?.[field.name];
  if (!rawProp) return field;

  // Handle the case where the raw property is inside a nullable type array
  let rawArraySchema = rawProp;
  if (Array.isArray(rawProp.type)) {
    const nonNull = rawProp.type.filter((t: string) => t !== 'null');
    if (nonNull[0] === 'array') {
      rawArraySchema = rawProp;
    }
  }
  if (rawArraySchema.type !== 'array' && !(Array.isArray(rawArraySchema.type) && rawArraySchema.type.includes('array')))
    return field;
  if (!rawArraySchema.items) return field;

  // Generate a proper TypeRef from the raw items schema
  const itemFieldName = singularizeSnake(field.name);
  const newItemRef = rawSchemaToTypeRef(rawArraySchema.items, parentModelName, itemFieldName, collector);
  if (isUnknownType(newItemRef)) return field;

  const newArrayRef: TypeRef = { kind: 'array', items: newItemRef } as TypeRef;
  const newType: TypeRef = isNullableWrapper ? ({ kind: 'nullable', inner: newArrayRef } as TypeRef) : newArrayRef;

  return { ...field, type: newType };
}

// ---------------------------------------------------------------------------
// Module-level store for synthetic enums produced during enrichment.
// Consumed by `getSyntheticEnums()` after `enrichModelsFromSpec` runs.
// ---------------------------------------------------------------------------
let _lastSyntheticEnums: Enum[] = [];
let _lastSyntheticParents: ReadonlyMap<string, string> = new Map();

/**
 * Return the synthetic enums generated during the last call to
 * `enrichModelsFromSpec`. Call this after enrichment to merge them into the
 * enum generation phase.
 */
export function getSyntheticEnums(): Enum[] {
  return _lastSyntheticEnums;
}

/**
 * The model whose inline schema minted the synthetic model or enum `name`
 * during the last `enrichModelsFromSpec` call, or `undefined` for a declared
 * (non-synthetic) type. A synthetic nested inside another synthetic reports
 * that synthetic as its parent; walk up to reach the declared root.
 */
export function getSyntheticParent(name: string): string | undefined {
  return _lastSyntheticParents.get(name);
}

// ---------------------------------------------------------------------------
// Implicit discriminator detection
// ---------------------------------------------------------------------------

/**
 * Find a property name that has a `const` value in ALL oneOf variants.
 * Returns null if no shared const property is found.
 */
function findSharedConstProperty(oneOfSchemas: Record<string, any>[]): string | null {
  if (oneOfSchemas.length === 0) return null;

  const first = oneOfSchemas[0];
  if (!first.properties) return null;

  // Candidate properties from the first variant that have const values
  const candidates = Object.keys(first.properties).filter((name) => first.properties[name].const !== undefined);

  // Return the first candidate that has const values in ALL variants
  for (const candidate of candidates) {
    const allHaveConst = oneOfSchemas.every((variant) => variant.properties?.[candidate]?.const !== undefined);
    if (allHaveConst) return candidate;
  }

  return null;
}

/**
 * Build a discriminator mapping from const values to IR model names.
 * For each oneOf variant's const value on `discProperty`, find the IR model
 * whose field with the same name is a Literal type with that value.
 */
function buildDiscriminatorMapping(
  discProperty: string,
  oneOfSchemas: Record<string, any>[],
  models: Model[],
  parentModelName: string,
): Record<string, string> {
  const mapping: Record<string, string> = {};

  for (const variant of oneOfSchemas) {
    const constValue = variant.properties?.[discProperty]?.const;
    if (constValue === undefined) continue;

    const variantModel = models.find(
      (m) =>
        m.name !== parentModelName &&
        m.fields.some(
          (f) => f.name === discProperty && f.type.kind === 'literal' && (f.type as any).value === constValue,
        ),
    );
    if (variantModel) {
      mapping[String(constValue)] = variantModel.name;
    }
  }

  return mapping;
}

/**
 * Detect implicit discriminators on models without full oneOf flattening.
 * Returns a new array with discriminator annotations; models without
 * discriminators are returned as-is. Use this when you need discriminator
 * info but don't want the side-effects of full enrichment (synthetic
 * models/enums, field flattening).
 */
export function detectDiscriminators(models: Model[]): Model[] {
  const spec = loadRawSpec();
  if (!spec) return models;

  let changed = false;
  const result = models.map((model) => {
    if ((model as any).discriminator) return model;

    const rawSchema = lookupRawSchema(model.name);
    if (!rawSchema) return model;

    const oneOfContainer = rawSchema.allOf?.find((s: any) => s.oneOf);
    if (!oneOfContainer?.oneOf || oneOfContainer.oneOf.length === 0) return model;

    const discProperty = findSharedConstProperty(oneOfContainer.oneOf);
    if (!discProperty) return model;

    const mapping = buildDiscriminatorMapping(discProperty, oneOfContainer.oneOf, models, model.name);
    if (Object.keys(mapping).length === 0) return model;

    changed = true;
    return {
      ...model,
      fields: [],
      discriminator: { property: discProperty, mapping },
    };
  });

  return changed ? result : models;
}

/**
 * Whether `enrichModelsFromSpec` reads the `oneOf` variants of a raw schema.
 * The schema must have a `oneOf`, as its own keyword or in a member of its
 * `allOf`.
 */
function readsOneOfVariants(rawSchema: Record<string, any>): boolean {
  const hasOneOf = rawSchema.oneOf || rawSchema.allOf?.some((s: any) => s.oneOf);
  if (!hasOneOf) return false;

  // Skip schemas with explicit discriminator -- those are intentional unions
  const hasDiscriminator =
    rawSchema.discriminator ||
    rawSchema.oneOf?.some((v: any) => v.discriminator) ||
    rawSchema.allOf?.some((s: any) => s.discriminator || s.oneOf?.some((v: any) => v.discriminator));
  return !hasDiscriminator;
}

/**
 * Whether `enrichModelsFromSpec` reads the `oneOf` variants of the model
 * `name`. When it does, it gives the fields of the variants to the model, or
 * it makes the model a dispatcher (an implicit discriminator).
 *
 * The result is `false` for a schema that has an explicit discriminator, for
 * a schema that has no `oneOf`, for a name that the raw spec does not have,
 * and when no raw spec is available. `enrichModelsFromSpec` keeps the fields
 * of such a model as the IR has them.
 */
export function enrichmentReadsVariants(name: string): boolean {
  const rawSchema = lookupRawSchema(name);
  return !!rawSchema && readsOneOfVariants(rawSchema);
}

/**
 * Enrich IR models by flattening oneOf/allOf+oneOf variant fields from the raw spec.
 *
 * For models with 0 fields whose raw spec schema is a pure oneOf:
 *   - Collect all variant fields and add them as optional fields.
 *
 * For models whose raw spec schema has allOf containing a oneOf:
 *   - Collect the missing variant fields and add them as optional.
 *
 * Inline objects and enums in oneOf branches are promoted to synthetic
 * models/enums instead of degrading to `object` / `string`.
 *
 * Returns a new array of enriched models (original models are not mutated).
 * Synthetic enums are stored internally; retrieve them via `getSyntheticEnums()`.
 */
export function enrichModelsFromSpec(models: Model[], enums: Enum[] = []): Model[] {
  const spec = loadRawSpec();
  if (!spec) {
    _lastSyntheticEnums = [];
    _lastSyntheticParents = new Map();
    return models;
  }

  const collector = createCollector();
  // Avoid name collisions with existing models (check both PascalCase and
  // snake_case to prevent synthetic models from shadowing existing ones when
  // they share a file name, e.g. FooBar vs Foo_bar -> foo_bar).
  for (const m of models) {
    collector.usedNames.add(m.name);
    collector.usedNames.add(toSnakeCase(m.name));
  }
  // Seed existing IR enum names too. The parser already emits inline enums
  // like `DataIntegrationAccessTokenResponseError` (PascalCase); without this
  // seed, the synthetic path would emit a sibling enum named
  // `DataIntegrationAccessTokenResponse_error`, and language emitters that
  // PascalCase-normalize identifiers (Ruby, Go, PHP, Python) would collapse
  // both onto the same class/file path — the second overwrites the first
  // with a `X = X` self-alias.
  for (const e of enums) {
    collector.usedNames.add(e.name);
    collector.usedNames.add(toSnakeCase(e.name));
  }

  const enriched = models.map((model) => {
    const rawSchema = lookupRawSchema(model.name);
    if (!rawSchema) return model;

    if (!readsOneOfVariants(rawSchema)) return model;

    // Detect implicit discriminators: allOf+oneOf where all variants share a
    // property with const values (e.g., EventSchema with event: const: "user.created").
    // When found, attach a discriminator mapping and clear fields so the emitter
    // generates a dispatcher class instead of a flat dataclass.
    const oneOfContainer = rawSchema.allOf?.find((s: any) => s.oneOf);
    if (oneOfContainer?.oneOf && oneOfContainer.oneOf.length > 0) {
      const discProperty = findSharedConstProperty(oneOfContainer.oneOf);
      if (discProperty) {
        const mapping = buildDiscriminatorMapping(discProperty, oneOfContainer.oneOf, models, model.name);
        if (Object.keys(mapping).length > 0) {
          return {
            ...model,
            fields: [],
            discriminator: { property: discProperty, mapping },
          };
        }
      }
    }

    // Collect all variant fields from the raw schema, generating synthetic
    // models/enums for inline definitions along the way.
    const variantFields = collectOneOfFields(rawSchema, model.name, collector);
    if (variantFields.length === 0) return model;

    // Merge variant fields into the existing model, skipping duplicates
    const existingNames = new Set(model.fields.map((f) => f.name));
    const newFields = variantFields.filter((f) => !existingNames.has(f.name));

    if (newFields.length === 0) return model;

    return {
      ...model,
      fields: [...model.fields, ...newFields],
    };
  });

  // Second pass: fix array fields whose items degraded to `unknown` in the
  // IR but are actually inline objects or enums in the raw spec.
  const enriched2 = enriched.map((model) => {
    const rawSchema = lookupRawSchema(model.name);
    if (!rawSchema?.properties) return model;

    let modified = false;
    const newFields = model.fields.map((field) => {
      const upgraded = upgradeArrayItemType(field, rawSchema, model.name, collector);
      if (upgraded !== field) modified = true;
      return upgraded;
    });

    return modified ? { ...model, fields: newFields } : model;
  });

  // Convert synthetic enum collector entries to proper Enum objects. PHP's
  // emitter (and others built on top of `EnumValue.name`) crash when this
  // field is missing, so derive it from the value via the same upper-snake
  // transform the parser uses for declared enums.
  _lastSyntheticEnums = collector.enums.map((e) => ({
    name: e.name,
    values: e.values.map((v) => ({
      name: toUpperSnakeCase(String(v.value)),
      value: v.value,
      description: v.description,
    })),
  })) as Enum[];
  _lastSyntheticParents = collector.parents;

  // Append synthetic models, skipping those whose snake_case name collides
  // with an existing model (prevents broken TypeAlias self-imports).
  const existingSnakeNames = new Set(enriched2.map((m) => toSnakeCase(m.name)));
  const filteredSynthetic = collector.models.filter((m) => !existingSnakeNames.has(toSnakeCase(m.name)));
  return [...enriched2, ...filteredSynthetic];
}

// ---------------------------------------------------------------------------
// Discriminated oneOf: fields every variant requires
// ---------------------------------------------------------------------------

/**
 * Keep a field required when every variant of a discriminated `oneOf` schema
 * requires it. The parser merges such variants into one flat model with every
 * field optional, which turns a `value` that each credential variant requires
 * into a pointer or nullable in the flat-emit languages. Applies to every model
 * whose raw component schema is a discriminated `oneOf` of object variants
 * (`$ref` variants are resolved against components); any other model, and
 * every model when the raw spec is unavailable, is returned unchanged.
 */
export function restoreRequiredVariantFields(models: Model[]): Model[] {
  const schemas = loadRawSpec()?.components?.schemas;
  if (!schemas) return models;
  const resolve = (schema: any): any =>
    typeof schema?.$ref === 'string' ? schemas[schema.$ref.replace('#/components/schemas/', '')] : schema;
  return models.map((model) => {
    const schema = resolve(schemas[model.name]);
    if (!schema?.discriminator || !Array.isArray(schema.oneOf) || schema.oneOf.length === 0) return model;
    const variants = schema.oneOf.map(resolve);
    if (!variants.every((v: any) => v?.type === 'object' && v.properties)) return model;
    const requiredByAll = new Set(
      (variants[0].required ?? []).filter((name: string) => variants.every((v: any) => v.required?.includes(name))),
    );
    if (requiredByAll.size === 0) return model;
    return {
      ...model,
      fields: model.fields.map((f) => (requiredByAll.has(f.name) && !f.required ? { ...f, required: true } : f)),
    };
  });
}
