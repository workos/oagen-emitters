import type { Model, Field, EmitterContext, GeneratedFile } from '@workos/oagen';
import { isModelInScope } from '../shared/resolved-ops.js';
import { baselineConstructorParams, preserveConstructorOrder } from '../shared/baseline-constructor.js';
import {
  typeName,
  fileName,
  propertyName,
  mainSourcePath,
  subPackage,
  deprecatedAnnotation,
  ktStringLiteral,
  toCamelCase,
} from './naming.js';
import { fieldKotlinType, implicitImportsFor, mapTypeRef } from './type-map.js';
import { resolveTypeImports, renderImportBlock } from './imports.js';
import { renderDocComment } from './doc-comments.js';
import { dedupedCatchAllField } from '../shared/model-utils.js';

/**
 * Generate one `@Serializable data class` file per IR model.
 *
 * Each class gets: a KDoc block, primary-constructor `val` properties (camelCase,
 * required first then nullable-with-`= null`), and an explicit `@SerialName` per
 * property mapping it to its wire key. A class that the api-surface baseline
 * states the constructor of keeps that constructor's order (see `renderModel`).
 *
 * A model with a catch-all map (`modelCatchAll`) names its own serializer
 * instead. kotlinx.serialization has no annotation that reads the keys that
 * no property claims (see `renderCatchAllModel`).
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  for (const model of models) {
    // Scoped (`--services`) runs leave out-of-scope model files untouched on disk.
    if (!isModelInScope(model.name, ctx)) continue;
    files.push({
      path: mainSourcePath(ctx, 'models', fileName(model.name)),
      content: renderModel(model, ctx),
    });
  }
  return files;
}

interface RenderedField {
  prop: string;
  type: string;
  optional: boolean;
  field: Field;
}

function renderedField(field: Field): RenderedField {
  const prop = propertyName(field.domainName ?? field.name);
  const type = fieldKotlinType(field.type, field.required);
  return { prop, type, optional: type.endsWith('?'), field };
}

/**
 * The catch-all map field that the data class of `model` holds
 * (`dedupedCatchAllField`), or undefined. The class keeps the first field of
 * each property name. Thus a named field that has the property name of the
 * map leaves the class with no catch-all property. The fixtures and the tests
 * use this function too, so they agree with the class.
 */
export function modelCatchAll(model: Pick<Model, 'fields'>): Field | undefined {
  return dedupedCatchAllField(model, modelFieldPropertyName);
}

/**
 * The wire keys of the named properties that the data class of `model` has
 * beside its catch-all map: the `namedKeys` of its serializer (see
 * `renderCatchAllModel`). The class keeps the first field of each property
 * name. The result is empty when the class has no catch-all map, or is only
 * the map. The test emitter uses it.
 */
export function modelNamedWireKeys(model: Pick<Model, 'fields'>): string[] {
  const catchAll = modelCatchAll(model);
  if (!catchAll) return [];
  const seenProps = new Set<string>();
  const keys: string[] = [];
  for (const field of model.fields) {
    const prop = modelFieldPropertyName(field);
    if (seenProps.has(prop)) continue;
    seenProps.add(prop);
    if (field !== catchAll) keys.push(field.name);
  }
  return keys;
}

function renderModel(model: Model, ctx: EmitterContext): string {
  const name = typeName(model.name);
  const pkg = subPackage(ctx, 'models');

  // Deduplicate by Kotlin property name: flattening discriminated-union variants
  // can repeat a field (same property from multiple variants), which would
  // declare the same constructor parameter twice.
  const seenProps = new Set<string>();
  const fields = model.fields.map(renderedField).filter((f) => {
    if (seenProps.has(f.prop)) return false;
    seenProps.add(f.prop);
    return true;
  });

  const catchAll = fields.find((f) => f.field === modelCatchAll(model));
  if (catchAll) return renderCatchAllModel(model, fields, catchAll, ctx);

  const imports = new Set<string>(['kotlinx.serialization.Serializable']);
  if (fields.length > 0) imports.add('kotlinx.serialization.SerialName');
  for (const f of fields) {
    for (const imp of implicitImportsFor(f.type)) imports.add(imp);
  }
  for (const imp of resolveTypeImports(
    ctx,
    fields.map((f) => f.type),
  )) {
    imports.add(imp);
  }

  const lines: string[] = [];
  lines.push(`package ${pkg}`);
  lines.push('');
  const importLines = renderImportBlock(imports, pkg);
  if (importLines.length > 0) {
    lines.push(...importLines);
    lines.push('');
  }

  lines.push(...renderDocComment(model.description, ''));

  // A Kotlin `data class` requires at least one constructor parameter, so a
  // field-less model degrades to a plain class.
  if (fields.length === 0) {
    lines.push('@Serializable');
    lines.push(`public class ${name}`);
    return lines.join('\n');
  }

  const ordered = constructorOrder(fields, name, ctx);

  lines.push('@Serializable');
  lines.push(`public data class ${name}(`);
  for (const f of ordered) {
    lines.push(...renderDocComment(f.field.description, '    '));
    if (f.field.deprecated) lines.push(`    ${deprecatedAnnotation(f.field.description, 'field')}`);
    lines.push(`    @SerialName(${ktStringLiteral(f.field.name)})`);
    const suffix = f.optional ? ' = null' : '';
    lines.push(`    public val ${f.prop}: ${f.type}${suffix},`);
  }
  lines.push(')');
  return lines.join('\n');
}

/**
 * Render a model that holds a catch-all map: the `additionalProperties` field
 * that oagen puts last. The map is not a wire key. On the wire, its entries
 * are the keys that no named property claims.
 *
 * The plugin serializer cannot read or write that shape, and
 * `@KeepGeneratedSerializer` is an experimental API. Thus the class names its
 * own serializer (`@Serializable(with = …)`), which uses stable API only:
 *
 * - A model that is only the map gives the work to the map serializer. Its
 *   descriptor is a class descriptor with the name of the model and no
 *   elements. The descriptor of the map itself has no end when the values of
 *   the map are the model.
 * - A model that has named properties too keeps them in a private
 *   `NamedFields` class. The plugin serializes that class as it does each
 *   other model. The serializer divides the JSON object by the wire keys of
 *   that class: the named keys go to `NamedFields`, and each other key goes
 *   to the map. It writes the named properties first, then the entries. It
 *   does not write an entry that has the wire key of a named property. This
 *   is true when the property has a value and when it is null: a null
 *   property is not on the wire, and the entry must not take its key. A read
 *   of such a key gives the named property, not the entry.
 *
 * The map serializer is `lazy` in the two shapes. A map with values that lead
 * back to the model needs the serializer of the model, and that serializer is
 * the object that holds the map serializer.
 *
 * The public constructor is that of a plain model: the same properties, with
 * the same names, types and defaults.
 */
/**
 * The properties of a data class in the order of its constructor parameters.
 *
 * Required properties come first, then nullable ones (which get `= null`), so
 * callers can omit optionals and rely on named arguments.
 *
 * When the api-surface baseline states the constructor of the class, the
 * properties that it has keep their order, and each newer property comes
 * after them. A positional call that compiles against the shipped class then
 * keeps its meaning. Kotlin accepts a parameter without a default after a
 * parameter with one, so a new required property is the last group: an old
 * positional call does not compile.
 */
function constructorOrder(fields: RenderedField[], name: string, ctx: EmitterContext): RenderedField[] {
  const schemaOrder = [...fields].sort((a, b) => Number(a.optional) - Number(b.optional));
  return preserveConstructorOrder(schemaOrder, baselineConstructorParams(ctx, name), {
    name: (f) => f.prop.replace(/`/g, ''),
    hasDefault: (f) => f.optional,
    defaultsLast: false,
  }).fields;
}

function renderCatchAllModel(
  model: Model,
  fields: RenderedField[],
  catchAll: RenderedField,
  ctx: EmitterContext,
): string {
  const name = typeName(model.name);
  const pkg = subPackage(ctx, 'models');
  const named = fields.filter((f) => f !== catchAll);
  // The serializer does not hold a null map. It writes a null property as no
  // entries, and a read always gives a map.
  const mapType = mapTypeRef(catchAll.field.type);
  const entriesOf = (owner: string): string =>
    catchAll.optional ? `${owner}.${catchAll.prop}.orEmpty()` : `${owner}.${catchAll.prop}`;

  const imports = new Set<string>([
    'kotlinx.serialization.KSerializer',
    'kotlinx.serialization.Serializable',
    'kotlinx.serialization.descriptors.SerialDescriptor',
    'kotlinx.serialization.encoding.Decoder',
    'kotlinx.serialization.encoding.Encoder',
    'kotlinx.serialization.serializer',
  ]);
  if (named.length === 0) imports.add('kotlinx.serialization.descriptors.buildClassSerialDescriptor');
  if (named.length > 0) {
    for (const imp of [
      'kotlinx.serialization.SerialName',
      'kotlinx.serialization.SerializationException',
      'kotlinx.serialization.json.JsonDecoder',
      'kotlinx.serialization.json.JsonEncoder',
      'kotlinx.serialization.json.JsonObject',
      'kotlinx.serialization.json.jsonObject',
    ]) {
      imports.add(imp);
    }
  }
  for (const f of fields) {
    for (const imp of implicitImportsFor(f.type)) imports.add(imp);
  }
  for (const imp of resolveTypeImports(
    ctx,
    fields.map((f) => f.type),
  )) {
    imports.add(imp);
  }

  const lines: string[] = [];
  lines.push(`package ${pkg}`);
  lines.push('');
  lines.push(...renderImportBlock(imports, pkg));
  lines.push('');
  lines.push(...renderDocComment(model.description, ''));

  // The catch-all map is a constructor parameter too, so it is in the order.
  const ordered = constructorOrder(fields, name, ctx);
  lines.push(`@Serializable(with = ${name}.Serializer::class)`);
  lines.push(`public data class ${name}(`);
  for (const f of ordered) {
    lines.push(...renderDocComment(f.field.description, '    '));
    if (f.field.deprecated) lines.push(`    ${deprecatedAnnotation(f.field.description, 'field')}`);
    lines.push(`    public val ${f.prop}: ${f.type}${f.optional ? ' = null' : ''},`);
  }
  lines.push(') {');

  // The serial name of a plugin serializer is the qualified name of the class.
  // The serializers below use the same name, so an error message names the model.
  const serialName = ktStringLiteral(`${pkg}.${name}`);
  const entriesSerializer = [
    '        private val entries by lazy {',
    `            serializer<${mapType}>()`,
    '        }',
  ];

  if (named.length === 0) {
    lines.push(`    internal object Serializer : KSerializer<${name}> {`);
    lines.push(...entriesSerializer);
    lines.push('');
    lines.push('        override val descriptor: SerialDescriptor =');
    lines.push(`            buildClassSerialDescriptor(${serialName})`);
    lines.push('');
    lines.push(`        override fun deserialize(decoder: Decoder): ${name} {`);
    lines.push('            val map = decoder.decodeSerializableValue(entries)');
    lines.push(`            return ${name}(${catchAll.prop} = map)`);
    lines.push('        }');
    lines.push('');
    lines.push('        override fun serialize(');
    lines.push('            encoder: Encoder,');
    lines.push(`            value: ${name},`);
    lines.push('        ) {');
    lines.push(`            encoder.encodeSerializableValue(entries, ${entriesOf('value')})`);
    lines.push('        }');
    lines.push('    }');
    lines.push('}');
    return lines.join('\n');
  }

  const orderedNamed = ordered.filter((f) => f !== catchAll);
  lines.push('    @Serializable');
  lines.push(`    @SerialName(${serialName})`);
  lines.push('    private class NamedFields(');
  for (const f of orderedNamed) {
    lines.push(`        @SerialName(${ktStringLiteral(f.field.name)})`);
    lines.push(`        val ${f.prop}: ${f.type}${f.optional ? ' = null' : ''},`);
  }
  lines.push('    )');
  lines.push('');
  // The serializer reads each property of the model, deprecated or not.
  if (named.some((f) => f.field.deprecated)) lines.push('    @Suppress("DEPRECATION")');
  lines.push(`    internal object Serializer : KSerializer<${name}> {`);
  lines.push('        private val namedKeys =');
  lines.push('            setOf(');
  for (const f of orderedNamed) lines.push(`                ${ktStringLiteral(f.field.name)},`);
  lines.push('            )');
  lines.push(...entriesSerializer);
  lines.push('');
  lines.push('        override val descriptor: SerialDescriptor = NamedFields.serializer().descriptor');
  lines.push('');
  lines.push(`        override fun deserialize(decoder: Decoder): ${name} {`);
  lines.push('            val input =');
  lines.push('                decoder as? JsonDecoder');
  // The message does not name the model. `SerialDescriptor.serialName` is an
  // experimental API, and a long model name can exceed the ktlint line limit.
  lines.push('                    ?: throw SerializationException("This model is read from JSON only")');
  lines.push('            val fields = input.decodeJsonElement().jsonObject');
  lines.push('            val named =');
  lines.push('                input.json.decodeFromJsonElement(');
  lines.push('                    NamedFields.serializer(),');
  lines.push('                    JsonObject(fields.filterKeys { it in namedKeys }),');
  lines.push('                )');
  lines.push('            val rest = JsonObject(fields.filterKeys { it !in namedKeys })');
  lines.push(`            return ${name}(`);
  for (const f of orderedNamed) lines.push(`                ${f.prop} = named.${f.prop},`);
  lines.push(`                ${catchAll.prop} = input.json.decodeFromJsonElement(entries, rest),`);
  lines.push('            )');
  lines.push('        }');
  lines.push('');
  lines.push('        override fun serialize(');
  lines.push('            encoder: Encoder,');
  lines.push(`            value: ${name},`);
  lines.push('        ) {');
  lines.push('            val output =');
  lines.push('                encoder as? JsonEncoder');
  lines.push('                    ?: throw SerializationException("This model is written to JSON only")');
  lines.push('            val named =');
  lines.push('                NamedFields(');
  for (const f of orderedNamed) lines.push(`                    ${f.prop} = value.${f.prop},`);
  lines.push('                )');
  lines.push('            val fields = output.json.encodeToJsonElement(NamedFields.serializer(), named).jsonObject');
  lines.push(`            val rest = output.json.encodeToJsonElement(entries, ${entriesOf('value')}).jsonObject`);
  lines.push('            // A named property owns its key. Do not write an entry that has that key.');
  lines.push('            output.encodeJsonElement(JsonObject(fields + rest.filterKeys { it !in namedKeys }))');
  lines.push('        }');
  lines.push('    }');
  lines.push('}');
  return lines.join('\n');
}

/** The Kotlin property name a model field is exposed under (used by tests.ts). */
export function modelFieldPropertyName(field: Field): string {
  return propertyName(field.domainName ?? field.name);
}

/** The plain (unescaped) camelCase form of a field's property name. */
export function modelFieldPlainName(field: Field): string {
  return toCamelCase(field.domainName ?? field.name);
}
