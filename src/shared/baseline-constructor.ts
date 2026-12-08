import type { EmitterContext } from '@workos/oagen';
import type { ApiInterface, ApiParam } from '@workos/oagen/compat';
import { lookupIgnoringCase, matchBaselineParams } from './baseline-params.js';

/** One parameter of a shipped constructor: its name, and whether a caller can omit it. */
export type BaselineConstructorParam = Pick<ApiParam, 'name' | 'optional'>;

/**
 * An `ApiInterface` that also states the constructor of the type.
 *
 * `constructorParams` holds the parameters of the constructor that takes the
 * fields of the type, in declaration order: the primary constructor of a
 * Kotlin data class, the `__init__` of a Python dataclass, the `init` of a
 * Swift struct. `name` is the name a caller writes, without escape characters.
 * `optional` is true when the parameter has a default value.
 *
 * The list must be the whole constructor. An emitter puts each field that the
 * list does not have after the fields that it has, so a list with a gap moves
 * a shipped parameter. An extractor that cannot read each parameter of a
 * constructor must leave the key out.
 *
 * `@workos/oagen` 0.42.0 does not declare this key, and its extractors do not
 * write it. They write `fields` as a record with sorted keys, and that record
 * does not hold the order. An emitter thus reads the key only when a surface
 * has it.
 */
interface InterfaceWithConstructor extends ApiInterface {
  constructorParams?: ApiParam[];
}

export interface BaselineConstructorOptions {
  /**
   * Set this for a language whose extractor writes `fields` in declaration
   * order, when each field is a constructor parameter. The PHP extractor does
   * that for a class with promoted constructor properties. `fields` is then
   * the constructor when the surface has no `constructorParams`.
   *
   * A type with `fieldOptionalityUnknown` or with a supertype gives no
   * constructor: some of its fields are not parameters of its own
   * constructor.
   */
  fieldsAreParameters?: boolean;
}

/**
 * The constructor of `typeName` in the SDK as shipped (`ctx.apiSurface`):
 * its parameters, in declaration order. There is no result when the run has
 * no surface, when the surface does not have the type, and when the surface
 * does not state the order of the parameters.
 *
 * The lookup survives a rename that changes letter case only (see
 * `lookupIgnoringCase`).
 */
export function baselineConstructorParams(
  ctx: EmitterContext,
  typeName: string,
  options: BaselineConstructorOptions = {},
): BaselineConstructorParam[] | undefined {
  const type: InterfaceWithConstructor | undefined = lookupIgnoringCase(ctx.apiSurface?.interfaces, typeName);
  if (!type) return undefined;
  if (Array.isArray(type.constructorParams)) {
    return type.constructorParams.map((param) => ({ name: param.name, optional: param.optional }));
  }
  if (options.fieldsAreParameters && !type.fieldOptionalityUnknown && (type.extends ?? []).length === 0) {
    return Object.values(type.fields).map((field) => ({ name: field.name, optional: field.optional }));
  }
  return undefined;
}

export interface PreserveConstructorOrderOptions<T> {
  /** The name of the parameter as the baseline spells it, without escape characters. */
  name: (field: T) => string;
  /** True when the schema lets a caller omit the parameter. */
  hasDefault: (field: T) => boolean;
  /**
   * True when the language does not accept a parameter without a default
   * after a parameter with a default. PHP deprecates that order, and a Python
   * dataclass raises a `TypeError`. Kotlin and Swift accept it.
   */
  defaultsLast: boolean;
}

export interface PreservedConstructorOrder<T> {
  /** The fields, in constructor order. */
  fields: T[];
  /**
   * Fields that the schema lets a caller omit, and that the constructor must
   * declare without a default. Each one was a required parameter in the
   * baseline, and a parameter without a default comes after it. Only a
   * language with `defaultsLast` has such fields.
   */
  withoutDefault: Set<T>;
  /** True when the baseline decided the order. */
  pinned: boolean;
}

/**
 * Put the fields of a model in the order of the constructor that the SDK
 * shipped, so that a positional call keeps its meaning after a regeneration.
 *
 * `fields` is the order the emitter uses when there is no baseline. That
 * order is the result when `baseline` is absent, or when it has no parameter
 * that is also in `fields`.
 *
 * With a baseline:
 *
 * - A field that the baseline has keeps its position relative to the other
 *   baseline fields. A baseline parameter that the schema no longer has is
 *   gone, and the later parameters move up.
 * - A field that the baseline does not have comes after each baseline field,
 *   in the order of `fields`.
 * - Without `defaultsLast`, that is the whole rule. A new field without a
 *   default is then the last group of parameters, so an old positional call
 *   does not compile. It cannot bind an old argument to the new parameter.
 * - With `defaultsLast`, each parameter without a default comes before each
 *   parameter with a default. A baseline field that was required stays in
 *   the first group when the schema now lets a caller omit it. Its position
 *   does not change, and it is in `withoutDefault` when a parameter without a
 *   default comes after it. A new field without a default goes to the end of
 *   the first group, and a baseline field that became required moves there
 *   too. Both changes break callers for a reason other than the order.
 *
 * When two fields have one name, the first one is the parameter, as in each
 * emitter. Names match as `matchBaselineParams` matches them: an exact match
 * first, then a rename that changes letter case only.
 */
export function preserveConstructorOrder<T>(
  fields: readonly T[],
  baseline: readonly BaselineConstructorParam[] | undefined,
  options: PreserveConstructorOrderOptions<T>,
): PreservedConstructorOrder<T> {
  const unpinned = (): PreservedConstructorOrder<T> => ({
    fields: [...fields],
    withoutDefault: new Set(),
    pinned: false,
  });
  if (!baseline || baseline.length === 0) return unpinned();

  const seen = new Set<string>();
  const named: { name: string; field: T }[] = [];
  for (const field of fields) {
    const name = options.name(field);
    if (seen.has(name)) continue;
    seen.add(name);
    named.push({ name, field });
  }

  const matches = matchBaselineParams(named, baseline);
  if (matches.size === 0) return unpinned();

  const kept: { field: T; wasOptional: boolean }[] = [];
  const taken = new Set<T>();
  for (const previous of baseline) {
    const match = matches.get(previous.name);
    if (!match) continue;
    kept.push({ field: match.field, wasOptional: previous.optional });
    taken.add(match.field);
  }
  const added = named.map((entry) => entry.field).filter((field) => !taken.has(field));

  if (!options.defaultsLast) {
    return { fields: [...kept.map((entry) => entry.field), ...added], withoutDefault: new Set(), pinned: true };
  }

  const staysFirst = (entry: { field: T; wasOptional: boolean }) =>
    !options.hasDefault(entry.field) || !entry.wasOptional;
  const ordered = [
    ...kept.filter(staysFirst).map((entry) => entry.field),
    ...added.filter((field) => !options.hasDefault(field)),
    ...kept.filter((entry) => !staysFirst(entry)).map((entry) => entry.field),
    ...added.filter((field) => options.hasDefault(field)),
  ];
  const lastRequired = ordered.findLastIndex((field) => !options.hasDefault(field));
  const withoutDefault = new Set(
    ordered.slice(0, Math.max(lastRequired, 0)).filter((field) => options.hasDefault(field)),
  );
  return { fields: ordered, withoutDefault, pinned: true };
}
