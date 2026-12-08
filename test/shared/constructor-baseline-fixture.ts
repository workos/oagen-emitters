import type { EmitterContext, Field, Model } from '@workos/oagen';
import type { ApiField, ApiSurface } from '@workos/oagen/compat';

/** A constructor parameter of a shipped type: `name`, or `name?` when it has a default. */
type ParamSpec = string;

const parse = (spec: ParamSpec) => ({ name: spec.replace(/\?$/, ''), optional: spec.endsWith('?') });

function emptySurface(language: string): ApiSurface {
  return {
    language,
    extractedFrom: 'test',
    extractedAt: '',
    classes: {},
    interfaces: {},
    typeAliases: {},
    enums: {},
    exports: {},
  };
}

function fieldRecord(specs: ParamSpec[], sorted: boolean): Record<string, ApiField> {
  const params = specs.map(parse);
  if (sorted) params.sort((a, b) => a.name.localeCompare(b.name));
  return Object.fromEntries(params.map((p) => [p.name, { name: p.name, type: 'Any', optional: p.optional }]));
}

/**
 * A baseline surface that states the constructor of `typeName`: its
 * parameters, in declaration order, in `constructorParams`. `fields` has
 * sorted keys, as the extractors write it.
 */
export function constructorSurface(language: string, typeName: string, params: ParamSpec[]): ApiSurface {
  const surface = emptySurface(language);
  surface.interfaces[typeName] = {
    name: typeName,
    fields: fieldRecord(params, true),
    extends: [],
    constructorParams: params.map((spec) => ({ ...parse(spec), type: 'Any' })),
  } as ApiSurface['interfaces'][string];
  return surface;
}

/**
 * A baseline surface as the extractors of `@workos/oagen` 0.42.0 write it:
 * `typeName` has `fields` only. `sorted` is true for each extractor that
 * sorts the keys (Kotlin, Python, Swift), and false for the PHP extractor,
 * which keeps the declaration order of a class with promoted properties.
 */
export function fieldsSurface(
  language: string,
  typeName: string,
  fields: ParamSpec[],
  options: { sorted: boolean; fieldOptionalityUnknown?: boolean; extends?: string[] },
): ApiSurface {
  const surface = emptySurface(language);
  surface.interfaces[typeName] = {
    name: typeName,
    fields: fieldRecord(fields, options.sorted),
    extends: options.extends ?? [],
    ...(options.fieldOptionalityUnknown ? { fieldOptionalityUnknown: true as const } : {}),
  };
  return surface;
}

/** A string field of a model: `name`, or `name?` when the schema does not require it. */
export function stringField(spec: string): Field {
  const { name, optional } = parse(spec);
  return { name, type: { kind: 'primitive', type: 'string' }, required: !optional };
}

/** A model whose fields are strings, in schema order (see `stringField`). */
export function stringModel(name: string, fields: string[]): Model {
  return { name, fields: fields.map(stringField) };
}

/** `ctx` with `surface` as its api-surface baseline. */
export function withBaseline(ctx: EmitterContext, surface: ApiSurface | undefined): EmitterContext {
  return { ...ctx, apiSurface: surface };
}
