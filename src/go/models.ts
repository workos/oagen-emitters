import { goStringLiteral, goStructTag, optionalJsonTag } from './strings.js';
import type { Field, Model, EmitterContext, GeneratedFile, TypeRef, Service } from '@workos/oagen';
import { mapTypeRef } from './type-map.js';
import { className, domainFieldName } from './naming.js';
import { humanize } from './humanize.js';
import { lowerFirstForDoc, fieldDocComment, articleFor } from '../shared/naming-utils.js';
import {
  isModelInScope,
  isScopedRun,
  collectErrorOnlyModelNames,
  preferLiveCanonical,
} from '../shared/resolved-ops.js';
import { reconcileFlatBlocks, readPriorFile, parseFlatGoBlocks, type NamedBlock } from './flat-merge.js';

// Import and re-export shared model detection utilities
import { isListWrapperModel, isListMetadataModel, catchAllField, catchAllHashMark } from '../shared/model-utils.js';
import { skippedModelNames } from './skipped-models.js';
export { isListWrapperModel, isListMetadataModel };

/**
 * Generate Go struct definitions from IR Models.
 * All models go into a single models.go file for the flat package.
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  if (models.length === 0) return [];

  const files: GeneratedFile[] = [];
  const lines: string[] = [];

  lines.push(`package ${ctx.namespace}`);
  lines.push('');

  // Models that get no declaration here: see skippedModelNames.
  const skipped = skippedModelNames(models, ctx);

  // Build structural hash for deduplication
  const modelHashMap = new Map<string, string>();
  const hashGroups = new Map<string, string[]>();
  for (const model of models) {
    if (skipped.has(model.name)) continue;
    const hash = structuralHash(model);
    modelHashMap.set(model.name, hash);
    if (!hashGroups.has(hash)) hashGroups.set(hash, []);
    hashGroups.get(hash)!.push(model.name);
  }

  // Pick canonical for each duplicate group.
  // Empty structs (hash '') are now properly populated by oneOf flattening,
  // so we still skip aliasing them to avoid aliasing truly empty structs.
  // For the batched-alias block below: in a scoped run, only emit an alias that
  // is in scope OR already on disk (present in the prior models.go). Otherwise a
  // `>= 5` structural group containing a single in-scope alias would drag every
  // brand-new out-of-scope alias in the group into the file. A full run keeps
  // every alias (isScopedRun is false).
  const priorModelNames = isScopedRun(ctx)
    ? new Set(parseFlatGoBlocks(readPriorFile('models.go', ctx) ?? '').blocks.flatMap((b) => b.names))
    : new Set<string>();
  const aliasEmitted = (name: string): boolean =>
    !isScopedRun(ctx) || isModelInScope(name, ctx) || priorModelNames.has(className(name));

  // A model only error responses reach never takes a domain model's name.
  const errorOnly = collectErrorOnlyModelNames({ services: ctx.spec.services, models });
  const aliasOf = new Map<string, string>();
  for (const [hash, names] of hashGroups) {
    if (names.length <= 1) continue;
    if (hash === '') continue;
    const sorted = [...names].sort(preferLiveCanonical(errorOnly));
    const canonical = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      aliasOf.set(sorted[i], canonical);
    }
  }

  // The structural-dedup canonical is chosen alphabetically, independent of
  // scope, so an in-scope alias can point at a canonical that is itself out of
  // scope and brand-new — which the reconciler would drop, leaving the alias
  // `type InScopeModel = Canonical` dangling (`undefined: Canonical`). Force-
  // retain any canonical referenced by an in-scope alias. The canonical is
  // structurally identical to that alias, so its field types are reachable from
  // the in-scope service and therefore also emitted. In a mixed batched-alias
  // block the in-scope member forces the shared canonical, covering its on-disk
  // siblings that emit fresh in the same block.
  const forcedCanonicals = new Set<string>();
  if (isScopedRun(ctx)) {
    for (const [aliasName, canonical] of aliasOf) {
      if (isModelInScope(aliasName, ctx)) forcedCanonicals.add(canonical);
    }
  }

  // Build one NamedBlock per emitted model type. In a scoped run these blocks
  // are reconciled against the prior models.go (see reconcileFlatBlocks): blocks
  // for out-of-scope models that didn't exist before are dropped, and prior
  // blocks for renamed/removed types are carried over verbatim. A full run emits
  // every block unchanged. Tracking the IR model name(s) per block (a batched
  // alias group declares several) is what lets the reconciler gate by scope.
  const modelBlocks: NamedBlock[] = [];

  const batchedAliases = new Set<string>();
  for (const model of models) {
    if (skipped.has(model.name)) continue;

    const structName = className(model.name);

    // If this model is a dedup alias, emit a type alias.
    // For large alias groups (5+), use a compact batch declaration.
    const canonicalName = aliasOf.get(model.name);
    if (canonicalName) {
      // Check if this alias is part of a batch that was already emitted
      if (batchedAliases.has(model.name)) continue;

      const canonicalStruct = className(canonicalName);
      // Skip when different IR names map to the same Go type (e.g. synthetic
      // models from enrichModelsFromSpec whose underscore names collapse to the
      // same PascalCase as the original model).
      if (structName === canonicalStruct) continue;

      const hash = modelHashMap.get(model.name)!;
      const groupNames = hashGroups.get(hash) ?? [];
      const aliases = groupNames.filter((n) => aliasOf.has(n) && className(n) !== className(aliasOf.get(n)!));

      const blockLines: string[] = [];
      const blockNames: string[] = [];
      let blockInScope = false;
      if (aliases.length >= 5) {
        // Mark the whole group consumed so its members aren't re-emitted as
        // singles, but only EMIT aliases that are in scope or already on disk —
        // dropping brand-new out-of-scope aliases (scope leak fix). On-disk
        // aliases are retained so out-of-scope code that references them still
        // compiles.
        for (const aliasName of aliases) {
          batchedAliases.add(aliasName);
        }
        const emittedAliases = aliases.filter(aliasEmitted);
        if (emittedAliases.length === 0) continue;
        blockLines.push(`// The following types are structurally identical to ${canonicalStruct}.`);
        blockLines.push('type (');
        for (const aliasName of emittedAliases) {
          blockLines.push(`\t${className(aliasName)} = ${canonicalStruct}`);
          blockNames.push(className(aliasName));
          if (isModelInScope(aliasName, ctx)) blockInScope = true;
        }
        blockLines.push(')');
      } else {
        blockLines.push(`// ${structName} is an alias for ${canonicalStruct}.`);
        blockLines.push(`type ${structName} = ${canonicalStruct}`);
        blockNames.push(structName);
        if (isModelInScope(model.name, ctx)) blockInScope = true;
      }
      modelBlocks.push({ names: blockNames, text: blockLines.join('\n'), inScope: blockInScope });
      continue;
    }

    // Emit struct
    const blockLines: string[] = [];
    if (model.description) {
      const descLines = model.description.split('\n').filter((l) => l.trim());
      blockLines.push(`// ${structName} ${lowerFirst(descLines[0])}`);
      for (let i = 1; i < descLines.length; i++) {
        blockLines.push(`// ${descLines[i].trim()}`);
      }
    } else {
      const humanized = humanize(model.name);
      blockLines.push(`// ${structName} represents ${articleFor(humanized)} ${humanized}.`);
    }
    blockLines.push(`type ${structName} struct {`);

    // The catch-all `additionalProperties` map (oagen pushes it last) is no
    // wire key: it holds every entry no named field claims. The struct keeps
    // the field out of the default encoding (`json:"-"`), and the JSON
    // methods after the struct read and write its entries at the top level.
    const catchAll = goCatchAllField(model);

    // Deduplicate fields by Go field name
    const seenFieldNames = new Set<string>();
    const namedFields: Field[] = [];
    for (const field of model.fields) {
      // Domain identifier honors a `fieldHints` override (e.g. connection_type
      // → type); the json struct tag below still derives from `field.name`.
      const goFieldName = domainFieldName(field);
      if (seenFieldNames.has(goFieldName)) continue;
      seenFieldNames.add(goFieldName);
      if (field !== catchAll) namedFields.push(field);

      const isOptional = !field.required;
      const goType = isOptional ? makeOptional(mapTypeRef(field.type)) : mapTypeRef(field.type);

      const jsonTag =
        field === catchAll
          ? goStructTag({ json: '-' })
          : goStructTag({ json: isOptional ? optionalJsonTag(field.name, goType) : field.name });

      if (field.description) {
        const fdLines = field.description.split('\n').filter((l) => l.trim());
        blockLines.push(`\t// ${fieldDocComment(goFieldName, fdLines[0])}`);
        for (let i = 1; i < fdLines.length; i++) {
          blockLines.push(`\t// ${fdLines[i].trim()}`);
        }
      }
      if (field.deprecated) {
        if (field.description) blockLines.push(`\t//`);
        const deprecationReason = extractDeprecationReason(field.description);
        blockLines.push(`\t// Deprecated: ${deprecationReason}`);
      }
      blockLines.push(`\t${goFieldName} ${goType} ${jsonTag}`);
    }

    blockLines.push('}');
    if (catchAll) blockLines.push('', ...renderCatchAllMethods(structName, catchAll, namedFields));
    modelBlocks.push({
      names: [structName],
      text: blockLines.join('\n'),
      inScope: isModelInScope(model.name, ctx) || forcedCanonicals.has(model.name),
    });
  }

  // Scoped runs: drop brand-new out-of-scope blocks; carry over prior blocks the
  // new spec renamed/removed (still referenced by un-regenerated resource code).
  // Full runs return every block unchanged.
  // `PaginationParams` is emitted separately below (not part of modelBlocks),
  // so exclude it from carry-over or the prior copy would be redeclared.
  const reconciled = reconcileFlatBlocks(modelBlocks, 'models.go', ctx, new Set(['PaginationParams']));
  // The JSON methods of a model with a catch-all map are the one use of
  // encoding/json in this file. A scoped run can keep such a model from the
  // prior file, so the test reads the blocks the run writes.
  if (reconciled.some((text) => CATCH_ALL_METHOD.test(text))) {
    lines.push('import "encoding/json"');
    lines.push('');
  }
  for (const text of reconciled) {
    lines.push(text);
    lines.push('');
  }

  // Emit shared PaginationParams struct for list operations to embed.
  //
  // The Order field's type is derived from the spec rather than hardcoded:
  // when every paginated `order` query parameter $refs the same top-level
  // enum (typically `PaginationOrder` in the WorkOS spec), we emit the typed
  // enum so callers get compile-time validation. Otherwise we fall back to
  // *string. The fallback handles older specs that don't lift the enum into a
  // named component schema.
  const orderEnumType = detectSharedOrderEnum(ctx.spec.services);
  const orderGoType = orderEnumType ? `*${className(orderEnumType)}` : '*string';
  lines.push('// PaginationParams contains common pagination parameters for list operations.');
  lines.push('type PaginationParams struct {');
  lines.push('\t// Before is a cursor for reverse pagination.');
  lines.push('\tBefore *string `url:"before,omitempty" json:"-"`');
  lines.push('\t// After is a cursor for forward pagination.');
  lines.push('\tAfter *string `url:"after,omitempty" json:"-"`');
  lines.push('\t// Limit is the maximum number of items to return per page.');
  lines.push('\tLimit *int `url:"limit,omitempty" json:"-"`');
  lines.push('\t// Order is the sort order for results.');
  lines.push(`\tOrder ${orderGoType} \`url:"order,omitempty" json:"-"\``);
  lines.push('}');
  lines.push('');

  files.push({
    path: 'models.go',
    content: lines.join('\n'),
    overwriteExisting: true,
  });

  return files;
}

/**
 * The catch-all map field of a model as its struct holds it, or undefined:
 * for a model with none, and for one whose named field takes the Go name of
 * the map first (the struct keeps one field per Go name).
 */
export function goCatchAllField(model: Pick<Model, 'fields'>): Field | undefined {
  const catchAll = catchAllField(model);
  if (!catchAll) return undefined;
  const goName = domainFieldName(catchAll);
  return model.fields.some((f) => f !== catchAll && domainFieldName(f) === goName) ? undefined : catchAll;
}

/** First line of a JSON method that {@link renderCatchAllMethods} writes. */
const CATCH_ALL_METHOD = /^func \(m \*?\w+\) (?:Unmarshal|Marshal)JSON\(/m;

/**
 * The `UnmarshalJSON` and `MarshalJSON` methods of a struct with a catch-all
 * map. `UnmarshalJSON` puts every key that no named field claims into the map,
 * each value decoded to the type of the map's values. `MarshalJSON` writes the
 * entries at the top level, beside the named fields. An entry never takes the
 * key of a named field, in either direction. That holds when the named field
 * is set and when it is not: the list of named keys does not depend on the
 * values.
 *
 * A named field claims its own key and no other. `encoding/json` matches the
 * key of a struct field without regard to case, so `UnmarshalJSON` first
 * moves the keys of the named fields into an object of their own. A key that
 * differs from a named key by case is thus an entry, as it is on the wire.
 *
 * The named fields go through the default encoding of a local type with the
 * same fields and no methods, so a method never calls itself. A string
 * literal in the body must keep its braces balanced: `parseFlatGoBlocks`
 * counts them to find the end of a method.
 */
function renderCatchAllMethods(structName: string, catchAll: Field, namedFields: Field[]): string[] {
  const field = domainFieldName(catchAll);
  const valueType = mapTypeRef((catchAll.type as { valueType: TypeRef }).valueType);
  const namedKeys = namedFields.map((f) => goStringLiteral(f.name)).join(', ');
  const l: string[] = [];

  if (namedFields.length === 0) {
    l.push(`// UnmarshalJSON reads every key of the object into ${field}.`);
    l.push(`func (m *${structName}) UnmarshalJSON(data []byte) error {`);
    l.push('\tif string(data) == "null" {');
    l.push('\t\treturn nil');
    l.push('\t}');
    l.push(`\tvar entries map[string]${valueType}`);
    l.push('\tif err := json.Unmarshal(data, &entries); err != nil {');
    l.push('\t\treturn err');
    l.push('\t}');
    l.push(`\tm.${field} = entries`);
    l.push('\treturn nil');
    l.push('}');
    l.push('');
    l.push(`// MarshalJSON writes the entries of ${field} at the top level of the object.`);
    l.push(`func (m ${structName}) MarshalJSON() ([]byte, error) {`);
    l.push(`\tif m.${field} == nil {`);
    l.push('\t\treturn []byte("{}"), nil');
    l.push('\t}');
    l.push(`\treturn json.Marshal(m.${field})`);
    l.push('}');
    return l;
  }

  l.push(`// UnmarshalJSON reads the named fields, and every other key of the object`);
  l.push(`// into ${field}. A named field reads only the key that is its own.`);
  l.push(`func (m *${structName}) UnmarshalJSON(data []byte) error {`);
  l.push('\tif string(data) == "null" {');
  l.push('\t\treturn nil');
  l.push('\t}');
  l.push('\tvar entries map[string]json.RawMessage');
  l.push('\tif err := json.Unmarshal(data, &entries); err != nil {');
  l.push('\t\treturn err');
  l.push('\t}');
  l.push('\t// encoding/json also gives a struct field a key that differs from its own');
  l.push('\t// by case. Such a key is an entry, so the named fields read an object that');
  l.push('\t// has only their own keys.');
  l.push('\town := make(map[string]json.RawMessage)');
  l.push(`\tfor _, key := range []string{${namedKeys}} {`);
  l.push('\t\tif raw, ok := entries[key]; ok {');
  l.push('\t\t\town[key] = raw');
  l.push('\t\t\tdelete(entries, key)');
  l.push('\t\t}');
  l.push('\t}');
  l.push('\townData, err := json.Marshal(own)');
  l.push('\tif err != nil {');
  l.push('\t\treturn err');
  l.push('\t}');
  l.push(`\ttype named ${structName}`);
  l.push('\tfields := named(*m)');
  l.push('\tif err := json.Unmarshal(ownData, &fields); err != nil {');
  l.push('\t\treturn err');
  l.push('\t}');
  l.push(`\tfields.${field} = make(map[string]${valueType}, len(entries))`);
  l.push('\tfor key, raw := range entries {');
  l.push(`\t\tvar value ${valueType}`);
  l.push('\t\tif err := json.Unmarshal(raw, &value); err != nil {');
  l.push('\t\t\treturn err');
  l.push('\t\t}');
  l.push(`\t\tfields.${field}[key] = value`);
  l.push('\t}');
  l.push(`\t*m = ${structName}(fields)`);
  l.push('\treturn nil');
  l.push('}');
  l.push('');
  l.push(`// MarshalJSON writes the named fields, and the entries of ${field} at the`);
  l.push('// top level of the object.');
  l.push(`func (m ${structName}) MarshalJSON() ([]byte, error) {`);
  l.push(`\ttype named ${structName}`);
  l.push('\tdata, err := json.Marshal(named(m))');
  l.push('\tif err != nil {');
  l.push('\t\treturn nil, err');
  l.push('\t}');
  l.push(`\tif len(m.${field}) == 0 {`);
  l.push('\t\treturn data, nil');
  l.push('\t}');
  l.push('\tvar fields map[string]json.RawMessage');
  l.push('\tif err := json.Unmarshal(data, &fields); err != nil {');
  l.push('\t\treturn nil, err');
  l.push('\t}');
  l.push(`\tfor key, value := range m.${field} {`);
  l.push('\t\tswitch key {');
  l.push(`\t\tcase ${namedKeys}:`);
  l.push('\t\t\tcontinue');
  l.push('\t\t}');
  l.push('\t\traw, err := json.Marshal(value)');
  l.push('\t\tif err != nil {');
  l.push('\t\t\treturn nil, err');
  l.push('\t\t}');
  l.push('\t\tfields[key] = raw');
  l.push('\t}');
  l.push('\treturn json.Marshal(fields)');
  l.push('}');
  return l;
}

/**
 * Make a Go type optional (pointer) if it isn't already.
 */
function makeOptional(goType: string): string {
  if (goType.startsWith('*') || goType.startsWith('[]') || goType.startsWith('map[')) {
    return goType;
  }
  return `*${goType}`;
}

function structuralHash(model: Model): string {
  const catchAllMark = catchAllHashMark(model);
  const fieldHash = model.fields
    .map((f) => `${f.name}:${JSON.stringify(f.type)}:${f.required}${catchAllMark(f)}`)
    .sort()
    .join('|');
  // Include entity domain for CRUD-prefixed models to prevent cross-domain
  // aliasing (e.g. UpdateGroup vs UpdateAuthorizationPermission have identical
  // fields but belong to different API domains and should stay separate types).
  const domain = crudEntityDomain(model.name);
  return domain ? `${domain}::${fieldHash}` : fieldHash;
}

const CRUD_PREFIXES = ['Create', 'Update', 'Delete', 'Get', 'List'];

/** Strip CRUD verb prefix to get the entity name, or null if no prefix matches. */
function crudEntityDomain(name: string): string | null {
  for (const prefix of CRUD_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  return null;
}

function lowerFirst(s: string): string {
  return lowerFirstForDoc(s);
}

/**
 * If every paginated list operation's `order` query parameter $refs the same
 * top-level enum, return that enum's IR name. Otherwise return null. When
 * the spec is consistent this lifts `PaginationParams.Order` from `*string`
 * to `*PaginationOrder` (or whatever the spec calls it), giving callers
 * compile-time validation.
 *
 * We require strict consistency: if any operation uses a primitive string for
 * `order`, or two operations reference different enums, we conservatively
 * stay on `*string` so the shared struct doesn't lie about its accepted
 * values.
 */
function detectSharedOrderEnum(services: Service[]): string | null {
  let candidate: string | null = null;
  let sawAny = false;
  for (const service of services) {
    for (const op of service.operations) {
      if (!op.pagination) continue;
      const orderParam = op.queryParams.find((p) => p.name === 'order');
      if (!orderParam) continue;
      sawAny = true;
      const enumName = unwrapEnumName(orderParam.type);
      if (!enumName) return null;
      if (candidate === null) candidate = enumName;
      else if (candidate !== enumName) return null;
    }
  }
  return sawAny ? candidate : null;
}

function unwrapEnumName(ref: TypeRef): string | null {
  if (ref.kind === 'enum') return ref.name;
  if (ref.kind === 'nullable') return unwrapEnumName(ref.inner);
  return null;
}

/**
 * Extract a deprecation reason from a field description.
 * Looks for patterns like "Use X instead", "Replaced by Y", etc.
 * Falls back to a generic message if no migration guidance is found.
 */
function extractDeprecationReason(description?: string): string {
  if (!description) return 'this field is deprecated.';

  // Common patterns: "Use X instead", "Replaced by X", "Deprecated in favor of X"
  const patterns = [
    /\b(use\s+\S+(?:\s+\S+){0,3}\s+instead)\b/i,
    /\b(replaced\s+by\s+\S+(?:\s+\S+){0,3})\b/i,
    /\b(deprecated\s+in\s+favor\s+of\s+\S+(?:\s+\S+){0,3})\b/i,
    /\b(prefer\s+\S+(?:\s+\S+){0,3})\b/i,
    /\b(migrate\s+to\s+\S+(?:\s+\S+){0,3})\b/i,
  ];

  for (const pattern of patterns) {
    const match = description.match(pattern);
    if (match) {
      let reason = match[1].trim();
      // Ensure it ends with a period
      if (!reason.endsWith('.')) reason += '.';
      return reason;
    }
  }

  return 'this field is deprecated.';
}
