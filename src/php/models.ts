import { phpStringLiteral } from './strings.js';
import type { Model, TypeRef, EmitterContext, GeneratedFile } from '@workos/oagen';
import { mapTypeRef, mapTypeRefForPHPDoc } from './type-map.js';
import { className, enumClassName, domainFieldName } from './naming.js';
import { phpDocComment } from './utils.js';
import { dateTimeWireExpr } from './runtime.js';

// Import and re-export shared model detection utilities
import {
  isListMetadataModel,
  isListWrapperModel,
  collectNonPaginatedResponseModelNames,
  collectReferencedListMetadataModels,
  catchAllField,
} from '../shared/model-utils.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import { baselineConstructorParams, preserveConstructorOrder } from '../shared/baseline-constructor.js';
export { isListMetadataModel, isListWrapperModel };

/**
 * Generate PHP model files from IR models.
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  if (models.length === 0) return [];

  const files: GeneratedFile[] = [];

  // Emit shared JsonSerializableTrait once
  files.push({
    path: 'lib/Resource/JsonSerializableTrait.php',
    content: [
      `namespace ${ctx.namespacePascal}\\Resource;`,
      '',
      'trait JsonSerializableTrait',
      '{',
      '    public function jsonSerialize(): array|\\stdClass',
      '    {',
      '        $data = $this->toArray();',
      '        // json_encode writes a list (`[]` or sequential int keys) as a JSON array; the API expects an object.',
      '        return array_is_list($data) ? (object) $data : $data;',
      '    }',
      '}',
    ].join('\n'),
    overwriteExisting: true,
  });

  // Wrappers referenced as a non-paginated response (e.g. `VersionListResponse`
  // for `GET /vault/v1/kv/{id}/versions`) must still be emitted — the resource
  // code references them by name and the pagination iterator doesn't unwrap them.
  const nonPaginatedRefs = collectNonPaginatedResponseModelNames(ctx.spec.services);
  const listMetadataNeeded = collectReferencedListMetadataModels(models, nonPaginatedRefs);

  for (const model of models) {
    if (isListMetadataModel(model) && !listMetadataNeeded.has(model.name)) continue;
    if (isListWrapperModel(model) && !nonPaginatedRefs.has(model.name)) continue;
    const name = className(model.name);
    const lines: string[] = [];

    // No <?php here — the file header from fileHeader() provides it
    lines.push(`namespace ${ctx.namespacePascal}\\Resource;`);
    lines.push('');
    if (model.description) {
      lines.push(...phpDocComment(model.description, 0));
    }
    lines.push(`readonly class ${name} implements \\JsonSerializable`);
    lines.push('{');
    lines.push('    use JsonSerializableTrait;');
    lines.push('');

    const requiredFields = model.fields.filter((f) => f.required);
    const optionalFields = model.fields.filter((f) => !f.required);
    // Deduplicate fields that map to the same PHP name
    const seenNames = new Set<string>();
    const allFields = [...requiredFields, ...optionalFields].filter((f) => {
      // DOMAIN identifier: the PHP property name (honors a `domainName` override).
      const phpName = domainFieldName(f);
      if (seenNames.has(phpName)) return false;
      seenNames.add(phpName);
      return true;
    });
    // The catch-all `additionalProperties` map (oagen pushes it last) is no
    // wire key: it holds every entry no named field claims. It stays a
    // constructor property, read from and written to the top level of the
    // payload beside the named fields.
    const catchAllCandidate = catchAllField(model);
    const catchAll = catchAllCandidate && allFields.includes(catchAllCandidate) ? catchAllCandidate : undefined;
    const namedFields = allFields.filter((f) => f !== catchAll);
    const catchAllCodec = catchAll ? catchAllValueCodec(catchAll.type, ctx.namespacePascal) : undefined;
    // The wire keys of the named fields, as the keys of a PHP array constant:
    // what `array_diff_key` takes out of the payload to leave the entries.
    const namedKeys = 'self::NAMED_KEYS';
    if (catchAll && namedFields.length > 0) {
      const keys = namedFields.map((f) => `${phpStringLiteral(f.name)} => true`).join(', ');
      lines.push(
        `    /** The wire keys of the named fields. Every other key is an entry of the ${domainFieldName(catchAll)} property. */`,
      );
      lines.push(`    private const NAMED_KEYS = [${keys}];`);
      lines.push('');
    }

    // The PHP extractor writes the promoted properties of a class in
    // constructor order, so the api-surface baseline states the constructor
    // that the SDK shipped. The parameters that it has keep their order, and
    // each newer parameter comes after them: a positional call that works
    // against the shipped class then keeps its meaning. PHP deprecates a
    // required parameter after an optional one, so the required group stays
    // first. A parameter that was required and that the schema now lets a
    // caller omit stays in its slot, without a default while a required
    // parameter follows it.
    const constructor = preserveConstructorOrder(
      allFields,
      baselineConstructorParams(ctx, name, { fieldsAreParameters: true }),
      { name: domainFieldName, hasDefault: (f) => !f.required, defaultsLast: true },
    );

    // Constructor with promoted properties
    lines.push('    public function __construct(');
    for (let i = 0; i < constructor.fields.length; i++) {
      const field = constructor.fields[i];
      // DOMAIN identifier: the promoted constructor property name.
      const phpName = domainFieldName(field);
      const phpType = mapTypeRef(field.type);
      const isOptional = !field.required;
      const comma = i < constructor.fields.length - 1 ? ',' : ',';

      const varDocType = mapTypeRefForPHPDoc(field.type);
      const varNullSuffix = isOptional && !varDocType.endsWith('|null') ? '|null' : '';
      const varAnnotation = needsVarAnnotation(field.type) ? `@var ${varDocType}${varNullSuffix}` : null;
      if (field.description || field.deprecated || varAnnotation) {
        const parts: string[] = [];
        if (field.description) parts.push(field.description);
        if (varAnnotation) parts.push(varAnnotation);
        if (field.deprecated) parts.push('@deprecated');
        lines.push(...phpDocComment(parts.join('\n'), 8));
      }

      if (isOptional) {
        const nullableType = phpType.startsWith('?') ? phpType : `?${phpType}`;
        const defaultValue = constructor.withoutDefault.has(field) ? '' : ' = null';
        lines.push(`        public ${nullableType} $${phpName}${defaultValue}${comma}`);
      } else {
        lines.push(`        public ${phpType} $${phpName}${comma}`);
      }
    }
    lines.push('    ) {');
    lines.push('    }');

    // fromArray factory method
    lines.push('');
    lines.push(`    public static function fromArray(array $data): self`);
    lines.push('    {');
    lines.push(`        return new self(`);
    for (let i = 0; i < allFields.length; i++) {
      const field = allFields[i];
      // DOMAIN identifier: the named constructor argument (PHP property).
      const phpName = domainFieldName(field);
      // WIRE key: the JSON key read from `$data[...]` (stays `field.name`).
      const wireName = field.name;
      const comma = i < allFields.length - 1 ? ',' : ',';
      if (field === catchAll) {
        // Every key no named field claims, each value read as the map's
        // values are.
        const entries = namedFields.length > 0 ? `array_diff_key($data, ${namedKeys})` : '$data';
        lines.push(`            ${phpName}: ${mapEntries(entries, catchAllCodec!.read, '            ')}${comma}`);
        continue;
      }
      const accessor = generateFromArrayAccessor(field.type, wireName, field.required);

      lines.push(`            ${phpName}: ${accessor}${comma}`);
    }
    lines.push('        );');
    lines.push('    }');

    // toArray method
    lines.push('');
    lines.push('    public function toArray(): array');
    lines.push('    {');
    const entry = (field: (typeof allFields)[number]): string => {
      // DOMAIN identifier: the `$this->...` property being serialized.
      const phpName = domainFieldName(field);
      // WIRE key: the JSON key emitted into the array (stays `field.name`).
      const wireName = field.name;
      const serialized = generateToArrayValue(field.type, `$this->${phpName}`, !field.required, ctx.namespacePascal);
      return `            ${phpStringLiteral(wireName)} => ${serialized},`;
    };
    const kept = namedFields.filter((f) => !isOmittedWhenNull(f));
    const omittable = namedFields.filter(isOmittedWhenNull);
    // The catch-all entries go at the top level, after the named fields. A
    // named key is taken out of them, as `fromArray` does, so an entry never
    // writes the key of a named field. `+` keeps the keys of the left side.
    let entries = '';
    if (catchAll) {
      const property = `$this->${domainFieldName(catchAll)} ?? []`;
      const source = namedFields.length > 0 ? `array_diff_key(${property}, ${namedKeys})` : property;
      entries = mapEntries(source, catchAllCodec!.write, '        ');
    }
    if (catchAll && namedFields.length === 0) {
      lines.push(`        return ${entries};`);
    } else {
      const tail = catchAll ? ` + ${entries};` : ';';
      if (kept.length > 0 || omittable.length === 0) {
        lines.push('        return [');
        for (const field of kept) lines.push(entry(field));
      }
      if (omittable.length === 0) {
        lines.push(`        ]${tail}`);
      } else {
        // `+` keeps keys as written; spreading would renumber integer-like keys.
        lines.push(kept.length > 0 ? '        ] + array_filter([' : '        return array_filter([');
        for (const field of omittable) lines.push(entry(field));
        lines.push(`        ], fn ($v) => $v !== null)${tail}`);
      }
    }
    lines.push('    }');

    lines.push('}');

    // FR-1.4: write the per-model FILE only when in scope. PHP uses PSR-4
    // (one class per file under lib/Resource/, no barrel/index), so an
    // out-of-scope model is simply left untouched on disk and stays loadable.
    if (isModelInScope(model.name, ctx)) {
      files.push({
        path: `lib/Resource/${name}.php`,
        content: lines.join('\n'),
        overwriteExisting: true,
      });
    }
  }

  return files;
}

/**
 * How one value of the catch-all map crosses the wire: `read` turns the wire
 * value `$value` into the property's value inside `fromArray`, `write` turns
 * the property's value `$value` back inside `toArray`. Each is `null` when the
 * value crosses as it is. A nullable value keeps `null` both ways. A value
 * the reader leaves as it is (an array of scalars, a nested map, a union with
 * no dispatch) is written back as it is, so the two directions stay
 * symmetric and `toArray` never calls `jsonSerialize()` on a plain array.
 */
function catchAllValueCodec(mapType: TypeRef, namespace: string): { read: string | null; write: string | null } {
  const valueType = (mapType as { valueType: TypeRef }).valueType;
  const nullable = valueType.kind === 'nullable';
  const read = generateFromArrayValue(valueType, '$value');
  if (read === '$value') return { read: null, write: null };
  return {
    read: nullable ? `$value !== null ? ${read} : null` : read,
    write: generateToArrayValue(valueType, '$value', nullable, namespace),
  };
}

/**
 * The PHP expression for the entries `source` holds, each value passed through
 * `valueExpr` (an expression over `$value`), or `source` itself when the values
 * cross as they are. `array_map` over one array keeps its keys. `indent` is
 * the indent of the line the expression starts on.
 */
function mapEntries(source: string, valueExpr: string | null, indent: string): string {
  if (valueExpr === null) return source;
  return [`array_map(`, `${indent}    fn ($value) => ${valueExpr},`, `${indent}    ${source},`, `${indent})`].join(
    '\n',
  );
}

/**
 * Resolve a degenerate union to a single TypeRef when possible.
 * - allOf: PHP collapses to the first variant (mirrors `mapTypeRef`).
 * - oneOf/anyOf where every variant has the same generated PHP type: collapse
 *   to that variant (e.g. discriminated unions whose branches the IR pinned to
 *   one model name).
 * Returns null when the union is genuinely polymorphic.
 */
function resolveDegenerateUnion(ref: TypeRef): TypeRef | null {
  if (ref.kind !== 'union') return null;
  if (ref.compositionKind === 'allOf') return ref.variants[0] ?? null;
  if (ref.variants.length === 0) return null;
  const signature = (v: TypeRef): string => {
    if (v.kind === 'model') return `model:${v.name}`;
    if (v.kind === 'enum') return `enum:${v.name}`;
    return `kind:${v.kind}`;
  };
  const first = ref.variants[0];
  const firstSig = signature(first);
  for (const v of ref.variants) {
    if (signature(v) !== firstSig) return null;
  }
  return first;
}

/**
 * Generate the fromArray accessor expression for a field.
 */
function generateFromArrayAccessor(ref: TypeRef, wireName: string, required: boolean): string {
  // For nullable types, always guard with isset() regardless of required flag
  const isNullable = ref.kind === 'nullable';
  if (!required || isNullable) {
    const innerRef = isNullable ? ref.inner : ref;
    const inner = generateFromArrayValue(innerRef, `$data[${phpStringLiteral(wireName)}]`);
    if (isComplexType(innerRef)) {
      return `isset($data[${phpStringLiteral(wireName)}]) ? ${inner} : null`;
    }
    if (isNullable) {
      return `$data[${phpStringLiteral(wireName)}] ?? null`;
    }
    return `$data[${phpStringLiteral(wireName)}] ?? null`;
  }
  // Literal fields have a statically known value; use ?? with a default
  // so deserialization is resilient when the API omits the key.
  if (ref.kind === 'literal') {
    return `$data[${phpStringLiteral(wireName)}] ?? ${phpLiteralDefault(ref.value)}`;
  }
  // Required field: access directly
  return generateFromArrayValue(ref, `$data[${phpStringLiteral(wireName)}]`);
}

/**
 * Generate the fromArray value expression for a type.
 */
function generateFromArrayValue(ref: TypeRef, accessor: string): string {
  switch (ref.kind) {
    case 'primitive':
      if (ref.format === 'date-time') {
        // Always access directly — nullable fields are already guarded by isset() in
        // generateFromArrayAccessor(). Required fields should error if missing.
        return `new \\DateTimeImmutable(${accessor})`;
      }
      return accessor;
    case 'model': {
      const name = className(ref.name);
      return `${name}::fromArray(${accessor})`;
    }
    case 'enum': {
      const name = enumClassName(ref.name);
      return `${name}::from(${accessor})`;
    }
    case 'array':
      if (ref.items.kind === 'model') {
        const itemName = className(ref.items.name);
        return `array_map(fn ($item) => ${itemName}::fromArray($item), ${accessor})`;
      }
      if (ref.items.kind === 'enum') {
        const itemName = enumClassName(ref.items.name);
        return `array_map(fn ($item) => ${itemName}::from($item), ${accessor})`;
      }
      if (ref.items.kind === 'primitive' && ref.items.format === 'date-time') {
        return `array_map(fn ($item) => new \\DateTimeImmutable($item), ${accessor})`;
      }
      return accessor;
    case 'nullable':
      return generateFromArrayValue(ref.inner, accessor);
    case 'union': {
      // Discriminated union: dispatch via match() on the discriminator
      // property to call the matching variant's fromArray. An unknown
      // discriminator value would otherwise assign a raw array to a typed
      // property and crash later with a confusing TypeError, so throw
      // immediately with the offending value.
      if (ref.discriminator && ref.discriminator.mapping) {
        const entries = Object.entries(ref.discriminator.mapping);
        if (entries.length > 0) {
          const arms = entries
            .map(
              ([value, modelName]) => `${phpStringLiteral(value)} => ${className(modelName)}::fromArray(${accessor})`,
            )
            .join(', ');
          const discProp = ref.discriminator.property;
          const throwArm = `default => throw new \\UnexpectedValueException(sprintf(${phpStringLiteral(`Unknown ${discProp}: %s`)}, json_encode(${accessor}[${phpStringLiteral(discProp)}] ?? null)))`;
          return `match (${accessor}[${phpStringLiteral(discProp)}] ?? null) { ${arms}, ${throwArm} }`;
        }
      }
      const resolved = resolveDegenerateUnion(ref);
      if (resolved) return generateFromArrayValue(resolved, accessor);
      return accessor;
    }
    case 'map':
      return accessor;
    case 'literal':
      return accessor;
  }
}

/** Convert a LiteralType value to a PHP default expression for use with ??. */
function phpLiteralDefault(value: string | number | boolean | null): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return phpStringLiteral(value);
  return String(value);
}

/**
 * Check if a TypeRef needs special handling (not a simple key access).
 */
function isComplexType(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'primitive':
      return ref.format === 'date-time';
    case 'model':
    case 'enum':
      return true;
    case 'array':
      return isComplexType(ref.items);
    case 'nullable':
      return isComplexType(ref.inner);
    case 'union': {
      const resolved = resolveDegenerateUnion(ref);
      return resolved ? isComplexType(resolved) : false;
    }
    default:
      return false;
  }
}

/**
 * An optional field whose type has no `null` on the wire is left out of
 * `toArray()` when unset, as the Python emitter's to_dict does; sending `null`
 * for it is a schema violation the API can reject. Required fields and fields
 * that accept null are always written, so an explicit null still reaches the API.
 * A model left with no written field encodes as `{}` through jsonSerialize().
 */
function isOmittedWhenNull(field: { required: boolean; type: TypeRef }): boolean {
  return !field.required && !acceptsNull(field.type);
}

/**
 * True when `null` is a value the type admits on the wire. Nullability can sit
 * inside a union (`anyOf: [string, string | null]`) or be a `null` literal, not
 * only on a top-level `nullable` wrapper. `unknown` admits anything, null included.
 */
function acceptsNull(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'nullable':
      return true;
    case 'literal':
      return ref.value === null;
    case 'union':
      return ref.variants.some(acceptsNull);
    case 'primitive':
      return ref.type === 'unknown';
    default:
      return false;
  }
}

/**
 * Generate the toArray serialization expression for a field value.
 */
function generateToArrayValue(ref: TypeRef, accessor: string, nullable = false, namespace = 'WorkOS'): string {
  const ns = nullable ? '?' : '';
  switch (ref.kind) {
    case 'primitive':
      if (ref.format === 'date-time') {
        // The helper passes `null` through, so a nullable field needs no guard.
        return dateTimeWireExpr(namespace, accessor);
      }
      return accessor;
    case 'model':
      // jsonSerialize(), not toArray(): a nested model with nothing written must still encode as `{}`.
      return `${accessor}${ns}->jsonSerialize()`;
    case 'enum':
      return nullable ? `${accessor}?->value` : `${accessor}->value`;
    case 'array':
      if (ref.items.kind === 'model') {
        return nullable
          ? `${accessor} !== null ? array_map(fn ($item) => $item->jsonSerialize(), ${accessor}) : null`
          : `array_map(fn ($item) => $item->jsonSerialize(), ${accessor})`;
      }
      if (ref.items.kind === 'enum') {
        return nullable
          ? `${accessor} !== null ? array_map(fn ($item) => $item->value, ${accessor}) : null`
          : `array_map(fn ($item) => $item->value, ${accessor})`;
      }
      if (ref.items.kind === 'primitive' && ref.items.format === 'date-time') {
        const item = dateTimeWireExpr(namespace, '$item');
        return nullable
          ? `${accessor} !== null ? array_map(fn ($item) => ${item}, ${accessor}) : null`
          : `array_map(fn ($item) => ${item}, ${accessor})`;
      }
      return accessor;
    case 'nullable':
      return generateToArrayValue(ref.inner, accessor, true, namespace);
    case 'map':
      return accessor;
    case 'union': {
      const resolved = resolveDegenerateUnion(ref);
      if (resolved) return generateToArrayValue(resolved, accessor, nullable, namespace);
      // Polymorphic union of model variants: PHP dispatches to the concrete
      // instance's jsonSerialize() at runtime, so a single call serializes
      // any branch correctly without a match here.
      if (ref.variants.every((v) => v.kind === 'model')) {
        return `${accessor}${ns}->jsonSerialize()`;
      }
      // Heterogeneous unions involving models or enums have no uniform
      // serialization strategy (->toArray() vs ->value vs raw scalar), so fail
      // at codegen time rather than silently emitting a raw object that breaks
      // the toArray contract. Pure scalar unions (e.g. string|int) fall
      // through to the bare accessor below — that is correct.
      if (ref.variants.some((v) => v.kind === 'model' || v.kind === 'enum')) {
        const summary = ref.variants
          .map((v) => (v.kind === 'model' ? `model:${v.name}` : v.kind === 'enum' ? `enum:${v.name}` : v.kind))
          .join(' | ');
        throw new Error(
          `[php emitter] Cannot generate toArray for heterogeneous union: ${summary}. ` +
            `Unions must be all-model or all-scalar; mixed and all-enum unions are not yet supported.`,
        );
      }
      return accessor;
    }
    case 'literal':
      return accessor;
  }
}

/**
 * Check if a TypeRef needs a @var PHPDoc annotation because the PHP type hint
 * loses information (e.g., `array` vs `array<ConnectionDomain>`).
 */
function needsVarAnnotation(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'array':
    case 'map':
      return true;
    case 'nullable':
      return needsVarAnnotation(ref.inner);
    default:
      return false;
  }
}
