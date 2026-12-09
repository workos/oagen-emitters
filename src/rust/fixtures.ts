import type { ApiSpec, GeneratedFile, Model, Enum, TypeRef, EmitterContext } from '@workos/oagen';
import { walkTypeRef } from '@workos/oagen';
import { moduleName } from './naming.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import { catchAllField, catchAllFixtureKey, typeRefersToModel } from '../shared/model-utils.js';
import { discriminatedBaseName } from '../shared/discriminated-base.js';

/**
 * Generate JSON test fixture files under `tests/fixtures/`. The Rust tests
 * pull these in via `include_str!` so no I/O is required at test time.
 *
 * A fixture is a per-model FILE, so under a scoped (`--services`) run it is
 * gated to the SELECTED set alone ({@link isModelInScope}) — exactly like the
 * per-model `.rs` file writer in models.ts. Out-of-scope models' fixtures are
 * left byte-for-byte untouched on disk (a scoped run must regenerate ONLY the
 * selected services' files). We deliberately do NOT retain prior-on-disk
 * fixtures via `fileExistsAfterRun`: unlike a barrel/`mod.rs` there is no
 * aggregate that must reference every fixture, and scoped test files only
 * `include_str!` fixtures for in-scope models, so re-emitting an out-of-scope
 * fixture would only rewrite another service's file. A full run (scoping
 * inert) still emits every fixture.
 */
export function generateFixtures(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const modelMap = new Map(spec.models.map((m) => [m.name, m]));
  const enumMap = new Map(spec.enums.map((e) => [e.name, e]));
  const seen = new Set<string>();

  for (const model of spec.models) {
    if (seen.has(model.name)) continue;
    if (model.fields.length === 0) continue;
    seen.add(model.name);

    const path = `tests/fixtures/${moduleName(model.name)}.json`;
    if (!isModelInScope(model.name, ctx)) continue;

    const fixture = generateModelFixture(model, modelMap, enumMap, new Set());
    // Fixtures are fully generated artifacts: overwrite instead of deep-merging
    // into the on-disk JSON, which would preserve stale entries (e.g. a leftover
    // object-valued `metadata: { "key": {} }` map placeholder).
    files.push({
      path,
      content: JSON.stringify(fixture, null, 2) + '\n',
      headerPlacement: 'skip',
      overwriteExisting: true,
    });
  }

  return files;
}

export function generateModelFixture(
  model: Model,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
  visiting: Set<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (visiting.has(model.name)) return result; // Break recursion.
  visiting.add(model.name);

  // A discriminated union is one variant on the wire, never the merged
  // superset its own `fields` describe (oagen 0.32 folds every variant's
  // fields onto the union model). Build the payload from the first mapped
  // variant alone: a field another variant declares (`metadata`, declared only
  // for `client_credentials`) beside `auth_method: oauth` is dropped by the
  // dispatched variant on the way back out, so the round-trip could never match.
  const variantFixture = discriminatedVariantFixture(model, modelMap, enumMap, visiting);
  if (variantFixture) {
    visiting.delete(model.name);
    return variantFixture;
  }

  const catchAll = catchAllField(model);
  for (const field of model.fields) {
    // The catch-all map is not a wire key. The code below adds its sample entry.
    if (field === catchAll) continue;
    if (!field.required) continue;
    // Prefer the spec `example` value when it is shape-compatible with the
    // declared type. Falls back to the placeholder generator when no example
    // is provided or when the example would not deserialize cleanly.
    const fromExample = exampleFromSpec(field.example, field.type, enumMap);
    result[field.name] =
      fromExample !== undefined ? fromExample : exampleFor(field.type, modelMap, enumMap, visiting, field.name);
  }

  // A union whose first variant the IR never materialized: keep the
  // discriminator value so dispatch still has something to read.
  const firstDiscriminatorValue = firstMappedVariant(model)?.[0];
  if (model.discriminator && firstDiscriminatorValue !== undefined) {
    result[model.discriminator.property] = firstDiscriminatorValue;
  }

  // The catch-all map is not required, but a fixture with no entry does not
  // show where the entries go. Write one sample entry at the top level, as the
  // API does, under a key that no named field claims. Write no entry when the
  // value type leads back to a model in progress: the recursion guard gives
  // `{}` for that model, and `{}` does not hold its required fields.
  if (catchAll && catchAll.type.kind === 'map' && !typeRefersToModel(catchAll.type.valueType, visiting)) {
    result[catchAllFixtureKey(model)!] = exampleFor(catchAll.type.valueType, modelMap, enumMap, visiting, 'value');
  }

  visiting.delete(model.name);
  return result;
}

/** The first `[value, variantModelName]` of a discriminated union's mapping, if any. */
function firstMappedVariant(model: Model): [string, string] | undefined {
  const entry = model.discriminator ? Object.entries(model.discriminator.mapping)[0] : undefined;
  return entry as [string, string] | undefined;
}

/**
 * The fixture of a discriminated union, built from its first mapped variant's
 * own fields with the discriminator pinned to that variant's value — or
 * undefined when the model is not a union or the variant has no model.
 */
function discriminatedVariantFixture(
  model: Model,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
  visiting: Set<string>,
): Record<string, unknown> | undefined {
  if (!model.discriminator) return undefined;
  const entry = firstMappedVariant(model);
  if (!entry) return undefined;
  const [value, variantName] = entry;
  const variantModel = modelMap.get(variantName);
  if (!variantModel || variantModel === model) return undefined;
  const fixture = generateModelFixture(variantModel, modelMap, enumMap, visiting);
  fixture[model.discriminator.property] = value;
  return fixture;
}

export function exampleFor(
  type: TypeRef,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
  visiting: Set<string>,
  fieldName: string,
): unknown {
  switch (type.kind) {
    case 'primitive':
      switch (type.type) {
        case 'string':
          if (type.format === 'date-time') return '2023-01-01T00:00:00.000Z';
          if (type.format === 'date') return '2023-01-01';
          if (type.format === 'uuid') return '00000000-0000-0000-0000-000000000000';
          if (fieldName === 'id') return 'test_id';
          if (fieldName === 'email') return 'test@example.com';
          return `test_${fieldName}`;
        case 'integer':
          return 0;
        case 'number':
          return 0;
        case 'boolean':
          return false;
        case 'unknown':
          return {};
      }
      return null;
    case 'array':
      return [exampleFor(type.items, modelMap, enumMap, visiting, fieldName)];
    case 'map':
      return {};
    case 'nullable':
      return exampleFor(type.inner, modelMap, enumMap, visiting, fieldName);
    case 'literal':
      return type.value;
    case 'enum': {
      const e = enumMap.get(type.name);
      const v = e?.values?.[0]?.value;
      return v ?? '';
    }
    case 'model': {
      const m = modelMap.get(type.name);
      if (!m) return {};
      return generateModelFixture(m, modelMap, enumMap, visiting);
    }
    case 'union': {
      // Find first model variant; fall back to empty object.
      let result: unknown = null;
      walkTypeRef(type.variants[0]!, {
        primitive: () => {
          result = exampleFor(type.variants[0]!, modelMap, enumMap, visiting, fieldName);
        },
      });
      if (result === null) {
        result = exampleFor(type.variants[0]!, modelMap, enumMap, visiting, fieldName);
      }
      return pinBaseDiscriminator(type, result, visiting);
    }
  }
}

/**
 * The example of the first variant of `union`, with the discriminator set to
 * the value that selects that variant. It changes only the union of a lossy
 * discriminated base (`discriminatedBaseName`). The fixture of the base model
 * had the same pin (`discriminatedVariantFixture`), so a reference to the
 * base keeps its fixture.
 *
 * It sets no discriminator when the variant model is in progress: the
 * recursion guard gave `{}` for it, and a discriminator would tell the SDK to
 * read `{}` as that variant.
 */
function pinBaseDiscriminator(union: TypeRef & { kind: 'union' }, example: unknown, visiting: Set<string>): unknown {
  const first = union.variants[0]!;
  if (discriminatedBaseName(union) === undefined || !union.discriminator || first.kind !== 'model') return example;
  if (visiting.has(first.name)) return example;
  if (typeof example !== 'object' || example === null || Array.isArray(example)) return example;
  const value = Object.entries(union.discriminator.mapping).find(([, name]) => name === first.name)?.[0];
  if (value === undefined) return example;
  (example as Record<string, unknown>)[union.discriminator.property] = value;
  return example;
}

/**
 * Resolve a spec-provided `example` against a TypeRef and return the value to
 * embed in the fixture, or `undefined` when the example cannot be used safely.
 *
 * "Safely" means the value would round-trip through serde to the generated
 * Rust type. We deliberately only accept primitives, enum string/number
 * values, and homogenous arrays of those; nested object examples (which the
 * spec sometimes supplies as illustrative metadata blobs) are skipped because
 * they rarely match the strict struct shape Rust expects.
 */
export function exampleFromSpec(example: unknown, type: TypeRef, enumMap: Map<string, Enum>): unknown {
  if (example === undefined) return undefined;
  // Spec authors sometimes use `null` as a sentinel; let placeholder gen
  // handle nullable types so we don't emit `null` for required fields.
  if (example === null) return undefined;
  return matchExampleToType(example, type, enumMap);
}

function matchExampleToType(value: unknown, type: TypeRef, enumMap: Map<string, Enum>): unknown {
  switch (type.kind) {
    case 'primitive':
      return matchPrimitive(value, type.type);
    case 'literal':
      return value === type.value ? value : undefined;
    case 'enum': {
      const e = enumMap.get(type.name);
      if (!e) return undefined;
      const ok = e.values.some((v) => v.value === value);
      return ok ? value : undefined;
    }
    case 'array': {
      if (!Array.isArray(value)) return undefined;
      const out: unknown[] = [];
      for (const item of value) {
        const matched = matchExampleToType(item, type.items, enumMap);
        if (matched === undefined) return undefined;
        out.push(matched);
      }
      // Empty arrays are valid but unhelpful in fixtures — fall back so the
      // placeholder generator can produce a one-element example.
      if (out.length === 0) return undefined;
      return out;
    }
    case 'nullable':
      return matchExampleToType(value, type.inner, enumMap);
    case 'map':
      // Map examples are usually free-form metadata blobs that match
      // `HashMap<String, _>`; only accept plain objects with string-keyed values.
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
      return value;
    case 'union': {
      for (const variant of type.variants) {
        const matched = matchExampleToType(value, variant, enumMap);
        if (matched !== undefined) return matched;
      }
      return undefined;
    }
    case 'model':
      // Model-shaped examples are too risky to copy verbatim: they rarely
      // supply every required field and may use wire names that don't align
      // with the generated struct. Let the recursive generator handle them.
      return undefined;
  }
}

function matchPrimitive(value: unknown, primitive: 'string' | 'integer' | 'number' | 'boolean' | 'unknown'): unknown {
  switch (primitive) {
    case 'string':
      return typeof value === 'string' ? value : undefined;
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
    case 'number':
      return typeof value === 'number' ? value : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'unknown':
      // `unknown` deserialises to `serde_json::Value`, so any JSON value works.
      return value;
  }
}
