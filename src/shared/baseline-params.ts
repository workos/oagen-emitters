import type { EmitterContext } from '@workos/oagen';
import type { ApiParam } from '@workos/oagen/compat';

/**
 * The record for `name`. An exact match wins. If there is none, a record
 * whose name is different in letter case only is the same symbol: a change of
 * acronym casing renamed it (`SSO` is now `Sso`, `deleteCorsOrigin` is now
 * `deleteCORSOrigin`). Two such records make the match ambiguous, and then
 * there is no result.
 */
export function lookupIgnoringCase<T>(records: Readonly<Record<string, T>> | undefined, name: string): T | undefined {
  if (!records) return undefined;
  if (Object.hasOwn(records, name)) return records[name];
  const lower = name.toLowerCase();
  const matches = Object.keys(records).filter((key) => key.toLowerCase() === lower);
  return matches.length === 1 ? records[matches[0]] : undefined;
}

/**
 * The shipped signature of `className.method` from the api-surface baseline,
 * when the run has one. The lookup survives a rename that changes letter case
 * only (see `lookupIgnoringCase`). Without that, such a rename drops the
 * shipped parameter order of each method of the class.
 */
export function baselineMethodParams(ctx: EmitterContext, className: string, method: string): ApiParam[] | undefined {
  const baselineClass = lookupIgnoringCase(ctx.apiSurface?.classes, className);
  return lookupIgnoringCase(baselineClass?.methods, method)?.[0]?.params;
}

/** A rendered method parameter: its bare name and whether callers may omit it. */
export interface BaselineOrderedParam {
  name: string;
  optional: boolean;
}

/**
 * Match shipped parameter names to current declarations. Reserve every exact
 * match first, then accept case-only renames that are unique on both sides.
 * A fallback must not steal a later exact match or collapse two shipped slots.
 * Keys retain the baseline spelling; values retain the current spelling.
 */
export function matchBaselineParams<T extends { name: string }>(
  params: readonly T[],
  baseline: readonly { name: string }[],
): Map<string, T> {
  const remaining = new Map(params.map((param) => [param.name, param]));
  const unmatched = new Set(baseline.map((param) => param.name));
  const matches = new Map<string, T>();
  for (const previous of baseline) {
    const exact = remaining.get(previous.name);
    if (!exact) continue;
    matches.set(previous.name, exact);
    remaining.delete(exact.name);
    unmatched.delete(previous.name);
  }
  for (const name of unmatched) {
    const lower = name.toLowerCase();
    if ([...unmatched].filter((other) => other.toLowerCase() === lower).length !== 1) continue;
    const candidates = [...remaining.values()].filter((param) => param.name.toLowerCase() === lower);
    if (candidates.length !== 1) continue;
    matches.set(name, candidates[0]);
    remaining.delete(candidates[0].name);
  }
  return matches;
}

export interface PreserveParameterOrderOptions<T extends BaselineOrderedParam> {
  /** Emitter name for the warning prefix, e.g. `php`. */
  language: string;
  /** `Class.method`, named in the warning. */
  label: string;
  /** How the warning spells a parameter (`$userId` in PHP). Defaults to the bare name. */
  displayName?: (name: string) => string;
  /**
   * Re-declare a parameter the baseline had required so it stays required
   * even though the schema now lets callers omit it: a new default must not
   * move the slots after it. Defaults to leaving the parameter as rendered.
   */
  makeRequired?: (param: T) => T;
  /**
   * Whether the language lets a required parameter follow a defaulted one
   * (Kotlin does, PHP deprecates it). When false, a newly required parameter,
   * or a baseline-optional one the schema made required, makes the method
   * fall back to the schema signature with a warning. When true, the slot is
   * kept and newly required parameters go after every baseline parameter, so
   * an old positional call fails to compile instead of binding the wrong value.
   */
  allowRequiredAfterOptional?: boolean;
}

/**
 * Keep the baseline's parameter positions (including after case-only renames) and append every newer
 * parameter after them, in schema order. The baseline is the method's
 * signature in the SDK as shipped (`ctx.apiSurface`), so a positional call
 * written against it keeps its meaning across regenerations.
 *
 * A method whose baseline the current contract can no longer honor (a
 * parameter removed, or a requiredness change the language cannot express in
 * place) is emitted from the schema instead: a signature the API rejects is
 * not worth preserving, so the correct one wins and the warning names the
 * break. `pinned` says whether the baseline order was applied.
 */
export function preserveParameterOrder<T extends BaselineOrderedParam>(
  params: readonly T[],
  baseline: readonly ApiParam[] | undefined,
  options: PreserveParameterOrderOptions<T>,
): { params: T[]; pinned: boolean } {
  if (!baseline) return { params: [...params], pinned: false };
  const show = options.displayName ?? ((name: string) => name);
  const regenerate = (reason: string): { params: T[]; pinned: boolean } => {
    console.warn(
      `[oagen] ${options.language}: ${options.label}: ${reason}; emitting the schema signature instead of the baseline`,
    );
    return { params: [...params], pinned: false };
  };
  const byName = new Map(params.map((param) => [param.name, param]));
  const matched = matchBaselineParams(params, baseline);
  const ordered: T[] = [];
  for (const previous of baseline) {
    const param = matched.get(previous.name);
    if (!param) return regenerate(`baseline parameter ${show(previous.name)} was removed`);
    if (previous.optional && !param.optional && !options.allowRequiredAfterOptional) {
      return regenerate(`baseline parameter ${show(previous.name)} became required`);
    }
    ordered.push(!previous.optional && options.makeRequired ? options.makeRequired(param) : param);
    byName.delete(param.name);
  }
  for (const [name, param] of byName) {
    if (!param.optional && !options.allowRequiredAfterOptional) {
      return regenerate(`new parameter ${show(name)} is required`);
    }
    ordered.push(param);
  }
  return { params: ordered, pinned: true };
}
