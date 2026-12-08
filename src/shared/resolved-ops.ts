import type {
  Operation,
  Parameter,
  EmitterContext,
  Service,
  ResolvedOperation,
  Model,
  ParameterGroup,
  TypeRef,
} from '@workos/oagen';
import { collectModelRefs, collectResponseHeaders, walkTypeRef } from '@workos/oagen';
import { toPascalCase } from './naming-utils.js';
import { getSyntheticParent } from './model-utils.js';

/**
 * Fail fast when two distinct paths in the same mount resolve to the same SDK
 * method name. Emitters can sometimes paper over this with per-language
 * deduplication, but manifests and cross-language parity become inconsistent.
 */
export function assertUniqueResolvedMethods(ctx: EmitterContext): void {
  const seen = new Map<string, { path: string; httpMethod: string }>();

  for (const resolved of ctx.resolvedOperations ?? []) {
    const key = `${resolved.mountOn}.${resolved.methodName}`;
    const current = {
      path: resolved.operation.path,
      httpMethod: resolved.operation.httpMethod.toUpperCase(),
    };
    const existing = seen.get(key);

    if (existing && existing.path !== current.path) {
      throw new Error(
        `Resolved operation name collision for ${key}: ` +
          `${existing.httpMethod} ${existing.path} conflicts with ${current.httpMethod} ${current.path}`,
      );
    }

    if (!existing) {
      seen.set(key, current);
    }
  }
}

/**
 * Build a lookup map from "METHOD /path" to ResolvedOperation.
 * Used by emitters to find the resolved method name for any IR operation.
 */
export function buildResolvedLookup(ctx: EmitterContext): Map<string, ResolvedOperation> {
  assertUniqueResolvedMethods(ctx);

  const map = new Map<string, ResolvedOperation>();
  for (const r of ctx.resolvedOperations ?? []) {
    const key = `${r.operation.httpMethod.toUpperCase()} ${r.operation.path}`;
    map.set(key, r);
  }
  return map;
}

/**
 * Look up the resolved method name for an operation.
 * Returns the snake_case resolved name, or undefined if not found.
 */
export function lookupMethodName(op: Operation, lookup: Map<string, ResolvedOperation>): string | undefined {
  const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
  return lookup.get(key)?.methodName;
}

/**
 * Look up the full ResolvedOperation for an IR operation.
 */
export function lookupResolved(op: Operation, lookup: Map<string, ResolvedOperation>): ResolvedOperation | undefined {
  const key = `${op.httpMethod.toUpperCase()} ${op.path}`;
  return lookup.get(key);
}

/**
 * A mount group: a set of resolved operations that all mount on the same target.
 * Serves the same role as a Service in the old architecture, but operations may
 * come from multiple IR services.
 */
export interface MountGroup {
  /** PascalCase mount target name (e.g., "SSO", "UserManagement"). */
  name: string;
  /** All resolved operations in this group. */
  resolvedOps: ResolvedOperation[];
  /** The raw IR operations (convenience — same as resolvedOps[*].operation). */
  operations: Operation[];
}

/**
 * Group resolved operations by their mountOn target.
 * Returns a map from PascalCase mount target to MountGroup.
 */
export function groupByMount(ctx: EmitterContext): Map<string, MountGroup> {
  const groups = new Map<string, MountGroup>();
  for (const r of ctx.resolvedOperations ?? []) {
    let group = groups.get(r.mountOn);
    if (!group) {
      group = { name: r.mountOn, resolvedOps: [], operations: [] };
      groups.set(r.mountOn, group);
    }
    group.resolvedOps.push(r);
    group.operations.push(r.operation);
  }
  return groups;
}

/**
 * Like {@link groupByMount}, but for a scoped (`--services`) run returns ONLY the
 * mount groups the run selected (`ctx.scopedServices`, POST-MOUNT names). When
 * scoping is inactive the full set is returned unchanged.
 *
 * Use this for PER-SERVICE resource/test emission. Do NOT use it for
 * aggregate/barrel files (Rust `mod.rs`, Ruby `client.rbi`, the root client) —
 * those must continue to list every service, so they keep calling
 * {@link groupByMount} over the full set; otherwise a scoped run would drop
 * sibling modules and break the build/type-check.
 */
export function scopedMountGroups(ctx: EmitterContext): Map<string, MountGroup> {
  const groups = groupByMount(ctx);
  const scope = ctx.scopedServices;
  if (!scope || scope.size === 0) return groups;
  return new Map([...groups].filter(([mountName]) => scope.has(mountName)));
}

/**
 * True when a POST-MOUNT service name should be emitted in the current run.
 * Inactive scoping (no `ctx.scopedServices`) ⇒ everything is in scope. Use this
 * for inline per-service gates (e.g. manifest loops keyed by `getMountTarget`).
 */
export function isMountInScope(mountName: string, ctx: EmitterContext): boolean {
  const scope = ctx.scopedServices;
  return !scope || scope.size === 0 || scope.has(mountName);
}

/**
 * True when a MODEL's per-model FILE should be written in the current run (FR-1.4).
 * A scoped run sets `ctx.scopedModelNames` to the models reachable from the
 * selected services; out-of-scope models are left untouched on disk. Inactive
 * scoping ⇒ everything is in scope. NOTE: gate only the per-model FILE write —
 * the model must still appear in barrels/indexes (built from the full set) so the
 * untouched on-disk file stays importable.
 */
export function isModelInScope(modelName: string, ctx: EmitterContext): boolean {
  const scope = ctx.scopedModelNames;
  return !scope || scope.has(modelName) || syntheticRootInScope(modelName, scope);
}

/**
 * Like {@link isModelInScope} but for an ENUM's per-enum file (`ctx.scopedEnumNames`).
 * A synthetic enum's parent is a MODEL, so its scope is decided by the model
 * allow-list.
 */
export function isEnumInScope(enumName: string, ctx: EmitterContext): boolean {
  const scope = ctx.scopedEnumNames;
  if (!scope || scope.has(enumName)) return true;
  return !!ctx.scopedModelNames && syntheticRootInScope(enumName, ctx.scopedModelNames);
}

/**
 * A synthetic model or enum (minted by `enrichModelsFromSpec` from an inline
 * schema) never appears in the engine's IR-derived allow-lists, yet the file
 * that references it — its parent model — may be in scope and freshly
 * rewritten. Follow the parent chain (synthetics nest) to the declared model
 * and let that decide, so a scoped run emits every dependent the model needs.
 */
function syntheticRootInScope(name: string, modelScope: ReadonlySet<string>): boolean {
  const seen = new Set<string>();
  let parent = getSyntheticParent(name);
  while (parent && !seen.has(parent)) {
    if (modelScope.has(parent)) return true;
    seen.add(parent);
    parent = getSyntheticParent(parent);
  }
  return false;
}

/** True when a scoped (`--services`) run is active. */
export function isScopedRun(ctx: EmitterContext): boolean {
  return !!ctx.scopedServices && ctx.scopedServices.size > 0;
}

/**
 * Barrel/index inclusion gate for one item (model, enum, fixture) under a
 * scoped run. A barrel/index may only reference an item whose per-item FILE
 * EXISTS ON DISK after the run — otherwise the reference dangles and the SDK
 * fails to compile (the bug this guards: a brand-new model belonging to an
 * out-of-scope service gets declared in `mod.rs`/`__init__.py` but its source
 * file is never emitted). That on-disk set is:
 *   in-scope items (freshly emitted this run) ∪ items already on disk
 *   (recorded in the prior manifest, left untouched because scoped runs never
 *   prune).
 * Inactive scoping ⇒ always true (a full run emits and declares everything).
 *
 * `relPath` is the per-item file path the emitter writes (e.g.
 * `src/models/foo.rs`); `inScope` is the per-item scope predicate result
 * (`isModelInScope` / `isEnumInScope`).
 */
export function fileExistsAfterRun(relPath: string, inScope: boolean, ctx: EmitterContext): boolean {
  if (!isScopedRun(ctx)) return true;
  return inScope || (ctx.priorTargetManifestPaths?.has(relPath) ?? false);
}

/**
 * Per-item basenames recorded in the prior manifest directly under `dir` (e.g.
 * `src/models`) with extension `ext` (e.g. `.rs`), EXCLUDING `reserved` names
 * (barrels such as `mod`, `_unions`, `__init__`). A scoped run uses this to
 * RETAIN barrel declarations for items that were renamed/removed from the spec
 * but whose files still sit on disk — and may still be referenced by
 * out-of-scope code the scoped run did not regenerate (e.g. a stale resource
 * file). Returns `[]` for a full run or when no prior manifest is available;
 * the caller is responsible for de-duping against items it already emitted.
 */
export function priorManifestBasenames(
  ctx: EmitterContext,
  dir: string,
  ext: string,
  reserved: Set<string> = new Set(),
): string[] {
  if (!isScopedRun(ctx)) return [];
  const paths = ctx.priorTargetManifestPaths;
  if (!paths) return [];
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  const out: string[] = [];
  for (const p of paths) {
    if (!p.startsWith(prefix) || !p.endsWith(ext)) continue;
    const base = p.slice(prefix.length, p.length - ext.length);
    if (base.includes('/')) continue; // direct children only
    if (reserved.has(base)) continue;
    out.push(base);
  }
  return out;
}

/**
 * Get the mount target for an IR service.
 * Checks the first resolved operation that belongs to this service.
 * Falls back to PascalCase of the service name if no resolved ops exist.
 */
export function getMountTarget(service: Service, ctx: EmitterContext): string {
  for (const r of ctx.resolvedOperations ?? []) {
    if (r.service.name === service.name) return r.mountOn;
  }
  return toPascalCase(service.name);
}

/**
 * One representative service for each mount target. Many services can mount
 * on one target (Applications and ApplicationClientSecrets mount on Connect).
 * The representative is the service whose name is the target, or the first
 * service of the group.
 *
 * A target has one of two forms, and the comparison accepts the two. oagen
 * gives the service name as the IR has it to a service with no mount rule.
 * `getMountTarget` gives the shared PascalCase form when there are no
 * resolved operations. The two forms can be different: the shared casing
 * writes `UserManagementCORSOrigins` for `UserManagementCorsOrigins`.
 *
 * Do not compare a target with a name in the casing of one emitter: a `title`
 * language writes `Sso` for the target `SSO`.
 */
export function deduplicateByMount(services: Service[], ctx: EmitterContext): Service[] {
  const byTarget = new Map<string, Service>();
  for (const s of services) {
    const target = getMountTarget(s, ctx);
    const existing = byTarget.get(target);
    if (!existing || s.name === target || toPascalCase(s.name) === target) {
      byTarget.set(target, s);
    }
  }
  return [...byTarget.values()];
}

// ---------------------------------------------------------------------------
// Defaults / inferFromClient helpers
//
// For non-split operations with operationHints that specify `defaults` or
// `inferFromClient`, oagen attaches these properties at runtime but they
// are not part of the ResolvedOperation TypeScript interface (they live on
// ResolvedWrapper for split operations). These helpers provide type-safe
// access so individual emitters don't need `as any` casts.
// ---------------------------------------------------------------------------

/** Extract constant defaults from a resolved operation (if any). */
export function getOpDefaults(resolvedOp?: ResolvedOperation): Record<string, string | number | boolean> {
  return ((resolvedOp as any)?.defaults as Record<string, string | number | boolean> | undefined) ?? {};
}

/** Extract inferFromClient fields from a resolved operation (if any). */
export function getOpInferFromClient(resolvedOp?: ResolvedOperation): string[] {
  return ((resolvedOp as any)?.inferFromClient as string[] | undefined) ?? [];
}

/** Build the set of param names hidden from the public API (injected as defaults or inferred from client config). */
export function buildHiddenParams(resolvedOp?: ResolvedOperation): Set<string> {
  const hidden = new Set<string>();
  for (const key of Object.keys(getOpDefaults(resolvedOp))) hidden.add(key);
  for (const key of getOpInferFromClient(resolvedOp)) hidden.add(key);
  return hidden;
}

/** Check whether a resolved operation has any hidden params. */
export function hasHiddenParams(resolvedOp?: ResolvedOperation): boolean {
  return Object.keys(getOpDefaults(resolvedOp)).length > 0 || getOpInferFromClient(resolvedOp).length > 0;
}

/**
 * For url-builder operations (client-side URL construction, no HTTP), the
 * endpoint's client-config-bound query params (e.g. `client_id` on an OAuth
 * authorize URL) must remain settable per call — a multi-tenant caller builds
 * URLs for several applications from one configured client. Instead of hiding
 * these inferFromClient params entirely, emitters surface them as optional
 * override parameters that fall back to the client's configured value.
 * Returns the set of query param names to surface this way.
 */
export function getUrlBuilderClientOverrides(op: Operation, resolvedOp?: ResolvedOperation): Set<string> {
  const overrides = new Set<string>();
  if (!resolvedOp?.urlBuilder) return overrides;
  for (const field of getOpInferFromClient(resolvedOp)) {
    if (op.queryParams.some((q) => q.name === field)) overrides.add(field);
  }
  return overrides;
}

// ---------------------------------------------------------------------------
// Parameter group helpers
// ---------------------------------------------------------------------------

/**
 * Base name to build a parameter group's generated *type* names from.
 *
 * Use this everywhere a group contributes to a type name (wrapper class,
 * sealed/interface name, enum name, generated file name) and keep `group.name`
 * for anything caller-facing: the method's parameter name, doc prose, and the
 * prefix stripped from member field names.
 *
 * Two operations sharing a group name normally share one generated wrapper.
 * When their members genuinely diverge — connection create takes a
 * `CreateConnectionSAMLOptions`, update takes a `PatchConnectionSAMLOptions` —
 * oagen qualifies `wrapperName` with the operation name so the two get separate
 * types instead of one silently mistyping an operation. Groups that agree keep
 * the bare group name, so published wrapper names never move.
 */
export function groupTypeBaseName(group: ParameterGroup): string {
  return group.wrapperName ?? group.name;
}

/**
 * Collect all parameter names that belong to any mutually-exclusive parameter group.
 * These params are serialized via group-level dispatch (e.g. applyToQuery, isinstance,
 * sealed-class when, etc.) instead of individual struct/class fields.
 */
export function collectGroupedParamNames(op: Operation): Set<string> {
  const names = new Set<string>();
  for (const group of op.parameterGroups ?? []) {
    for (const variant of group.variants) {
      for (const param of variant.parameters) {
        names.add(param.name);
      }
    }
  }
  return names;
}

/**
 * Build a fallback map from request-body wire field name to TypeRef.
 *
 * Some parameter-group variants lose array/object fidelity in the IR and fall
 * back to primitive strings. Cross-referencing the request body model restores
 * the actual field type when the grouped params belong to the body.
 */
export function collectBodyFieldTypes(op: Operation, models: Model[]): Map<string, TypeRef> {
  const fieldTypes = new Map<string, TypeRef>();
  const reqBody = op.requestBody;
  if (reqBody?.kind !== 'model') return fieldTypes;

  const bodyModel = models.find((model) => model.name === reqBody.name);
  if (!bodyModel) return fieldTypes;

  for (const field of bodyModel.fields) {
    fieldTypes.set(field.name, field.type);
  }

  return fieldTypes;
}

/**
 * Every parameter an operation declares, in every location, including the
 * query declarations oagen keeps off the wire because the request body owns
 * them (`bodyOwnedQueryParams`). Use this for reachability, placement, and
 * import walks — anything deciding which types exist and where they live —
 * so a type declared only by a body-owned parameter keeps its home.
 * Serialization code keeps reading the location-specific arrays.
 */
export function declaredParams(op: Operation): Parameter[] {
  return [
    ...op.pathParams,
    ...op.queryParams,
    ...(op.bodyOwnedQueryParams ?? []),
    ...op.headerParams,
    ...(op.cookieParams ?? []),
  ];
}

/**
 * Natural model-to-service assignment over each operation's primary surface:
 * its request body, primary response, declared parameters, pagination item
 * and envelope, and response headers, followed through model fields. The
 * first service (in spec order) to reach a model owns it; a `modelHints` pin
 * overrides that.
 *
 * Deliberately narrower than oagen's `assignModelsToServices`, which also
 * follows error bodies, secondary response and request bodies, callbacks and
 * a named union's variants. A model reached only one of those ways has no
 * natural service here, so an emitter that groups model files by service
 * keeps it in its shared directory (Python's `common/`, Ruby's `shared/`) —
 * the layout the shipped SDKs already have on disk. Following the wider reach
 * would move those files into service directories, and a scoped run cannot
 * finish that move for a service outside its selection: Python's barrels stop
 * naming the model (and everything it pulled into `common/` with it) while
 * out-of-scope code still imports it, and Ruby writes a second file for a
 * constant whose first file is still on disk.
 */
export function assignModelsByPrimarySurface(
  models: Model[],
  services: Service[],
  hints?: Record<string, string>,
): Map<string, string> {
  const modelsByName = new Map(models.map((m) => [m.name, m]));
  const modelToService = new Map<string, string>();

  for (const service of services) {
    const reached = new Set<string>();
    const collect = (ref: TypeRef): void => {
      for (const name of collectModelRefs(ref)) reached.add(name);
    };

    for (const op of service.operations) {
      if (op.requestBody) collect(op.requestBody);
      collect(op.response);
      for (const param of declaredParams(op)) collect(param.type);
      if (op.pagination) {
        collect(op.pagination.itemType);
        for (const field of op.pagination.envelopeFields ?? []) collect(field.type);
      }
      for (const header of collectResponseHeaders(op)) collect(header.type);
    }

    const toVisit = [...reached];
    while (toVisit.length > 0) {
      const model = modelsByName.get(toVisit.pop()!);
      if (!model) continue;
      for (const field of model.fields) {
        for (const name of collectModelRefs(field.type)) {
          if (reached.has(name) || !modelsByName.has(name)) continue;
          reached.add(name);
          toVisit.push(name);
        }
      }
    }

    for (const name of reached) {
      if (!modelToService.has(name)) modelToService.set(name, service.name);
    }
  }

  // Only pin models present in this slice; the target service resolves by
  // name downstream, so it need not appear in `services`.
  for (const [modelName, serviceName] of Object.entries(hints ?? {})) {
    if (modelsByName.has(modelName)) modelToService.set(modelName, serviceName);
  }

  return modelToService;
}

/**
 * Names of the models an operation reaches only through its error responses
 * (`errors[].type`) — never from a success response, request body, declared
 * parameter ({@link declaredParams}, body-owned query parameters included),
 * pagination item or envelope, nor from the fields or discriminator variants
 * of a model reached one of those ways. oagen 0.32 mints one such model per
 * operation and status code (`<Op>Error<code>`), hundreds of which share one
 * shape with a domain model (`{ code, message }`), so a structural dedup that
 * elects its canonical by name alone hands a domain model's public name to
 * an error body. Callers rank these last ({@link preferLiveCanonical}).
 *
 * `models` must be the list the dedup groups — the enriched one, when the
 * emitter enriches (`enrichModelsFromSpec` recovers inline error children as
 * models of their own) — so every candidate is classified.
 */
export function collectErrorOnlyModelNames(spec: { services: Service[]; models: Model[] }): Set<string> {
  const byName = new Map(spec.models.map((m) => [m.name, m]));
  const modelRefs = (ref: TypeRef | undefined): string[] => {
    const out: string[] = [];
    if (ref) walkTypeRef(ref, { model: (r) => out.push(r.name) });
    return out;
  };
  const closure = (roots: string[]): Set<string> => {
    const seen = new Set<string>();
    const stack = [...roots];
    while (stack.length > 0) {
      const name = stack.pop()!;
      const model = byName.get(name);
      if (!model || seen.has(name)) continue;
      seen.add(name);
      for (const field of model.fields) stack.push(...modelRefs(field.type));
      if (model.discriminator) stack.push(...Object.values(model.discriminator.mapping));
    }
    return seen;
  };
  const live: string[] = [];
  const errors: string[] = [];
  for (const service of spec.services) {
    for (const op of service.operations) {
      live.push(...modelRefs(op.response), ...modelRefs(op.requestBody));
      for (const success of op.successResponses ?? []) live.push(...modelRefs(success.type));
      for (const param of declaredParams(op)) live.push(...modelRefs(param.type));
      if (op.pagination) {
        live.push(...modelRefs(op.pagination.itemType));
        for (const field of op.pagination.envelopeFields ?? []) live.push(...modelRefs(field.type));
      }
      for (const error of op.errors) errors.push(...modelRefs(error.type));
    }
  }
  const reachable = closure(live);
  return new Set([...closure(errors)].filter((name) => !reachable.has(name)));
}

/**
 * Canonical-election order for structurally identical models: a model only
 * error responses reach ({@link collectErrorOnlyModelNames}) sorts after any
 * other, then `tieBreak` decides — by default the plain string order the
 * emitters used before, so nothing else moves.
 */
export function preferLiveCanonical(
  errorOnly: ReadonlySet<string>,
  tieBreak: (a: string, b: string) => number = (a, b) => (a < b ? -1 : a > b ? 1 : 0),
): (a: string, b: string) => number {
  return (a, b) => Number(errorOnly.has(a)) - Number(errorOnly.has(b)) || tieBreak(a, b);
}

/**
 * Models a scoped run must write beyond its selection so that no emitted file
 * names a class the run never writes: the canonical a selected alias points
 * at, and — transitively — every model that canonical's fields or variants
 * reach, each together with its own canonical. A reached model that is itself
 * an out-of-scope alias is included too, because the forced parent still
 * refers to it by that name. Models the selection already covers are left to
 * the ordinary gate. Empty on a full run.
 */
export function forcedModelNames(
  models: Model[],
  aliasOf: ReadonlyMap<string, string>,
  ctx: EmitterContext,
): Set<string> {
  const forced = new Set<string>();
  const enums = new Set<string>();
  forcedEnumsBySpec = { spec: ctx.spec, enums };
  if (!isScopedRun(ctx)) return forced;
  const byName = new Map(models.map((m) => [m.name, m]));
  const queue: string[] = [];
  for (const [alias, canonical] of aliasOf) {
    if (isModelInScope(alias, ctx)) queue.push(canonical);
  }
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (forced.has(name) || isModelInScope(name, ctx)) continue;
    forced.add(name);
    const canonical = aliasOf.get(name);
    if (canonical) queue.push(canonical);
    const model = byName.get(name);
    if (!model) continue;
    for (const field of model.fields) {
      walkTypeRef(field.type, { model: (r) => queue.push(r.name), enum: (r) => enums.add(r.name) });
    }
    if (model.discriminator) queue.push(...Object.values(model.discriminator.mapping));
  }
  return forced;
}

/** The enums the forced models of the most recent model pass reach, keyed by the spec they were computed for. */
let forcedEnumsBySpec: { spec: unknown; enums: Set<string> } | null = null;
const NO_ENUMS: ReadonlySet<string> = new Set();

/**
 * Enums that a model {@link forcedModelNames} selected reaches, so a forced
 * model never imports an enum file the run did not write. The engine runs
 * the model pass before the enum pass, which gates its files on this set
 * beside the scope; an aliased enum's canonical is the emitter's to add.
 * Empty on a full run, or for a spec no model pass has seen.
 */
export function forcedEnumNames(ctx: EmitterContext): ReadonlySet<string> {
  return forcedEnumsBySpec?.spec === ctx.spec ? forcedEnumsBySpec.enums : NO_ENUMS;
}

/** {@link forcedEnumNames} closed over the enum alias map: an aliased enum's canonical is forced with it. */
export function forcedEnumNamesWithCanonicals(
  ctx: EmitterContext,
  canonicalOf: (name: string) => string | undefined,
): Set<string> {
  const forced = new Set(forcedEnumNames(ctx));
  for (const name of forcedEnumNames(ctx)) {
    const canonical = canonicalOf(name);
    if (canonical) forced.add(canonical);
  }
  return forced;
}
