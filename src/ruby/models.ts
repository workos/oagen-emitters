import type { Model, Enum, EmitterContext, GeneratedFile, TypeRef, Field, UnionType } from '@workos/oagen';
import { walkTypeRef } from '@workos/oagen';
import { className, domainFieldName, fileName, buildMountDirMap } from './naming.js';
import { holdsVariantUnion, isVariantUnion, variantModels } from './discriminated-base.js';
import {
  buildListScaffoldingSkip,
  enrichModelsFromSpec,
  catchAllField,
  catchAllHashMark,
} from '../shared/model-utils.js';
import {
  assignModelsByPrimarySurface,
  isModelInScope,
  collectErrorOnlyModelNames,
  preferLiveCanonical,
  forcedModelNames,
} from '../shared/resolved-ops.js';

/** Folder under lib/workos/ for models not owned by any service. */
export const SHARED_MODEL_DIR = 'shared';

/**
 * Prefix → mount-target-dir map for models that `assignModelsByPrimarySurface`
 * can't place (mostly webhook event payloads whose types aren't directly
 * returned by any API operation). The prefix is the PascalCase model-name prefix.
 *
 * Order matters: longest prefix wins (checked first). Prefixes not in this map
 * land in `shared/`.
 */
export const EVENT_MODEL_DIR_BY_PREFIX: ReadonlyArray<readonly [string, string]> = [
  // Longer prefixes first — prefix matching is first-hit wins.
  ['ApiKey', 'api_keys'],
  ['OrganizationDomain', 'organization_domains'],
  ['Organization', 'organizations'],
  ['Authentication', 'user_management'],
  ['Invitation', 'user_management'],
  ['MagicAuth', 'user_management'],
  ['Magic', 'user_management'],
  ['Password', 'user_management'],
  ['Email', 'user_management'],
  ['Session', 'user_management'],
  ['Action', 'user_management'],
  ['User', 'user_management'],
  ['Connection', 'sso'],
  ['Dsync', 'directory_sync'],
  ['Directory', 'directory_sync'],
  ['Flag', 'feature_flags'],
  ['Role', 'authorization'],
  ['Permission', 'authorization'],
  // Vault has no generated resource class (service is hand-maintained in the
  // Ruby SDK), but the webhook payload models ship from the spec — group them
  // under vault/ so the folder tree matches the hand-written client.
  ['Vault', 'vault'],
];

/** Pick a subfolder for a model not assigned to any service. */
export function classifyUnassignedModel(modelName: string): string {
  for (const [prefix, dir] of EVENT_MODEL_DIR_BY_PREFIX) {
    if (modelName.startsWith(prefix)) return dir;
  }
  return SHARED_MODEL_DIR;
}

/**
 * Flatten oneOf / allOf+oneOf variant fields onto each base model and pick
 * up the synthetic models / enums `enrichModelsFromSpec` produces for inline
 * variant shapes. Ruby emits flat hash-backed models, not sum types, so a
 * discriminated base whose IR fields were stripped (the new EventSchema-
 * style behaviour after the parser learned to walk allOf-wrapped variants)
 * has its original fields restored — otherwise `ConnectApplication`-style
 * bases would silently lose every variant field they had previously.
 */
export function enrichModelsForRuby(models: Model[], enums: Enum[]): Model[] {
  const enriched = enrichModelsFromSpec(models, enums);
  const originalByName = new Map(models.map((m) => [m.name, m]));
  return enriched.map((m) => {
    if ((m as { discriminator?: unknown }).discriminator && m.fields.length === 0) {
      const original = originalByName.get(m.name);
      if (original && original.fields.length > 0) {
        return { ...m, fields: original.fields };
      }
    }
    return m;
  });
}

/**
 * Structurally identical models, as alias name → canonical name. An alias is
 * written as `Alias = Canonical` in lib/, and its .rbi has to say the same
 * thing: a full `class Alias` there contradicts the constant assignment and
 * Sorbet rejects it. Both passes take the map from here.
 *
 * `models` are the enriched models (see {@link enrichModelsForRuby}), the
 * ones `generateModels` receives; hashing the unenriched ones can pair
 * different models. Give it the result of `variantModels`, as `generateModels`
 * does: two models that refer to two different lossy bases are not the same
 * model.
 */
export function buildModelAliasMap(models: Model[], ctx: EmitterContext): Map<string, string> {
  const enumNames = new Set(ctx.spec.enums.map((e) => e.name));
  const skipScaffolding = buildListScaffoldingSkip(models, ctx.spec.services);

  // Dedup identical models (by recursive structural hash).
  const recursiveHashes = buildRecursiveHashMap(models, enumNames);
  const hashGroups = new Map<string, string[]>();
  for (const m of models) {
    if (skipScaffolding(m)) continue;
    const h = recursiveHashes.get(m.name) ?? '';
    if (!hashGroups.has(h)) hashGroups.set(h, []);
    hashGroups.get(h)!.push(m.name);
  }
  // A model only error responses reach never takes a domain model's name.
  const errorOnly = collectErrorOnlyModelNames({ services: ctx.spec.services, models });
  const aliasOf = new Map<string, string>();
  for (const names of hashGroups.values()) {
    if (names.length <= 1) continue;
    const sorted = [...names].sort(preferLiveCanonical(errorOnly));
    const canonical = sorted[0];
    for (let i = 1; i < sorted.length; i++) aliasOf.set(sorted[i], canonical);
  }
  return aliasOf;
}

/**
 * Returns the function that gives the folder under `lib/workos/` of a model,
 * by the name of the model. `models` are the enriched models, before
 * `variantModels`: the placement reads the models as the IR has them, so a
 * model does not move to a different folder.
 */
export function modelDirResolver(models: Model[], ctx: EmitterContext): (modelName: string) => string {
  const modelToService = assignModelsByPrimarySurface(models, ctx.spec.services, ctx.modelHints);
  const mountDirMap = buildMountDirMap(ctx);
  return (modelName) => {
    const service = modelToService.get(modelName);
    if (!service) return classifyUnassignedModel(modelName);
    return mountDirMap.get(service) ?? classifyUnassignedModel(modelName);
  };
}

/**
 * Generate Ruby model classes from IR Model definitions.
 *
 * Each model becomes a file at `lib/workos/{snake_name}.rb` containing
 * a class under `WorkOS::` with:
 *   - attr_accessor for all fields
 *   - initialize(json) that parses JSON
 *   - to_json(*) that returns a hash
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  if (models.length === 0) return [];

  // Enum name set — used to detect enum-typed fields (treated as plain strings in Ruby).
  const enumNames = new Set(ctx.spec.enums.map((e) => e.name));

  // Model → mount target directory. Each model is assigned to the first service
  // whose primary surface references it (transitively); one reached only
  // through an error body or a union's variants is an orphan. Orphans land in
  // `shared/`. Zeitwerk is
  // told to collapse each subfolder (in client.ts) so the namespace stays flat.
  const dirFor = modelDirResolver(models, ctx);

  // The classes that the run writes. A field that refers to a lossy
  // discriminated base refers to the union of its variants, and the base has
  // no class (see discriminated-base.ts). The placement above reads the
  // models before this step.
  const written = variantModels(models, ctx);
  const modelNames = new Set(written.map((m) => m.name));

  const files: GeneratedFile[] = [];

  // List scaffolding the pagination iterator replaces at runtime is not
  // emitted — except a wrapper a non-paginated operation returns (vault's
  // `VersionListResponse`), which the resource references by name, and any
  // `ListMetadata` model its fields reach: that class was never written, so
  // `WorkOS::ListMetadata.new(...)` inside the wrapper raised NameError. The
  // shared predicate keeps models, rbi, tests and the client's autoload
  // bookkeeping on one answer.
  const skipScaffolding = buildListScaffoldingSkip(written, ctx.spec.services);

  // Dedup identical models (by recursive structural hash).
  const aliasOf = buildModelAliasMap(written, ctx);

  // A canonical an in-scope alias points at must exist after the run even
  // when it is itself out of scope and brand-new (it would be dropped) or on
  // disk as the former alias of that very model (the two files would alias
  // each other) — and so must every model its fields reach, under the names
  // it uses for them: force-emit that closure (see forcedModelNames).
  const forcedModels = forcedModelNames(written, aliasOf, ctx);

  for (const model of written) {
    if (skipScaffolding(model)) continue;
    const modelInScope = isModelInScope(model.name, ctx) || forcedModels.has(model.name);

    const cls = className(model.name);
    const file = fileName(model.name);

    // Ruby constant alias for duplicate models. Zeitwerk resolves the
    // canonical on reference; the alias file just assigns the constant.
    const canonical = aliasOf.get(model.name);
    if (canonical) {
      const canonCls = className(canonical);
      const lines: string[] = [];
      lines.push('module WorkOS');
      lines.push(`  ${cls} = ${canonCls}`);
      lines.push('end');
      // FR-1.4: write the per-model file only when in scope. Zeitwerk autoloads
      // by path, so there is no barrel to keep in sync; out-of-scope alias files
      // are left untouched on disk.
      if (modelInScope) {
        files.push({
          path: `lib/workos/${dirFor(model.name)}/${file}.rb`,
          content: lines.join('\n'),
          integrateTarget: true,
          overwriteExisting: true,
        });
      }
      continue;
    }

    // Deduplicate field names that collide after snake_case.
    const seenFieldNames = new Set<string>();
    const fields = model.fields.filter((f) => {
      // Dedup on the DOMAIN accessor name (honors fieldHints override).
      const n = domainFieldName(f);
      if (seenFieldNames.has(n)) return false;
      seenFieldNames.add(n);
      return true;
    });

    // The catch-all `additionalProperties` map (oagen pushes it last) is no
    // wire key: it holds every entry no named field claims. It keeps its
    // accessor and its HASH_ATTRS line (so `inspect` shows it), is read from
    // the top level of the payload, and `to_h` writes its entries back there.
    const catchAllCandidate = catchAllField(model);
    const catchAll = catchAllCandidate && fields.includes(catchAllCandidate) ? catchAllCandidate : undefined;
    const namedFields = fields.filter((f) => f !== catchAll);

    const lines: string[] = [];
    lines.push('module WorkOS');
    lines.push(`  class ${cls} < WorkOS::Types::BaseModel`);
    lines.push('');

    // Split fields into non-deprecated (attr_accessor) and deprecated (explicit accessors with warn).
    const accessorFields = fields.filter((f) => !f.deprecated);
    const deprecatedFields = fields.filter((f) => f.deprecated);

    // HASH_ATTRS maps wire names (symbols) to Ruby attribute names (symbols).
    // HashProvider uses this for to_h, to_json, and inspect.
    lines.push('    HASH_ATTRS = {');
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      // DOMAIN attr symbol (honors fieldHints); the key below is the WIRE name.
      const fname = domainFieldName(field);
      const sep = i === fields.length - 1 ? '' : ',';
      lines.push(`      ${rubyHashLiteralKey(field.name)} :${fname}${sep}`);
    }
    lines.push('    }.freeze');
    lines.push('');

    // Emit @deprecated YARD tags for any deprecated fields before the accessor block.
    if (deprecatedFields.length > 0) {
      for (const f of deprecatedFields) {
        const desc = f.description ? ` ${f.description.split('\n')[0].trim()}` : '';
        lines.push(`    # @!attribute ${domainFieldName(f)}`);
        lines.push(`    #   @deprecated${desc}`);
      }
      lines.push('');
    }

    if (accessorFields.length > 0) {
      const attrs = accessorFields.map((f) => `:${domainFieldName(f)}`);
      if (attrs.length === 1) {
        lines.push(`    attr_accessor ${attrs[0]}`);
      } else {
        lines.push(`    attr_accessor \\`);
        for (let i = 0; i < attrs.length; i++) {
          const sep = i === attrs.length - 1 ? '' : ',';
          lines.push(`      ${attrs[i]}${sep}`);
        }
      }
      lines.push('');
    }

    // Emit deprecated field accessors with runtime warnings.
    for (const f of deprecatedFields) {
      const fname = domainFieldName(f);
      lines.push(`    def ${fname}`);
      lines.push(
        `      warn "[DEPRECATION] \\\`${fname}\\\` is deprecated and will be removed in a future version.", uplevel: 1`,
      );
      lines.push(`      @${fname}`);
      lines.push('    end');
      lines.push('');
      lines.push(`    def ${fname}=(value)`);
      lines.push(`      @${fname} = value`);
      lines.push('    end');
      lines.push('');
    }

    // initialize(json)
    lines.push('    def initialize(json)');
    lines.push('      hash = self.class.normalize(json)');
    for (const field of fields) {
      // DOMAIN ivar name (honors fieldHints); rawKey is the WIRE key read from the hash.
      const fname = domainFieldName(field);
      const rawKey = field.name;
      if (field === catchAll) {
        lines.push(`      ${catchAllAssignment(fname, field.type, namedFields, enumNames, modelNames)}`);
        continue;
      }
      lines.push(`      ${deserializeAssignment(fname, rawKey, field.type, field.required, enumNames, modelNames)}`);
    }
    lines.push('    end');

    if (catchAll) {
      // HashProvider#to_h writes the map under its HASH_ATTRS key. Lift the
      // entries to the top level. An entry with the key of a named field is
      // left out first, as `initialize` leaves it out. The result then does
      // not depend on what HashProvider writes for a named field that is nil.
      // A named key that HASH_ATTRS holds as a String (a wire name that is no
      // identifier) also cannot come a second time as a Symbol.
      const named = namedFields.map((f) => rubySymbolLiteral(f.name)).join(', ');
      const entries = 'entries.transform_keys(&:to_sym)' + (namedFields.length > 0 ? `.except(${named})` : '');
      lines.push('');
      lines.push('    def to_h');
      lines.push('      hash = super');
      lines.push(`      entries = hash.delete(${rubySymbolLiteral(catchAll.name)}) || {}`);
      lines.push(`      ${entries}.merge(hash)`);
      lines.push('    end');
    }

    lines.push('  end');
    lines.push('end');

    // FR-1.4: write the per-model file only when in scope. Zeitwerk autoloads by
    // path, so there is no barrel to keep in sync; out-of-scope model files are
    // left untouched on disk.
    if (modelInScope) {
      files.push({
        path: `lib/workos/${dirFor(model.name)}/${file}.rb`,
        content: lines.join('\n'),
        integrateTarget: true,
        overwriteExisting: true,
      });
    }
  }

  return files;
}

/**
 * Produce a Ruby assignment line like `@foo = hash[:foo]` or the appropriate
 * nested-model construction for the field's type.
 */
function deserializeAssignment(
  rubyFieldName: string,
  rawKey: string,
  ref: TypeRef,
  required: boolean,
  enumNames: Set<string>,
  modelNames: Set<string>,
): string {
  const accessor = rubyHashAccessor('hash', rawKey);
  const expr = deserializeExpression(accessor, ref, required, enumNames, modelNames);
  return `@${rubyFieldName} = ${expr}`;
}

/**
 * The assignment that fills the catch-all map: every key of the payload that
 * no named field claims, as a String (the keys are data, not attribute
 * names), each value deserialized as the map's values are.
 */
function catchAllAssignment(
  rubyFieldName: string,
  mapType: TypeRef,
  namedFields: Field[],
  enumNames: Set<string>,
  modelNames: Set<string>,
): string {
  const valueType = (mapType as { valueType: TypeRef }).valueType;
  const entries =
    namedFields.length > 0 ? `hash.except(${namedFields.map((f) => rubySymbolLiteral(f.name)).join(', ')})` : 'hash';
  const valueExpr = deserializeExpression('value', valueType, true, enumNames, modelNames);
  if (valueExpr === 'value') return `@${rubyFieldName} = ${entries}.transform_keys(&:to_s)`;
  return `@${rubyFieldName} = ${entries}.to_h { |key, value| [key.to_s, ${valueExpr}] }`;
}

/** Build an expression that deserializes a TypeRef from the given accessor. */
function deserializeExpression(
  accessor: string,
  ref: TypeRef,
  required: boolean,
  enumNames: Set<string>,
  modelNames: Set<string>,
): string {
  void enumNames;
  // Unwrap nullable — nullable behaves like optional at the value level.
  if (ref.kind === 'nullable') {
    return deserializeExpression(accessor, ref.inner, false, enumNames, modelNames);
  }

  if (ref.kind === 'array') {
    const inner = ref.items;
    const itemDeser = deserializeExpression('item', inner, true, enumNames, modelNames);
    if (itemDeser === 'item') {
      return `(${accessor} || [])`;
    }
    return `(${accessor} || []).map { |item| ${itemDeser} }`;
  }

  if (ref.kind === 'map') {
    // A map keeps its values as they come. A map of a lossy discriminated
    // base is the exception: each value becomes the class of its variant.
    if (holdsVariantUnion(ref.valueType)) {
      const valueDeser = deserializeExpression('value', ref.valueType, true, enumNames, modelNames);
      if (valueDeser !== 'value') return `(${accessor} || {}).transform_values { |value| ${valueDeser} }`;
    }
    return `${accessor} || {}`;
  }

  if (ref.kind === 'model' && modelNames.has(ref.name)) {
    const cls = `WorkOS::${className(ref.name)}`;
    if (required) {
      return `${accessor} ? ${cls}.new(${accessor}) : nil`;
    }
    return `${accessor} ? ${cls}.new(${accessor}) : nil`;
  }

  if (ref.kind === 'enum' && enumNames.has(ref.name)) {
    return accessor; // enums are plain strings in Ruby (values match server)
  }

  if (ref.kind === 'union') {
    // Discriminated union: dispatch on the discriminator property to construct
    // the matching variant. Unknown values fall back to the raw hash so callers
    // can still introspect (rather than crashing on an unmapped discriminator).
    if (ref.discriminator && ref.discriminator.mapping) {
      // The class of a lossy base normalized its Hash, so it accepted String
      // keys and Symbol keys. The union that replaces the class reads the
      // discriminator through `normalize`, so it accepts the same input. A
      // union that the IR has (`ApiKey.owner`) keeps its direct read, so its
      // output stays the same.
      const normalize = isVariantUnion(ref) ? 'self.class.normalize' : undefined;
      const dispatcher = variantDispatch(accessor, ref, modelNames, discriminatorRead(accessor, ref, normalize));
      if (dispatcher) return `${accessor} ? ${dispatcher} : nil`;
    }
    // Non-discriminated union of models: pick the first variant as a best-
    // effort typed wrapper. Preserves the pre-discriminator behavior of
    // wrapping inline-variant unions whose owner used to be a single model.
    const firstModelVariant = ref.variants.find((v) => v.kind === 'model' && modelNames.has(v.name));
    if (firstModelVariant && firstModelVariant.kind === 'model') {
      const cls = `WorkOS::${className(firstModelVariant.name)}`;
      return `${accessor} ? ${cls}.new(${accessor}) : nil`;
    }
    return accessor;
  }

  if (ref.kind === 'literal') {
    return accessor;
  }

  // primitive
  return accessor;
}

/**
 * The Ruby expression that reads the discriminator of `union` from the Hash
 * `accessor`: `hash[:owner][:type]`.
 *
 * `normalize` is the name of the method that gives a Hash with Symbol keys
 * (`self.class.normalize` in a model). Give it when the Hash can have String
 * keys: an item of a page, or a Hash below one. Without it, the expression
 * reads the Symbol key only.
 */
export function discriminatorRead(accessor: string, union: UnionType, normalize?: string): string {
  if (!union.discriminator) throw new Error('discriminatorRead: the union has no discriminator');
  const hash = normalize ? `${normalize}(${accessor})` : accessor;
  return rubyHashAccessor(hash, union.discriminator.property);
}

/**
 * The Ruby `case` that makes the class of a variant of `union` from the Hash
 * `accessor`. `discriminator` is the expression that reads the value of the
 * discriminator (see {@link discriminatorRead}).
 *
 * The `case` has one branch for each entry of the mapping whose model has a
 * class. A value that the mapping does not have gives the Hash itself, so an
 * unknown variant does not raise.
 *
 * Returns undefined when `union` has no discriminator, or when no model of
 * the mapping has a class.
 */
export function variantDispatch(
  accessor: string,
  union: UnionType,
  modelNames: ReadonlySet<string>,
  discriminator: string,
): string | undefined {
  const entries = Object.entries(union.discriminator?.mapping ?? {}).filter(([, name]) => modelNames.has(name));
  if (entries.length === 0) return undefined;
  const branches = entries
    .map(([value, modelName]) => {
      const cls = `WorkOS::${className(modelName)}`;
      return `when "${rubyDoubleQuotedInner(value)}" then ${cls}.new(${accessor})`;
    })
    .join(' ');
  return `(case ${discriminator} ${branches} else ${accessor} end)`;
}

/** Escape a string for embedding in a Ruby double-quoted literal, neutralizing
 *  quote breakout (`\`, `"`) and interpolation (`#{`, `#@`, `#$`). */
export function rubyDoubleQuotedInner(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/#/g, '\\#');
}

/** Produce a Ruby symbol literal `:foo` or `:"weird#name"` for a raw field name. */
function rubySymbolLiteral(name: string): string {
  if (/^[a-z_][a-zA-Z0-9_]*$/.test(name)) {
    return `:${name}`;
  }
  // Non-simple identifier: quoted symbol literal.
  return `:"${rubyDoubleQuotedInner(name)}"`;
}

/** Produce a Ruby accessor expression `hash[:foo]` or `hash[:"weird#name"]` for a raw field name. */
function rubyHashAccessor(accessor: string, name: string): string {
  return `${accessor}[${rubySymbolLiteral(name)}]`;
}

/** Produce a Ruby hash key literal (e.g., `foo:` shorthand or `"foo#bar" =>`).
 *  Simple identifiers (including camelCase) use symbol shorthand; names with
 *  special characters fall back to string-key `=>` syntax. */
function rubyHashLiteralKey(name: string): string {
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    return `${name}:`;
  }
  return `"${rubyDoubleQuotedInner(name)}" =>`;
}

/** Build a recursive structural hash map for model deduplication. */
function buildRecursiveHashMap(models: Model[], enumNames: Set<string>): Map<string, string> {
  const modelByName = new Map(models.map((m) => [m.name, m]));
  const memo = new Map<string, string>();

  const hashTypeRef = (ref: TypeRef, visiting: Set<string>): string => {
    switch (ref.kind) {
      case 'primitive':
        return `P:${ref.type}${ref.format ?? ''}`;
      case 'array':
        return `A[${hashTypeRef(ref.items, visiting)}]`;
      case 'nullable':
        return `N[${hashTypeRef(ref.inner, visiting)}]`;
      case 'map':
        return `M[${hashTypeRef(ref.valueType, visiting)}]`;
      case 'literal':
        return `L:${String(ref.value)}`;
      case 'enum':
        return `E:${ref.name}`;
      case 'model': {
        if (visiting.has(ref.name)) return `R:${ref.name}`; // cycle
        return `Ref[${hashModel(ref.name, visiting)}]`;
      }
      case 'union':
        return `U[${ref.variants.map((v) => hashTypeRef(v, visiting)).join(',')}]`;
    }
    return 'unknown';
  };

  const hashField = (f: Field, visiting: Set<string>, catchAllMark: (field: Field) => string): string => {
    return `${f.name}:${f.required ? 'R' : 'O'}:${hashTypeRef(f.type, visiting)}${catchAllMark(f)}`;
  };

  const hashModel = (name: string, visiting: Set<string>): string => {
    if (memo.has(name)) return memo.get(name)!;
    const m = modelByName.get(name);
    if (!m) return `?:${name}`;
    visiting.add(name);
    const fieldsSorted = [...m.fields].sort((a, b) => a.name.localeCompare(b.name));
    const catchAllMark = catchAllHashMark(m);
    const h = fieldsSorted.map((f) => hashField(f, visiting, catchAllMark)).join('|');
    visiting.delete(name);
    memo.set(name, h);
    return h;
  };

  void enumNames;
  void walkTypeRef;
  const out = new Map<string, string>();
  for (const m of models) {
    out.set(m.name, hashModel(m.name, new Set()));
  }
  return out;
}
