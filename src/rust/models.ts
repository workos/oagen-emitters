import type { Model, EmitterContext, GeneratedFile, Field, TypeRef } from '@workos/oagen';
import { typeName, domainFieldName, moduleName } from './naming.js';
import { mapTypeRef, makeOptional, UnionRegistry, variantModelName } from './type-map.js';
import { applySecretRedaction } from './secret.js';
import { deprecatedAttr, docCommentLines } from './doc-comments.js';
import { isModelInScope, fileExistsAfterRun, priorManifestBasenames } from '../shared/resolved-ops.js';
import { catchAllField } from '../shared/model-utils.js';

const HEADER_PLACEHOLDER = ''; // engine prepends fileHeader()

const UNIONS_MODULE = '_unions';

/**
 * Generate one Rust source file per model under `src/models/`, plus a
 * `src/models/mod.rs` barrel that re-exports each module. Inline IR unions
 * encountered in field positions are synthesised into a single
 * `src/models/_unions.rs` module so the resulting Rust types are concrete.
 */
export function generateModels(models: Model[], ctx: EmitterContext, registry: UnionRegistry): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const moduleNames: string[] = [];
  const seen = new Set<string>();

  // Map of variant-model name -> discriminator wire-property for every model
  // that appears as an arm of an internally-tagged (`#[serde(tag = ...)]`)
  // union. serde consumes that property as the enum tag and strips it from the
  // variant body during deserialization, so a *required* field of the same
  // name can never be satisfied ("missing field `type`"). See renderField.
  const taggedVariantFields = collectTaggedVariantFields(models, registry);

  for (const model of models) {
    // Empty-field, non-discriminator models still need to be emitted as an
    // empty struct so request bodies that reference them (e.g. an empty
    // `CreateApplicationSecretDto`) compile.
    const mod = moduleName(model.name);
    if (seen.has(mod)) continue;
    seen.add(mod);

    // renderModel registers inline unions into `registry` as a side effect, and
    // `_unions.rs` is rendered later (in generateClient) from that registry.
    // Register a model's unions ONLY when its own `.rs` file will exist on disk
    // after this run — in-scope (emitted just below) or already present from a
    // prior run (fileExistsAfterRun). A model that is NEITHER selected NOR on
    // disk (e.g. a service the spec recently gained but this SDK has never
    // generated, such as Agent) must NOT contribute: its variant model files
    // are never written, so the synthesised enum in `_unions.rs` would
    // reference dangling types and break the build (orphan class). On-disk
    // out-of-scope models DO register — their existing `.rs` files reference
    // those unions, so `_unions.rs` must keep them. A full run registers every
    // model (fileExistsAfterRun ⇒ true when scoping is inert).
    const inScope = isModelInScope(model.name, ctx);
    // Always the module's own path. The barrel declares `mod <module>` from the
    // IR name, so an overlay file hint (`overlayLookup.fileBySymbol`) pointing
    // at another symbol's file — a structural look-alike or a renamed
    // predecessor — would leave `mod.rs` declaring a module with no file
    // behind it, while two models fight over the hinted file. Unlike the Node
    // emitter, this one keeps IR struct names, so the SDK's file placement has
    // nothing to tell it; the other non-Node emitters ignore the hint as well.
    const path = `src/models/${mod}.rs`;
    if (!fileExistsAfterRun(path, inScope, ctx)) continue;

    const content = renderModel(model, registry, taggedVariantFields.get(model.name));
    if (inScope) {
      files.push({
        path,
        content,
        overwriteExisting: true,
      });
    }
    moduleNames.push(mod);
  }

  // Scoped runs: retain barrel entries for model files still on disk (prior
  // manifest) that the current spec no longer produces — e.g. a model renamed
  // for another service. Out-of-scope code we did not regenerate may still
  // reference them, so dropping the `mod` would break the build. De-duped
  // against the modules declared above; a full run yields nothing here.
  for (const base of priorManifestBasenames(ctx, 'src/models', '.rs', new Set([UNIONS_MODULE, 'mod']))) {
    if (!seen.has(base)) {
      seen.add(base);
      moduleNames.push(base);
    }
  }

  // Always include the unions module in the barrel so downstream stages
  // (resources, etc.) that register additional unions don't need to mutate
  // the barrel after the fact. The actual `_unions.rs` file is rendered in
  // generateClient once every stage has finished registering.
  moduleNames.push(UNIONS_MODULE);

  files.push({
    path: 'src/models/mod.rs',
    content: renderModelsBarrel(moduleNames),
    overwriteExisting: true,
  });

  return files;
}

/**
 * Walk every model field and record which models are arms of an
 * internally-tagged union, mapped to that union's discriminator property.
 *
 * A union whose enum reads its discriminator (`registry.readsDiscriminator`)
 * is not internally tagged: its variant struct gets the full JSON object, and
 * keeps its discriminator field as it is.
 */
function collectTaggedVariantFields(models: Model[], registry: UnionRegistry): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (ref: TypeRef): void => {
    switch (ref.kind) {
      case 'union':
        if (ref.discriminator?.property && !registry.readsDiscriminator(ref)) {
          for (const variant of ref.variants) {
            const name = variantModelName(variant);
            if (name) out.set(name, ref.discriminator.property);
          }
        }
        ref.variants.forEach(visit);
        break;
      case 'array':
        visit(ref.items);
        break;
      case 'nullable':
        visit(ref.inner);
        break;
      case 'map':
        visit(ref.valueType);
        break;
      default:
        break;
    }
  };
  for (const model of models) for (const field of model.fields) visit(field.type);
  return out;
}

function renderModel(model: Model, registry: UnionRegistry, tagField?: string): string {
  const lines: string[] = [];
  lines.push(HEADER_PLACEHOLDER);
  // Match rustfmt's canonical grouping: keyword-rooted paths (`super`,
  // `crate`) sort before external-crate paths (`serde`). Pre-emit in that
  // order so `cargo fmt --check` does not reshuffle the file.
  lines.push('#[allow(unused_imports)]');
  lines.push('use super::*;');
  lines.push('#[allow(unused_imports)]');
  lines.push('use crate::enums::*;');
  lines.push('use serde::{Deserialize, Serialize};');
  lines.push('');

  if (model.description) lines.push(...docCommentLines(model.description));

  lines.push('#[derive(Debug, Clone, Serialize, Deserialize)]');

  const resolvedNames = resolveFieldNames(model.fields);
  // The catch-all `additionalProperties` map is not a wire key. oagen puts it
  // last. serde flattens it: the map reads each key that no named field
  // claims, and serde writes its entries at the top level.
  const catchAll = catchAllField(model);
  // The wire keys of the named fields. On write, an entry of the map must not
  // have one of them (`catchAllSerializer`). A model that is only the map has
  // no named key, and needs no filter.
  const namedKeys = [...new Set(model.fields.filter((f) => f !== catchAll).map((f) => f.name))];
  const fieldLines = model.fields.map((f, i) =>
    f === catchAll
      ? renderCatchAllField(f, resolvedNames[i]!, model.name, registry, namedKeys.length > 0)
      : renderField(f, resolvedNames[i]!, model.name, registry, model.fields, tagField),
  );

  // rustfmt collapses zero-field structs to `pub struct Foo {}` on a single
  // line. Match that shape so `cargo fmt --check` passes.
  if (fieldLines.length === 0) {
    lines.push(`pub struct ${typeName(model.name)} {}`);
  } else {
    lines.push(`pub struct ${typeName(model.name)} {`);
    lines.push(...fieldLines);
    lines.push('}');
  }
  // The filter below removes each empty line. The newline at the start of
  // each entry keeps one blank line above the function.
  if (catchAll && isOptionalCatchAll(catchAll)) lines.push(`\n${CATCH_ALL_DESERIALIZER.join('\n')}`);
  if (catchAll && namedKeys.length > 0) {
    lines.push(`\n${catchAllSerializer(namedKeys, isOptionalCatchAll(catchAll)).join('\n')}`);
  }
  return lines.filter((l) => l !== HEADER_PLACEHOLDER).join('\n') + '\n';
}

/** The serde `deserialize_with` function of an optional catch-all map field. */
const CATCH_ALL_DESERIALIZER_NAME = 'deserialize_catch_all';

/**
 * The Rust source of that function. Without it, a flattened
 * `Option<HashMap<..>>` is `None` when one entry does not match the value
 * type: serde hides the error, and the other entries go with it. The function
 * reads the map itself, so such an entry is an error. The map holds each key
 * that no named field claims. It is empty when there is no such key.
 *
 * Each model file has its own copy, so a scoped run needs no shared module.
 */
const CATCH_ALL_DESERIALIZER = [
  '/// Reads each key that no named field claims into the catch-all map. A value',
  '/// that does not match the value type of the map is an error.',
  `fn ${CATCH_ALL_DESERIALIZER_NAME}<'de, D, T>(`,
  '    deserializer: D,',
  ') -> Result<Option<std::collections::HashMap<String, T>>, D::Error>',
  'where',
  "    D: serde::Deserializer<'de>,",
  "    T: Deserialize<'de>,",
  '{',
  '    std::collections::HashMap::deserialize(deserializer).map(Some)',
  '}',
];

/** The serde `serialize_with` function of a catch-all map field beside named fields. */
const CATCH_ALL_SERIALIZER_NAME = 'serialize_catch_all';

/**
 * The Rust source of that function. `#[serde(flatten)]` writes each entry of
 * the map beside the named fields. Without the function, an entry that has
 * the wire key of a named field gives that key two times, or takes the key
 * when the field is `None`. A read of that JSON fails, or moves the entry
 * into the named field. The function does not write such an entry.
 *
 * `namedKeys` holds the wire keys of the named fields. The list has one key
 * on each line and a `#[rustfmt::skip]`, so its layout does not change with
 * the number of keys or their length.
 */
function catchAllSerializer(namedKeys: string[], optional: boolean): string[] {
  const map = 'std::collections::HashMap<String, T>';
  return [
    '/// Writes each entry of the catch-all map at the top level. It does not write',
    '/// an entry that has the key of a named field: that key is the key of the field.',
    `fn ${CATCH_ALL_SERIALIZER_NAME}<S, T>(`,
    `    entries: &${optional ? `Option<${map}>` : map},`,
    '    serializer: S,',
    ') -> Result<S::Ok, S::Error>',
    'where',
    '    S: serde::Serializer,',
    '    T: Serialize,',
    '{',
    '    #[rustfmt::skip]',
    '    const NAMED_KEYS: &[&str] = &[',
    ...namedKeys.map((key) => `        ${JSON.stringify(key)},`),
    '    ];',
    `    let entries = ${optional ? 'entries.iter().flatten()' : 'entries.iter()'};`,
    '    serializer.collect_map(entries.filter(|(key, _)| !NAMED_KEYS.contains(&key.as_str())))',
    '}',
  ];
}

/**
 * Whether the catch-all map is an `Option`, as each field that is not required
 * is. oagen never marks the catch-all required, and its type is a map, never
 * a nullable one (`catchAllField`).
 */
function isOptionalCatchAll(field: Field): boolean {
  return !field.required;
}

/**
 * Render the catch-all map field. The field keeps its name and its type. It
 * has no `rename`: `#[serde(flatten)]` puts its entries beside the named
 * fields when serde reads and when serde writes. The secret redaction does
 * not apply, because the name of the field is not a wire key.
 *
 * `besideNamedFields` is true when the model has a named field. The field
 * then writes its entries with `catchAllSerializer`.
 */
function renderCatchAllField(
  field: Field,
  rustField: string,
  modelName: string,
  registry: UnionRegistry,
  besideNamedFields: boolean,
): string {
  const lines: string[] = [];
  if (field.description) {
    for (const c of docCommentLines(field.description)) lines.push(`    ${c}`);
  }
  let baseType = mapTypeRef(field.type, {
    hint: `${typeName(modelName)}${typeName(field.name)}`,
    registry,
  });
  // One attribute for each function keeps each line in the rustfmt width.
  const serializeWith = `    #[serde(serialize_with = ${JSON.stringify(CATCH_ALL_SERIALIZER_NAME)})]`;
  if (isOptionalCatchAll(field)) {
    baseType = makeOptional(baseType);
    lines.push(`    #[serde(flatten, deserialize_with = ${JSON.stringify(CATCH_ALL_DESERIALIZER_NAME)})]`);
    if (besideNamedFields) lines.push(serializeWith);
    lines.push('    #[serde(skip_serializing_if = "Option::is_none", default)]');
  } else {
    lines.push('    #[serde(flatten)]');
    if (besideNamedFields) lines.push(serializeWith);
  }
  if (field.deprecated) lines.push(`    ${deprecatedAttr(field.description, 'field')}`);
  lines.push(`    pub ${rustField}: ${baseType},`);
  return lines.join('\n');
}

/**
 * Resolve unique Rust identifiers for struct fields. The domain identifier
 * honors a `fieldHints` override (`domainName`, e.g. wire `connection_type` →
 * domain `type`); the wire name (and the `#[serde(rename = ...)]` key emitted
 * in `renderField`) still derives from `f.name`. Multiple names can collide
 * after snake-casing (e.g. `integration_type` and `integrationType` both
 * become `integration_type`). Subsequent collisions get a numeric suffix so
 * the struct compiles; serde `rename` preserves the original wire name in every
 * case.
 */
export function resolveFieldNames(fields: Field[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (const f of fields) {
    const base = domainFieldName(f);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix++;
    }
    used.add(candidate);
    out.push(candidate);
  }
  return out;
}

function renderField(
  field: Field,
  rustField: string,
  modelName: string,
  registry: UnionRegistry,
  siblings: Field[],
  tagField?: string,
): string {
  const lines: string[] = [];
  const hasDescription = !!field.description;
  if (hasDescription) {
    for (const c of docCommentLines(field.description!)) lines.push(`    ${c}`);
  }
  if (field.default != null) {
    if (hasDescription) lines.push('    ///');
    lines.push(`    /// Defaults to \`${formatDefault(field.default)}\`.`);
  }

  const rename = rustField !== field.name ? field.name : null;

  let baseType = mapTypeRef(field.type, {
    hint: `${typeName(modelName)}${typeName(field.name)}`,
    registry,
  });
  const isOptional = !field.required || field.type.kind === 'nullable';
  if (isOptional && !baseType.startsWith('Option<')) {
    baseType = makeOptional(baseType);
  }
  // Spec markers and semantic fallbacks redact secrets without changing the wire format.
  baseType = applySecretRedaction(baseType, field.name, field, siblings);

  if (tagField === field.name) {
    // This field is the discriminator of an internally-tagged union it belongs
    // to. serde reads it as the enum tag and strips it from the variant body,
    // so `default` lets the struct deserialize without it; `skip_serializing`
    // stops the struct from re-emitting it (serde injects the tag itself,
    // which would otherwise produce a duplicate key). Standalone uses of the
    // struct still deserialize the value normally because the key is present.
    const args = rename ? `rename = ${JSON.stringify(rename)}, default, skip_serializing` : 'default, skip_serializing';
    lines.push(`    #[serde(${args})]`);
  } else {
    if (rename) lines.push(`    #[serde(rename = ${JSON.stringify(rename)})]`);
    if (baseType.startsWith('Option<')) {
      lines.push('    #[serde(skip_serializing_if = "Option::is_none", default)]');
    }
  }
  if (field.deprecated) lines.push(`    ${deprecatedAttr(field.description, 'field')}`);
  lines.push(`    pub ${rustField}: ${baseType},`);
  return lines.join('\n');
}

function renderModelsBarrel(modules: string[]): string {
  const sorted = [...new Set(modules)].sort();
  const lines: string[] = [];
  // Declare the modules privately so `pub use crate::models::*` in lib.rs only
  // re-exports the struct names, not the module names themselves. Otherwise a
  // module like `models::organization_membership` collides with the same-named
  // `resources::organization_membership` when both barrels are glob-re-exported.
  for (const m of sorted) lines.push(`mod ${m};`);
  lines.push('');
  for (const m of sorted) lines.push(`pub use ${m}::*;`);
  return lines.join('\n') + '\n';
}

/**
 * Render a spec-level default value for inclusion in a doc comment. Strings
 * render bare (e.g. `desc`) so they nest naturally inside the surrounding
 * backticks; numbers/booleans use JSON encoding.
 */
function formatDefault(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}
