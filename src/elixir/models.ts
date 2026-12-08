import type { Model, Field, TypeRef, EmitterContext, GeneratedFile } from '@workos/oagen';
import { mapTypeRef, addNil } from './type-map.js';
import { fullModuleName, moduleName, fileName, fieldName, escapeDoc, escapeString, nsPascal } from './naming.js';
import { castExpr, dumpExpr, type CastNames } from './casting.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import {
  buildListScaffoldingSkip,
  dedupedCatchAllField,
  getSyntheticEnums,
  isPartialListMetadataModel,
} from '../shared/model-utils.js';

/**
 * Generate one Elixir module per IR model: `defstruct` + `@type t` +
 * `from_map/1` (wire → struct, recursive) + `to_map/1` (struct → wire).
 *
 * A model's catch-all `additionalProperties` map is the `:additional_properties`
 * struct key, but it is no wire key: `from_map/1` fills it with every entry no
 * named field claims and `to_map/1` writes its entries back at the top level.
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  const enumNames = new Set([...ctx.spec.enums.map((e) => e.name), ...getSyntheticEnums().map((e) => e.name)]);
  const modelNames = new Set(models.map((m) => m.name));

  // List envelopes and their ListMetadata companions are replaced by
  // `Page` at runtime, so they are not emitted as structs. The partial test
  // also sweeps one-cursor metadata models, whose only referent is the envelope.
  const skipListScaffolding = buildListScaffoldingSkip(models, ctx.spec.services, isPartialListMetadataModel);

  const files: GeneratedFile[] = [];
  for (const model of models) {
    if (!isModelInScope(model.name, ctx)) continue;
    if (skipListScaffolding(model)) continue;
    files.push({
      path: `lib/${ctx.namespace}/${fileName(model.name)}.ex`,
      content: renderModel(model, ctx, { modelNames, enumNames }),
      integrateTarget: true,
      overwriteExisting: true,
    });
  }
  return files;
}

/**
 * The fields of the emitted struct: required first (stable order within each
 * partition), one per struct key. Exported so the fixture builder judges the
 * sample key of the catch-all against the same fields the struct has.
 */
export function orderedFields(model: Model): Field[] {
  // Deduplicate fields that map to the same snake_case struct key (e.g. a spec
  // exposing both `created_at` and `createdAt`) — first occurrence in spec
  // order wins, matching the Python emitter. Elixir rejects duplicate
  // defstruct keys outright.
  const seenFieldNames = new Set<string>();
  const fields = model.fields.filter((f) => {
    const name = fieldName(f.name);
    if (seenFieldNames.has(name)) return false;
    seenFieldNames.add(name);
    return true;
  });
  return [...fields.filter((f) => f.required), ...fields.filter((f) => !f.required)];
}

function renderModel(model: Model, ctx: EmitterContext, baseNames: CastNames): string {
  const ns = nsPascal(ctx);
  const names: CastNames = {
    ...baseNames,
    typeParamNames: new Set((model.typeParams ?? []).map((p) => p.name)),
  };
  const fields = orderedFields(model);
  // The catch-all `additionalProperties` map (oagen pushes it last) is no wire
  // key: it holds every entry no named field claims.
  const catchAll = dedupedCatchAllField(model, (f) => fieldName(f.name));
  const named = fields.filter((f) => f !== catchAll);
  const lines: string[] = [];

  lines.push(`defmodule ${fullModuleName(ctx, model.name)} do`);
  lines.push('  @moduledoc """');
  // The fallback names the module, not the raw IR schema name: acronym fixes and
  // URN stripping mean those differ (`MfaTotp…` vs `MFATotp…`), and a doc that
  // names a symbol the SDK does not define is worse than no doc at all.
  lines.push(
    `  ${escapeDoc(model.description ?? `${moduleName(model.name)} model.`)
      .split('\n')
      .join('\n  ')}`,
  );
  // Elixir has no struct-field @deprecated attribute — surface spec
  // deprecations as a moduledoc section instead.
  const deprecatedFields = fields.filter((f) => f.deprecated);
  if (deprecatedFields.length > 0) {
    lines.push('');
    lines.push('  ## Deprecated fields');
    lines.push('');
    for (const field of deprecatedFields) {
      const note = field.description ? ` — ${escapeDoc(field.description).split('\n').join(' ')}` : '';
      lines.push(`    * \`:${fieldName(field.name)}\`${note}`);
    }
  }
  lines.push('  """');
  lines.push('');

  if (fields.length === 0) {
    lines.push('  defstruct []');
    lines.push('');
    lines.push('  @type t :: %__MODULE__{}');
    lines.push('');
    lines.push('  @doc false');
    lines.push('  @spec from_map(map()) :: t()');
    lines.push('  def from_map(map) when is_map(map), do: %__MODULE__{}');
    lines.push('');
    lines.push('  @doc false');
    lines.push('  @spec to_map(t()) :: map()');
    lines.push('  def to_map(%__MODULE__{}), do: %{}');
    lines.push('end');
    return lines.join('\n');
  }

  lines.push('  defstruct [');
  for (const field of fields) {
    lines.push(`    :${fieldName(field.name)},`);
  }
  // Trailing commas are invalid in Elixir lists — strip from the last entry.
  lines[lines.length - 1] = lines[lines.length - 1].replace(/,$/, '');
  lines.push('  ]');
  lines.push('');

  lines.push('  @type t :: %__MODULE__{');
  for (const field of fields) {
    const spec = mapTypeRef(field.type, {
      nsPascal: ns,
      typeParamNames: names.typeParamNames,
    });
    const finalSpec = field.required ? spec : addNil(spec);
    lines.push(`          ${fieldName(field.name)}: ${finalSpec},`);
  }
  lines[lines.length - 1] = lines[lines.length - 1].replace(/,$/, '');
  lines.push('        }');
  lines.push('');

  // The wire keys of the named fields, for a model that has a catch-all map
  // beside them. `from_map/1` and `to_map/1` both drop these keys from the
  // entries, so one list serves the two.
  const hasNamedKeys = catchAll !== undefined && named.length > 0;
  if (hasNamedKeys) {
    lines.push('  # The wire keys of the named fields. No entry of the catch-all map takes one.');
    lines.push(`  @named_keys [${named.map((f) => `"${escapeString(f.name)}"`).join(', ')}]`);
    lines.push('');
  }

  lines.push('  @doc false');
  lines.push('  @spec from_map(map()) :: t()');
  lines.push('  def from_map(map) when is_map(map) do');
  lines.push('    %__MODULE__{');
  for (const field of fields) {
    const expr =
      field === catchAll
        ? catchAllCastExpr(field, hasNamedKeys, ctx, names)
        : castExpr(field.type, `map["${escapeString(field.name)}"]`, ctx, names);
    lines.push(`      ${fieldName(field.name)}: ${expr},`);
  }
  lines[lines.length - 1] = lines[lines.length - 1].replace(/,$/, '');
  lines.push('    }');
  lines.push('  end');
  lines.push('');

  lines.push('  @doc false');
  lines.push('  @spec to_map(t()) :: map()');
  lines.push('  def to_map(%__MODULE__{} = struct) do');
  const namedDump: string[] = [];
  if (named.length > 0) {
    namedDump.push(`${ns}.Cast.drop_nils(%{`);
    for (const field of named) {
      const expr = dumpExpr(field.type, `struct.${fieldName(field.name)}`, ctx, names);
      namedDump.push(`  "${escapeString(field.name)}" => ${expr},`);
    }
    namedDump[namedDump.length - 1] = namedDump[namedDump.length - 1].replace(/,$/, '');
    namedDump.push('})');
  }
  if (!catchAll) {
    lines.push(...namedDump.map((line) => `    ${line}`));
  } else if (named.length === 0) {
    lines.push(`    ${catchAllDumpExpr(catchAll, hasNamedKeys, ctx, names)}`);
  } else {
    // The entries hold no named key (see `catchAllDumpExpr`), so the two maps
    // share no key and `Map.merge/2` only joins them.
    lines.push('    Map.merge(');
    lines.push(`      ${catchAllDumpExpr(catchAll, hasNamedKeys, ctx, names)},`);
    lines.push(...namedDump.map((line) => `      ${line}`));
    lines.push('    )');
  }
  lines.push('  end');
  lines.push('end');

  return lines.join('\n');
}

/**
 * Expression for the catch-all map inside `from_map/1`: every entry of the
 * wire map that no named field claims. The cast of each value is the lenient
 * cast that a named field gets (`Cast.nested/2` and friends). An entry of an
 * unexpected shape passes through and does not raise: a key that the API adds
 * later must not break the struct.
 */
function catchAllCastExpr(catchAll: Field, hasNamedKeys: boolean, ctx: EmitterContext, names: CastNames): string {
  const ns = nsPascal(ctx);
  const entries = hasNamedKeys ? 'Map.drop(map, @named_keys)' : 'map';
  const valueCast = castExpr(catchAllValueType(catchAll), 'value', ctx, names);
  return valueCast === 'value' ? entries : `${ns}.Cast.map_values(${entries}, fn value -> ${valueCast} end)`;
}

/**
 * Expression for the catch-all entries inside `to_map/1`. It dumps each value
 * as `to_map/1` dumps a named field of that type. A caller can build the
 * struct by hand and leave the key `nil`.
 *
 * An entry never takes the wire key of a named field. The merge order cannot
 * give that: `Cast.drop_nils/1` removes a named field that is `nil`, so an
 * entry under its key would stay, and `from_map/1` would read it back as the
 * named field. So the expression drops the named keys from the entries.
 */
function catchAllDumpExpr(catchAll: Field, hasNamedKeys: boolean, ctx: EmitterContext, names: CastNames): string {
  const ns = nsPascal(ctx);
  const map = `struct.${fieldName(catchAll.name)} || %{}`;
  const entries = hasNamedKeys ? `Map.drop(${map}, @named_keys)` : map;
  const valueDump = dumpExpr(catchAllValueType(catchAll), 'value', ctx, names);
  return valueDump === 'value' ? entries : `${ns}.Cast.map_values(${entries}, fn value -> ${valueDump} end)`;
}

function catchAllValueType(catchAll: Field): TypeRef {
  return (catchAll.type as { valueType: TypeRef }).valueType;
}
