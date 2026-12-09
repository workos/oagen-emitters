import type { EmitterContext, GeneratedFile, Model, Field, Enum, TypeRef, UnionType, Operation } from '@workos/oagen';
import { toSnakeCase, planOperation } from '@workos/oagen';
import { fieldName as structKeyName, functionName } from './naming.js';
import { orderedFields } from './models.js';
import { scopedMountGroups } from '../shared/resolved-ops.js';
import {
  catchAllFixtureKey,
  dedupedCatchAllField,
  getSyntheticEnums,
  resolvePaginationItemType,
} from '../shared/model-utils.js';

const MAX_DEPTH = 4;

export interface FixtureEntry {
  /** Fixture name relative to the fixtures dir, without extension (e.g. "organizations/list"). */
  name: string;
  data: unknown;
}

/** Fixture name for an operation on a mount target. */
export function fixtureName(mountOn: string, methodName: string): string {
  return `${toSnakeCase(mountOn)}/${methodName}`;
}

/**
 * Build deterministic response-sample fixtures for every operation that returns
 * a JSON-shaped response. Returns a map from fixture name to sample data; ops
 * without an entry have no fixture (tests stub an empty 204 instead).
 */
export function buildFixtureEntries(ctx: EmitterContext): Map<string, unknown> {
  const models = new Map(ctx.spec.models.map((m) => [m.name, m]));
  const enums = new Map([...ctx.spec.enums, ...getSyntheticEnums()].map((e) => [e.name, e]));
  const entries = new Map<string, unknown>();

  for (const group of scopedMountGroups(ctx).values()) {
    const seen = new Set<string>();
    for (const resolved of group.resolvedOps) {
      if (!(resolved as { urlBuilder?: boolean }).urlBuilder) {
        const methodName = functionName(resolved.methodName);
        if (!seen.has(methodName)) {
          seen.add(methodName);
          const sample = responseSample(resolved.operation, models, enums);
          if (sample !== undefined) entries.set(fixtureName(group.name, methodName), sample);
        }
      }
      for (const wrapper of resolved.wrappers ?? []) {
        const wname = functionName(wrapper.name);
        if (seen.has(wname)) continue;
        seen.add(wname);
        const ref: TypeRef =
          wrapper.responseModelName && models.has(wrapper.responseModelName)
            ? { kind: 'model', name: wrapper.responseModelName }
            : resolved.operation.response;
        if (!isJsonShaped(ref)) continue;
        entries.set(fixtureName(group.name, wname), sampleForType(ref, models, enums, 'response', 0, new Set()));
      }
    }
  }
  return entries;
}

/** Render fixture entries as JSON files under test/support/fixtures/. */
export function generateFixtureFiles(ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  for (const [name, data] of buildFixtureEntries(ctx)) {
    files.push({
      path: `test/support/fixtures/${name}.json`,
      content: `${JSON.stringify(data, null, 2)}\n`,
      headerPlacement: 'skip',
      integrateTarget: true,
      overwriteExisting: true,
    });
  }
  return files;
}

/** Sample response body for an operation, or undefined when no fixture applies. */
export function responseSample(
  op: Operation,
  models: Map<string, Model>,
  enums: Map<string, Enum>,
): unknown | undefined {
  const plan = planOperation(op);
  if (plan.isPaginated && op.pagination) {
    // The fixture must mirror the wire: `data` holds elements, not envelopes.
    const itemType = resolvePaginationItemType(op.pagination.itemType, models);
    const item = sampleForType(itemType, models, enums, 'item', 0, new Set());
    return {
      [op.pagination.dataPath ?? 'data']: [item],
      list_metadata: { before: null, after: null },
    };
  }
  if (isJsonShaped(op.response)) {
    return sampleForType(op.response, models, enums, 'response', 0, new Set());
  }
  return undefined;
}

function isJsonShaped(ref: TypeRef): boolean {
  switch (ref.kind) {
    case 'model':
    case 'map':
    case 'union':
      return true;
    case 'array':
      return true;
    case 'nullable':
      return isJsonShaped(ref.inner);
    default:
      return false;
  }
}

/**
 * The catch-all map field of the emitted struct and the key a sample writes
 * its one entry under, or undefined for a model with no catch-all. The map
 * names no wire key: the entry sits at the top level of the sample, under a
 * key no named field claims, as the API writes it.
 */
export function catchAllSample(model: Model): { field: Field; key: string; valueType: TypeRef } | undefined {
  const field = dedupedCatchAllField(model, (f) => structKeyName(f.name));
  if (!field) return undefined;
  return {
    field,
    key: catchAllFixtureKey({ fields: orderedFields(model) })!,
    valueType: (field.type as { valueType: TypeRef }).valueType,
  };
}

export function sampleForType(
  ref: TypeRef,
  models: Map<string, Model>,
  enums: Map<string, Enum>,
  fieldName: string,
  depth: number,
  visited: Set<string>,
): unknown {
  switch (ref.kind) {
    case 'primitive':
      return samplePrimitive(ref.type, ref.format, fieldName);
    case 'literal':
      return ref.value;
    case 'nullable':
      return sampleForType(ref.inner, models, enums, fieldName, depth, visited);
    case 'array':
      if (depth >= MAX_DEPTH) return [];
      return [sampleForType(ref.items, models, enums, fieldName, depth + 1, visited)];
    case 'map':
      return {};
    case 'enum': {
      const enumDef = enums.get(ref.name);
      const first = enumDef?.values[0]?.value ?? ref.values?.[0];
      return first ?? 'value';
    }
    case 'model': {
      const model = models.get(ref.name);
      if (!model || visited.has(ref.name) || depth >= MAX_DEPTH) return {};
      return sampleForModel(model, models, enums, depth, new Set([...visited, ref.name]));
    }
    case 'union': {
      const variant = fixtureVariant(ref);
      if (variant) {
        const model = models.get(variant.modelName);
        if (model && !visited.has(variant.modelName) && depth < MAX_DEPTH) {
          const sample = sampleForModel(
            model,
            models,
            enums,
            depth,
            new Set([...visited, variant.modelName]),
          ) as Record<string, unknown>;
          sample[variant.property] = variant.value;
          return sample;
        }
      }
      const first = ref.variants[0];
      return first ? sampleForType(first, models, enums, fieldName, depth, visited) : null;
    }
  }
}

/**
 * The variant that a sample of a discriminated union shows: the first entry
 * of the mapping. `property` and `value` are the discriminator property and
 * its wire value, and `modelName` is the model that `from_map/1` casts the
 * sample to. Undefined for a union that has no discriminator. The fixtures,
 * the round-trip samples and the test patterns use it, so they agree.
 */
export function fixtureVariant(ref: UnionType): { property: string; value: string; modelName: string } | undefined {
  if (ref.compositionKind === 'allOf' || !ref.discriminator) return undefined;
  const [value, modelName] = Object.entries(ref.discriminator.mapping)[0] ?? [];
  if (value === undefined || modelName === undefined) return undefined;
  return { property: ref.discriminator.property, value, modelName };
}

/**
 * Sample for a model shaped so that `to_map(from_map(sample)) == sample` holds
 * exactly, which the round-trip tests assert. Two adjustments versus
 * {@link sampleForModel} are required:
 *
 *  - fields are deduplicated by their Elixir struct key, mirroring
 *    `orderedFields` in models.ts. The spec ships deprecated camelCase aliases
 *    (`createdAt` beside `created_at`) that collapse onto one struct key, so an
 *    undeduplicated sample carries a key `to_map` will never emit back.
 *  - null values are dropped recursively, because `Cast.drop_nils/1` strips them
 *    on the way out.
 *
 * Both apply at every nesting level, hence the dedicated recursion.
 */
export function roundTripSample(
  model: Model,
  models: Map<string, Model>,
  enums: Map<string, Enum>,
  depth = 0,
  visited: Set<string> = new Set([model.name]),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const seen = new Set<string>();
  const catchAll = catchAllSample(model);
  for (const field of model.fields) {
    if (field.writeOnly) continue;
    const key = toSnakeCase(field.name);
    if (seen.has(key)) continue;
    seen.add(key);
    if (field === catchAll?.field) {
      const entry = roundTripValue(catchAll.valueType, models, enums, 'value', depth + 1, visited);
      if (entry !== null && entry !== undefined) out[catchAll.key] = entry;
      continue;
    }
    const value = roundTripValue(field.type, models, enums, field.name, depth + 1, visited);
    if (value !== null && value !== undefined) out[field.name] = value;
  }
  return out;
}

function roundTripValue(
  ref: TypeRef,
  models: Map<string, Model>,
  enums: Map<string, Enum>,
  fieldName: string,
  depth: number,
  visited: Set<string>,
): unknown {
  switch (ref.kind) {
    case 'nullable':
      return roundTripValue(ref.inner, models, enums, fieldName, depth, visited);
    case 'array': {
      if (depth >= MAX_DEPTH) return [];
      const item = roundTripValue(ref.items, models, enums, fieldName, depth + 1, visited);
      return item === null || item === undefined ? [] : [item];
    }
    case 'model': {
      const nested = models.get(ref.name);
      if (!nested || visited.has(ref.name) || depth >= MAX_DEPTH) return {};
      return roundTripSample(nested, models, enums, depth, new Set([...visited, ref.name]));
    }
    case 'union': {
      // A discriminated union round-trips through the struct of one variant:
      // `from_map/1` casts the sample by its discriminator value and `to_map/1`
      // dumps that struct. The sample of the variant must have the
      // discriminator property, or `to_map/1` does not write the value back.
      // Each other union stays out of the payload: no caster reads it.
      const variant = fixtureVariant(ref);
      const model = variant && models.get(variant.modelName);
      if (!variant || !model || visited.has(model.name) || depth >= MAX_DEPTH) return undefined;
      const sample = roundTripSample(model, models, enums, depth, new Set([...visited, model.name]));
      if (!(variant.property in sample)) return undefined;
      sample[variant.property] = variant.value;
      return sample;
    }
    default:
      return sampleForType(ref, models, enums, fieldName, depth, visited);
  }
}

function sampleForModel(
  model: Model,
  models: Map<string, Model>,
  enums: Map<string, Enum>,
  depth: number,
  visited: Set<string>,
): unknown {
  const out: Record<string, unknown> = {};
  const catchAll = catchAllSample(model);
  for (const field of model.fields) {
    if (field.writeOnly) continue;
    if (field === catchAll?.field) {
      out[catchAll.key] = sampleForType(catchAll.valueType, models, enums, 'value', depth + 1, visited);
      continue;
    }
    out[field.name] = sampleForType(field.type, models, enums, field.name, depth + 1, visited);
  }
  return out;
}

function samplePrimitive(type: string, format: string | undefined, fieldName: string): unknown {
  switch (format) {
    case 'date':
      return '2024-01-01';
    case 'date-time':
      return '2024-01-01T00:00:00.000Z';
    case 'uuid':
      return '00000000-0000-4000-8000-000000000000';
    case 'binary':
      return 'binary';
  }
  switch (type) {
    case 'string':
      return fieldName;
    case 'integer':
      return 1;
    case 'number':
      return 1;
    case 'boolean':
      return true;
    default:
      return null;
  }
}
