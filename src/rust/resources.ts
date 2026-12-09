import type {
  Service,
  Operation,
  EmitterContext,
  GeneratedFile,
  Parameter,
  ParameterGroup,
  ResolvedOperation,
  ResolvedWrapper,
  TypeRef,
} from '@workos/oagen';
import { planOperation } from '@workos/oagen';
import { fieldName, domainFieldName, methodName, typeName, moduleName, variantName } from './naming.js';
import { mapTypeRef, makeOptional, UnionRegistry } from './type-map.js';
import { applySecretRedaction } from './secret.js';
import { deprecatedAttr, docCommentLines } from './doc-comments.js';
import { parsePathTemplate } from '../shared/path-template.js';
import {
  groupByMount,
  buildResolvedLookup,
  isMountInScope,
  getMountTarget,
  groupTypeBaseName,
} from '../shared/resolved-ops.js';
import { resolveWrapperParams, type ResolvedWrapperParam } from '../shared/wrapper-utils.js';
import { bearerOverrideScheme } from '../shared/security.js';
import { operationDoc } from '../shared/operation-doc.js';
import { baselineMethodParams } from '../shared/baseline-params.js';
import { wrapperResponseRef } from './variant-view.js';

/**
 * Generate one resource file per mount target under `src/resources/`, plus a
 * `src/resources/mod.rs` barrel. Each file collapses every IR service that
 * mounts on the same target into a single `Api` struct.
 */
export function generateResources(services: Service[], ctx: EmitterContext, registry: UnionRegistry): GeneratedFile[] {
  const groups = groupByMount(ctx);
  const lookup = buildResolvedLookup(ctx);
  const files: GeneratedFile[] = [];
  const exports: { module: string; struct: string }[] = [];

  // The emit surface the core resolved for this run: in a scoped run, the
  // selected services PLUS every service already on disk — but NOT a service the
  // spec has that this SDK never generated. The barrel must list exactly these.
  // Listing every spec mount instead (the old behaviour) emitted `pub mod agents;`
  // for a service whose `agents.rs` is neither emitted now nor present on disk —
  // an orphaned module that fails to compile. Full runs pass every service here,
  // so their barrels are unchanged.
  const surfaceMounts = new Set(services.map((s) => getMountTarget(s, ctx)));

  for (const [mountName, group] of groups) {
    if (group.operations.length === 0) continue;
    // Skip mounts outside the emit surface entirely — no barrel entry (would
    // dangle) and no file. Present-but-not-selected mounts stay in surfaceMounts,
    // so their existing `.rs` keeps a barrel entry below.
    if (!surfaceMounts.has(mountName)) continue;
    const basename = moduleName(mountName);
    const struct = mountStructName(mountName);
    // The barrel (`src/resources/mod.rs`) lists every in-surface mount so Rust
    // compiles even in a scoped run (on-disk siblings keep their entry).
    exports.push({ module: basename, struct });
    // Only the per-service resource `.rs` FILE write is scoped. In a scoped run
    // we skip emitting files for out-of-scope-but-present mounts; the barrel
    // above still references their modules (their existing `.rs` stays on disk).
    if (!isMountInScope(mountName, ctx)) continue;
    files.push({
      path: `src/resources/${basename}.rs`,
      content: renderMountGroup(mountName, group.resolvedOps, ctx, registry, lookup),
      overwriteExisting: true,
    });
  }

  files.push({
    path: 'src/resources/mod.rs',
    content: renderResourcesBarrel(exports),
    overwriteExisting: true,
  });

  return files;
}

/** PascalCase struct name for a mount target (e.g., `UserManagementApi`). */
export function mountStructName(mountName: string): string {
  const base = typeName(mountName);
  return base.endsWith('Api') ? base : `${base}Api`;
}

function renderMountGroup(
  mountName: string,
  resolvedOps: ResolvedOperation[],
  ctx: EmitterContext,
  registry: UnionRegistry,
  _lookup: Map<string, ResolvedOperation>,
): string {
  const struct = mountStructName(mountName);

  // Parameter-group enums and synthetic body types are emitted once per
  // distinct shape per file (a single mount). Collect them up front so
  // duplicates collapse and per-method emit can reference stable names.
  const groupEmitter = new GroupEmitter();
  const paramsStructs: string[] = [];
  const methods: string[] = [];
  const seenMethods = new Set<string>();

  for (const resolved of resolvedOps) {
    const op = resolved.operation;
    if ((resolved.wrappers?.length ?? 0) > 0) {
      for (const wrapper of resolved.wrappers!) {
        const wrapperMethodName = methodName(wrapper.name);
        if (seenMethods.has(wrapperMethodName)) continue;
        seenMethods.add(wrapperMethodName);
        const paramsType = `${typeName(wrapper.name)}Params`;
        const params = resolveWrapperParams(wrapper, ctx);
        paramsStructs.push(renderWrapperParamsStruct(paramsType, op, wrapper, params, registry, ctx));
        methods.push(renderWrapperMethod(op, wrapper, params, paramsType, wrapperMethodName, ctx, registry));
      }
      continue;
    }

    const m = methodName(resolved.methodName);
    if (seenMethods.has(m)) continue;
    seenMethods.add(m);

    // URL-builder ops short-circuit: no params struct (just optional one with
    // the parameters as fields) but no HTTP-issuing methods.
    if (resolved.urlBuilder) {
      const paramsType = `${typeName(resolved.methodName)}Params`;
      const emptyParams = isEmptyParams(op, resolved);
      if (!emptyParams) {
        paramsStructs.push(renderParamsStruct(paramsType, op, resolved, registry, ctx, groupEmitter));
      }
      methods.push(renderUrlBuilderMethod(op, resolved, paramsType, m, emptyParams));
      continue;
    }

    const paramsType = `${typeName(resolved.methodName)}Params`;
    const emptyParams = isEmptyParams(op, resolved);
    if (!emptyParams) {
      paramsStructs.push(renderParamsStruct(paramsType, op, resolved, registry, ctx, groupEmitter));
    }
    methods.push(renderMethod(op, resolved, paramsType, m, emptyParams, registry));

    // Auto-paging variant driven by `op.pagination` IR metadata. URL-builder
    // and HTTP-less ops never qualify.
    const autoPaging = renderAutoPagingMethod(op, resolved, paramsType, m, ctx, registry);
    if (autoPaging) methods.push(autoPaging);
  }

  // The header is rendered after the operations so the imports can follow
  // what the file actually contains.
  const lines: string[] = [];
  lines.push('use crate::client::Client;');
  lines.push('#[allow(unused_imports)]');
  lines.push('use crate::enums::*;');
  lines.push('use crate::error::Error;');
  lines.push('#[allow(unused_imports)]');
  lines.push('use crate::models::*;');
  // Only the params structs name `Serialize` unqualified (the wrapper methods
  // that do so always ship with one; group types spell out `serde::Serialize`).
  // A mount whose operations take path parameters alone renders no params
  // struct, and the SDK's `clippy -D warnings` rejects the unused import.
  if (paramsStructs.length > 0) lines.push('use serde::Serialize;');
  lines.push('');
  lines.push(`pub struct ${struct}<'a> {`);
  lines.push("    pub(crate) client: &'a Client,");
  lines.push('}');
  lines.push('');

  // Group-related type definitions go between the file header and the params
  // structs so a single file's params can reference them by short name.
  const groupBlock = groupEmitter.render(ctx);
  if (groupBlock.length > 0) {
    lines.push(groupBlock);
    lines.push('');
  }

  for (const s of paramsStructs) {
    lines.push(s);
    lines.push('');
  }

  lines.push(`impl<'a> ${struct}<'a> {`);
  methods.forEach((mm, i) => {
    lines.push(mm);
    if (i < methods.length - 1) lines.push('');
  });
  lines.push('}');

  return lines.join('\n').replace(/\n+$/g, '\n');
}

// ─── Parameter-group emitter ────────────────────────────────────────────────
//
// A per-file collector that records each unique enum and synthetic body type
// requested across the file's operations, deduplicates them by structural key,
// and renders them in dependency order. The emitter is otherwise stateless so
// individual `renderParamsStruct` calls just stamp their request and reference
// the resulting Rust names.

export interface GroupEnumSpec {
  name: string;
  variants: Array<{
    name: string;
    fields: Array<{ rustName: string; wireName: string; rustType: string; optional: boolean }>;
  }>;
}

export interface SyntheticBodySpec {
  /** PascalCase type name (e.g. `CheckBody`). */
  name: string;
  /** Body model fields that survive after grouped-field removal. */
  flatFields: Array<{
    rustName: string;
    wireName: string;
    rustType: string;
    required: boolean;
    doc?: string;
  }>;
  /** `#[serde(flatten)]` fields, one per body parameter group. */
  flattenEnums: Array<{
    rustName: string;
    rustType: string;
    required: boolean;
    doc?: string;
  }>;
}

export class GroupEmitter {
  private enums: GroupEnumSpec[] = [];
  private bodies: SyntheticBodySpec[] = [];
  private seenEnums = new Set<string>();
  private seenBodies = new Set<string>();

  /** Register a parameter-group enum, returning the PascalCase Rust name. */
  registerEnum(group: ParameterGroup): string {
    const name = typeName(groupTypeBaseName(group));
    const variants = group.variants.map((v) => {
      const optionalNames = new Set(v.optionalParameters ?? []);
      // Optional members trail the required ones, matching every other
      // emitter's variant field order. Two filter passes keep the order
      // byte-identical to the required-only case when `optionalParameters` is
      // absent or empty.
      const orderedParams = [
        ...v.parameters.filter((p) => !optionalNames.has(p.name)),
        ...v.parameters.filter((p) => optionalNames.has(p.name)),
      ];
      return {
        name: typeName(v.name),
        fields: orderedParams.map((p) => {
          // A member not listed in `optionalParameters` is required within its
          // variant — picking the variant is the caller's commitment to supply
          // that much of the payload. Listed members are `Option<T>` and are
          // skipped on the wire when `None`.
          const optional = optionalNames.has(p.name);
          const base = rustTypeForGroupParam(p.type);
          return {
            rustName: fieldName(p.name),
            wireName: p.name,
            rustType: optional ? makeOptional(base) : base,
            optional,
          };
        }),
      };
    });
    if (!this.seenEnums.has(name)) {
      this.seenEnums.add(name);
      this.enums.push({ name, variants });
    }
    return name;
  }

  /** The registered parameter-group enum named `name`. */
  enumSpec(name: string): GroupEnumSpec | undefined {
    return this.enums.find((e) => e.name === name);
  }

  /** The registered synthetic body struct named `name`. */
  bodySpec(name: string): SyntheticBodySpec | undefined {
    return this.bodies.find((b) => b.name === name);
  }

  /** Register a synthetic body struct, returning its PascalCase Rust name. */
  registerBody(spec: SyntheticBodySpec): string {
    if (!this.seenBodies.has(spec.name)) {
      this.seenBodies.add(spec.name);
      this.bodies.push(spec);
    }
    return spec.name;
  }

  render(ctx: EmitterContext): string {
    const blocks: string[] = [];
    for (const e of this.enums) {
      const lines: string[] = [];
      lines.push('#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]');
      lines.push('#[serde(untagged)]');
      lines.push(`pub enum ${e.name} {`);
      for (const v of e.variants) {
        if (v.fields.length === 0) {
          lines.push(`    ${v.name},`);
          continue;
        }
        lines.push(`    ${v.name} {`);
        for (const f of v.fields) {
          // Optional members are omitted from the wire format when unset
          // rather than sent as null — same treatment optional flat fields get
          // on the synthetic body struct below.
          if (f.optional) {
            lines.push('        #[serde(skip_serializing_if = "Option::is_none")]');
          }
          if (f.rustName !== f.wireName) {
            lines.push(`        #[serde(rename = ${JSON.stringify(f.wireName)})]`);
          }
          lines.push(`        ${f.rustName}: ${f.rustType},`);
        }
        lines.push('    },');
      }
      lines.push('}');
      blocks.push(lines.join('\n'));
    }
    for (const b of this.bodies) {
      const lines: string[] = [];
      // Bodies need `Deserialize` too: the generated test harness builds
      // request stubs via `serde_json::from_str("{}")` and otherwise can't
      // refer to the synthetic type without breaking the fixture pipeline.
      const everythingOptional = b.flatFields.every((f) => !f.required) && b.flattenEnums.every((f) => !f.required);
      const baseDerives = 'Debug, Clone, serde::Serialize, serde::Deserialize';
      const derives = everythingOptional ? `${baseDerives}, Default` : baseDerives;
      lines.push(`#[derive(${derives})]`);
      lines.push(`pub struct ${b.name} {`);
      for (const f of b.flatFields) {
        if (f.doc) {
          for (const c of paramDocComment(f.doc)) lines.push(`    ${c}`);
        }
        if (f.required) {
          if (f.doc) lines.push('    ///');
          lines.push('    /// Required.');
        }
        if (!f.required) {
          lines.push('    #[serde(skip_serializing_if = "Option::is_none")]');
        }
        if (f.rustName !== f.wireName) {
          lines.push(`    #[serde(rename = ${JSON.stringify(f.wireName)})]`);
        }
        lines.push(`    pub ${f.rustName}: ${f.rustType},`);
      }
      for (const f of b.flattenEnums) {
        if (f.doc) {
          for (const c of paramDocComment(f.doc)) lines.push(`    ${c}`);
        }
        lines.push('    #[serde(flatten)]');
        if (!f.required) {
          lines.push('    #[serde(skip_serializing_if = "Option::is_none")]');
        }
        lines.push(`    pub ${f.rustName}: ${f.rustType},`);
      }
      lines.push('}');

      // Constructor for the synthetic body type. Mirrors the params struct's
      // ergonomic: required fields land as positional args, optional ones
      // default via `Default::default`.
      const allBodyFields = [...b.flatFields, ...b.flattenEnums];
      const required = allBodyFields.filter((f) => f.required);
      if (required.length > 0 || allBodyFields.length > 0) {
        const params = ctorParams(
          b.name,
          allBodyFields.map((f) => ({ name: f.rustName, rust: f.rustType, required: f.required })),
          ctx,
        );
        const paramByName = new Map(params.map((p) => [p.name, p]));
        const ctorArgs = params.map(ctorParamDecl).join(', ');
        const init: string[] = [];
        for (const f of allBodyFields) {
          const p = paramByName.get(f.rustName);
          if (p) {
            init.push(ctorParamInit(p));
          } else {
            init.push(`            ${f.rustName}: Default::default(),`);
          }
        }
        lines.push('');
        lines.push(`impl ${b.name} {`);
        lines.push(`    /// Construct a new \`${b.name}\` with the required fields set.`);
        lines.push(`    pub fn new(${ctorArgs}) -> Self {`);
        lines.push('        Self {');
        for (const l of init) lines.push(l);
        lines.push('        }');
        lines.push('    }');
        lines.push('}');
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
  }
}

/**
 * Render the base (non-`Option`) Rust type for a parameter-group variant
 * field. Picking a variant commits the caller to its payload, so a member's
 * own IR `required` flag is ignored and the type flows as `String` rather than
 * `Option<String>`; the enum-level choice is the one source of truth for "did
 * the caller pick this variant or not." Members the IR lists in the variant's
 * `optionalParameters` are the exception — `registerEnum` re-wraps those in
 * `Option<…>` so they can be left out of that payload.
 */
export function rustTypeForGroupParam(type: TypeRef): string {
  const rust = mapTypeRef(type);
  if (rust.startsWith('Option<')) return rust.slice('Option<'.length, -1);
  return rust;
}

/** Classify each parameter group on an op as "query" or "body". */
function classifyGroup(group: ParameterGroup, op: Operation): 'query' | 'body' {
  const queryNames = new Set(op.queryParams.map((qp) => qp.name));
  const allInQuery = group.variants.every((v) => v.parameters.every((p) => queryNames.has(p.name)));
  return allInQuery ? 'query' : 'body';
}

/** One field of an operation's params struct, in declaration order. */
export interface RustParamsField {
  fname: string;
  rust: string;
  required: boolean;
  /** Spec default materialized into `Default::default()` / `new(…)`. */
  defaultExpr: string | null;
  source:
    | { kind: 'param'; param: Parameter; isQuery: boolean }
    | { kind: 'group'; group: ParameterGroup; enumName: string }
    | { kind: 'body' };
}

/**
 * The fields of an operation's params struct: visible query, header and
 * cookie params, then query-side parameter groups, then the request body.
 * Body-side parameter groups fold into a synthetic body type registered on
 * `groupEmitter`. The Rust snippet emitter builds call sites from this plan.
 */
export function planParamsStruct(
  name: string,
  op: Operation,
  resolved: ResolvedOperation,
  registry: UnionRegistry,
  ctx: EmitterContext,
  groupEmitter: GroupEmitter,
): RustParamsField[] {
  const bodyRequired = isBodyRequired(op);
  const hidden = new Set<string>([...Object.keys(resolved.defaults ?? {}), ...(resolved.inferFromClient ?? [])]);
  const materializeSpecDefaults = !resolved.urlBuilder;

  // Names of params that belong to a parameter group; these are folded into
  // the enum field and must be omitted from the flat params struct.
  const queryGroupParamNames = new Set<string>();
  const bodyGroupParamNames = new Set<string>();
  const queryGroupFields: RustParamsField[] = [];
  const bodyGroupFields: Array<{
    name: string;
    rustType: string;
    required: boolean;
    doc?: string;
  }> = [];
  for (const group of op.parameterGroups ?? []) {
    const enumName = groupEmitter.registerEnum(group);
    const rustType = group.optional ? `Option<${enumName}>` : enumName;
    if (classifyGroup(group, op) === 'query') {
      for (const v of group.variants) for (const p of v.parameters) queryGroupParamNames.add(p.name);
      queryGroupFields.push({
        fname: fieldName(group.name),
        rust: rustType,
        required: !group.optional,
        defaultExpr: null,
        source: { kind: 'group', group, enumName },
      });
    } else {
      for (const v of group.variants) for (const p of v.parameters) bodyGroupParamNames.add(p.name);
      bodyGroupFields.push({ name: fieldName(group.name), rustType, required: !group.optional, doc: undefined });
    }
  }

  const fields: RustParamsField[] = [];
  const seen = new Set<string>();
  const planField = (p: Parameter, isQuery: boolean) => {
    if (hidden.has(p.name)) return;
    if (queryGroupParamNames.has(p.name)) return;
    const fname = fieldName(p.name);
    if (seen.has(fname)) return;
    seen.add(fname);
    let rust = mapTypeRef(p.type, {
      hint: `${name}${typeName(p.name)}`,
      registry,
    });
    if (!p.required && !rust.startsWith('Option<')) rust = makeOptional(rust);
    rust = applySecretRedaction(rust, p.name, p);
    // Spec-level defaults on HTTP params are materialized so
    // `Default::default()` and `new(…)` produce the documented value. URL
    // builders keep optional query params omitted unless the caller supplies
    // them, because the query string is the public redirect target.
    const defaultExpr =
      materializeSpecDefaults && p.default != null
        ? rustDefaultExpr(p.default, p.type, rust.startsWith('Option<'), ctx)
        : null;
    fields.push({
      fname,
      rust,
      required: !!p.required && !rust.startsWith('Option<'),
      defaultExpr,
      source: { kind: 'param', param: p, isQuery },
    });
  };

  for (const p of op.queryParams) planField(p, true);
  for (const p of op.headerParams) planField(p, false);
  for (const p of op.cookieParams ?? []) planField(p, false);

  // Query-side parameter group fields. Flattened so the encoder sees the
  // variant's own fields at the params struct's top level.
  fields.push(...queryGroupFields);

  if (op.requestBody) {
    let bodyType: string;
    if (bodyGroupFields.length > 0) {
      // Synthesise a body struct that replaces the grouped fields with a
      // flattened enum. The original body model keeps the flat optional
      // fields (it's shared with other consumers); the synthetic type is
      // op-local and serialises with the parameter group's variant in
      // strongly-typed form.
      bodyType = registerSyntheticBody(op, name, bodyGroupParamNames, bodyGroupFields, ctx, registry, groupEmitter);
    } else {
      bodyType = mapTypeRef(op.requestBody, { hint: `${name}Body`, registry });
    }
    if (!bodyRequired && !bodyType.startsWith('Option<')) {
      bodyType = makeOptional(bodyType);
    }
    fields.push({ fname: 'body', rust: bodyType, required: bodyRequired, defaultExpr: null, source: { kind: 'body' } });
  }
  return fields;
}

/**
 * Whether a params struct gets `Default`: derived when every field is optional
 * and no field has a spec-level default; a manual `impl Default` when some
 * do, since `Option<T>::default()` is `None`, not `Some(<spec default>)`.
 * Structs with a required field have no `Default`.
 */
export function paramsDefaultKind(
  fields: ReadonlyArray<{ required: boolean; defaultExpr: string | null }>,
): 'derive' | 'manual' | 'none' {
  if (fields.some((f) => f.required)) return 'none';
  return fields.some((f) => f.defaultExpr !== null) ? 'manual' : 'derive';
}

function renderParamsStruct(
  name: string,
  op: Operation,
  resolved: ResolvedOperation,
  registry: UnionRegistry,
  ctx: EmitterContext,
  groupEmitter: GroupEmitter,
): string {
  const bodyRequired = isBodyRequired(op);
  const fields = planParamsStruct(name, op, resolved, registry, ctx, groupEmitter);
  const fieldLines: string[] = [];
  for (const f of fields) {
    const { fname, rust } = f;
    if (f.source.kind === 'group') {
      fieldLines.push('    #[serde(flatten)]');
      if (!f.required) {
        fieldLines.push('    #[serde(skip_serializing_if = "Option::is_none")]');
      }
      fieldLines.push(`    pub ${fname}: ${rust},`);
      continue;
    }
    if (f.source.kind === 'body') {
      fieldLines.push('    /// Request body sent with this call.');
      if (bodyRequired) fieldLines.push('    ///');
      if (bodyRequired) fieldLines.push('    /// Required.');
      fieldLines.push('    #[serde(skip)]');
      fieldLines.push(`    pub body: ${rust},`);
      continue;
    }
    const { param: p, isQuery } = f.source;
    // Field-level documentation derived from the spec.
    const desc = p.description?.trim();
    if (desc) {
      for (const c of paramDocComment(desc)) fieldLines.push(`    ${c}`);
    }
    if (p.default != null) {
      if (desc) fieldLines.push('    ///');
      fieldLines.push(`    /// Defaults to \`${formatDefault(p.default)}\`.`);
    }
    if (p.required && !rust.startsWith('Option<')) {
      if (desc || p.default != null) fieldLines.push('    ///');
      fieldLines.push('    /// Required.');
    }
    if (rust.startsWith('Option<')) {
      fieldLines.push('    #[serde(skip_serializing_if = "Option::is_none")]');
    }
    // Vec query params with `style: form, explode: false` (the comma-joined
    // wire format) need a custom serializer — serde alone serialises Vec as
    // an array, which our query encoder unrolls into repeated keys.
    if (isQuery && p.explode === false && isVecType(rust)) {
      fieldLines.push(
        rust.startsWith('Option<')
          ? '    #[serde(serialize_with = "crate::query::serialize_comma_separated_opt")]'
          : '    #[serde(serialize_with = "crate::query::serialize_comma_separated")]',
      );
    }
    if (fname !== p.name) {
      fieldLines.push(`    #[serde(rename = ${JSON.stringify(p.name)})]`);
    }
    if (p.deprecated) fieldLines.push(`    ${deprecatedAttr(p.description, 'parameter')}`);
    fieldLines.push(`    pub ${fname}: ${rust},`);
  }

  const defaultKind = paramsDefaultKind(fields);
  const derives = defaultKind === 'derive' ? 'Debug, Clone, Default, Serialize' : 'Debug, Clone, Serialize';

  const out: string[] = [];
  if (fieldLines.length === 0) {
    out.push(`#[derive(${derives})]`, `pub struct ${name} {}`);
  } else {
    out.push(`#[derive(${derives})]`, `pub struct ${name} {`, ...fieldLines, '}');
  }

  // Manual `Default` impl when every field is optional but some have
  // spec-level defaults — `Default::default()` now returns those values
  // instead of `None`.
  if (defaultKind === 'manual') {
    const defaultInitLines = fields.map((f) => `            ${f.fname}: ${f.defaultExpr ?? 'Default::default()'},`);
    out.push('');
    out.push(`impl Default for ${name} {`);
    out.push('    #[allow(deprecated)]');
    out.push('    fn default() -> Self {');
    out.push('        Self {');
    out.push(...defaultInitLines);
    out.push('        }');
    out.push('    }');
    out.push('}');
  }

  // Generate `new(...)` constructor when there is at least one required field
  // but at least one optional field — gives callers a clear ergonomic entry
  // point without forcing them to spell out optional fields.
  const ctorFields = ctorParams(
    name,
    fields.map((f) => ({ name: f.fname, rust: f.rust, required: f.required })),
    ctx,
  );
  if (ctorFields.length > 0) {
    const ctorByName = new Map(ctorFields.map((p) => [p.name, p]));
    const ctorArgs = ctorFields.map(ctorParamDecl).join(', ');
    const initLines: string[] = [];
    for (const f of fields) {
      const p = ctorByName.get(f.fname);
      if (p) {
        // Use field-init shorthand when the parameter and field names match.
        initLines.push(ctorParamInit(p));
      } else {
        initLines.push(`            ${f.fname}: ${f.defaultExpr ?? 'Default::default()'},`);
      }
    }
    out.push('');
    out.push(`impl ${name} {`);
    out.push(`    /// Construct a new \`${name}\` with the required fields set.`);
    out.push('    #[allow(deprecated)]');
    out.push(`    pub fn new(${ctorArgs}) -> Self {`);
    out.push('        Self {');
    out.push(...initLines);
    out.push('        }');
    out.push('    }');
    out.push('}');
  }

  return out.join('\n');
}

/** True when a Rust type expression is a `Vec<…>` (or `Option<Vec<…>>`). */
function isVecType(rust: string): boolean {
  const inner = rust.startsWith('Option<') ? rust.slice('Option<'.length, -1) : rust;
  return inner.startsWith('Vec<');
}

/**
 * Build a synthetic body struct for an op that has body-side parameter
 * groups. The original body model can't be reused as-is because its grouped
 * fields are still flat optionals; the synthetic type swaps them for a
 * flattened enum so callers commit to one variant at construction time.
 */
function registerSyntheticBody(
  op: Operation,
  paramsName: string,
  bodyGroupParamNames: Set<string>,
  bodyGroupFields: Array<{
    name: string;
    rustType: string;
    required: boolean;
    doc?: string;
  }>,
  ctx: EmitterContext,
  registry: UnionRegistry,
  groupEmitter: GroupEmitter,
): string {
  // Resolve the original body model (only model-kind bodies can have body
  // groups in the spec; other shapes fall back to the model name directly).
  const bodyRef = op.requestBody;
  if (!bodyRef || bodyRef.kind !== 'model') {
    return mapTypeRef(bodyRef!, { hint: `${paramsName}Body`, registry });
  }
  const model = ctx.spec.models.find((m) => m.name === bodyRef.name);
  if (!model) {
    return typeName(bodyRef.name);
  }
  const name = `${paramsName}Body`;
  const flatFields = model.fields
    .filter((f) => !bodyGroupParamNames.has(f.name))
    .map((f) => {
      let rust = mapTypeRef(f.type, {
        hint: `${name}${typeName(f.name)}`,
        registry,
      });
      if (!f.required && !rust.startsWith('Option<')) rust = makeOptional(rust);
      rust = applySecretRedaction(rust, f.name, f, model.fields);
      return {
        // Domain identifier honors a `fieldHints` override (e.g. wire
        // `connection_type` → domain `type`); `wireName` keeps `f.name`, and
        // the `#[serde(rename = wireName)]` emitted in GroupEmitter.render
        // fires whenever the two differ.
        rustName: domainFieldName(f),
        wireName: f.name,
        rustType: rust,
        required: !!f.required && !rust.startsWith('Option<'),
        doc: f.description,
      };
    });
  const flattenEnums = bodyGroupFields.map((g) => ({
    rustName: g.name,
    rustType: g.rustType,
    required: g.required,
    doc: g.doc,
  }));
  return groupEmitter.registerBody({ name, flatFields, flattenEnums });
}

/** Constructor parameter type — accept `impl Into<String>` for ergonomic strings. */
function ctorParamType(rust: string): string {
  if (rust === 'String') return 'impl Into<String>';
  if (rust === 'crate::SecretString') return 'impl Into<crate::SecretString>';
  return rust;
}

function ctorParamConvert(rust: string, name: string): string {
  if (rust === 'String') return `${name}.into()`;
  if (rust === 'crate::SecretString') return `${name}.into()`;
  return name;
}

/** A field as the three `new()` call sites describe it, normalized. */
export interface CtorField {
  name: string;
  rust: string;
  required: boolean;
}

/** One `new()` parameter: a currently-required field, or one retained from the baseline. */
export interface CtorParam {
  name: string;
  rust: string;
  /** True when the field is optional now but was a `new()` parameter before. */
  retained: boolean;
}

/**
 * Decide `new()`'s parameter list for `typeName`.
 *
 * Taking only the currently-required fields makes arity a function of
 * requiredness, and the backend flips required -> optional routinely. Each flip
 * silently deleted the argument and renumbered the rest, so `Params::new(code)`
 * stopped compiling and — worse — a call that still compiled could rebind its
 * remaining arguments to the wrong parameters. When the last required field
 * flipped, `new()` disappeared entirely.
 *
 * When a baseline surface is available, any field that was a `new()` parameter
 * before is kept, in its original position, typed `impl Into<Option<T>>` so
 * both the old `new(x)` and a new `new(None)` compile. Newly-required fields
 * append after the baseline ones — never interleaved, which would renumber.
 *
 * Without a baseline (`--api-surface` not passed, or a type the baseline has
 * never seen) this degrades to the previous required-only behaviour.
 */
export function ctorParams(typeName: string, fields: CtorField[], ctx: EmitterContext): CtorParam[] {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const required = fields.filter((f) => f.required);

  const baselineParams = baselineMethodParams(ctx, typeName, 'new');
  if (!baselineParams || baselineParams.length === 0) {
    return required.map((f) => ({ name: f.name, rust: f.rust, retained: false }));
  }

  const params: CtorParam[] = [];
  const taken = new Set<string>();

  // Baseline order first, so nothing that already existed can move.
  for (const prior of baselineParams) {
    const field = byName.get(prior.name);
    // Genuinely gone from the spec — a real removal, and still breaking.
    if (!field) continue;
    params.push({ name: field.name, rust: field.rust, retained: !field.required });
    taken.add(field.name);
  }

  // Fields that became required since the baseline, appended in field order.
  for (const f of required) {
    if (!taken.has(f.name)) params.push({ name: f.name, rust: f.rust, retained: false });
  }

  return params;
}

/** `Option<T>` -> `T`; anything else unchanged. */
function unwrapOption(rust: string): string {
  return rust.startsWith('Option<') && rust.endsWith('>') ? rust.slice('Option<'.length, -1) : rust;
}

/**
 * Signature fragment for one `new()` parameter.
 *
 * A retained parameter keeps the type it had while the field was required —
 * `Option<String>` declares `impl Into<String>`, not `impl Into<Option<String>>`.
 * The latter looks more permissive but is strictly narrower in practice: std
 * has `From<T> for Option<T>` but no `From<&str> for Option<String>`, so
 * `new("code")` — which compiled against the baseline — would stop compiling,
 * defeating the point of retaining the parameter at all.
 *
 * The cost is that `new()` cannot pass `None` for a retained field. That is
 * exactly the baseline behaviour (the field was required then), and callers who
 * want to omit it can construct via the struct literal and `Default`.
 */
function ctorParamDecl(p: CtorParam): string {
  return `${p.name}: ${ctorParamType(p.retained ? unwrapOption(p.rust) : p.rust)}`;
}

/** Field-initializer fragment for one `new()` parameter. */
function ctorParamInit(p: CtorParam): string {
  if (p.retained) {
    // The field is `Option<T>` now, so wrap what the caller passed.
    const inner = unwrapOption(p.rust);
    return `            ${p.name}: Some(${ctorParamConvert(inner, p.name)}),`;
  }
  const value = ctorParamConvert(p.rust, p.name);
  return value === p.name ? `            ${p.name},` : `            ${p.name}: ${value},`;
}

/**
 * Detect a non-default per-operation security requirement (e.g. SSO's
 * `get_profile` requires an OAuth access token rather than the WorkOS API
 * key). Returns the snake_case parameter name to use for the override.
 */
export function bearerOverrideToken(op: Operation): string | null {
  const override = bearerOverrideScheme(op);
  if (override === null) return null;
  return fieldName(override);
}

/**
 * Attributes for a deprecated method that delegates to a deprecated sibling
 * (`foo` → `foo_with_options`, `foo_auto_paging` → `foo`). rustc still lints
 * the inner call even though the caller is deprecated itself, and the SDK's
 * `cargo clippy -D warnings` turns that lint into a build failure.
 */
function deprecatedDelegatorAttrs(op: Operation): string[] {
  return [`    ${deprecatedAttr(operationDoc(op), 'operation')}`, '    #[allow(deprecated)]'];
}

function renderMethod(
  op: Operation,
  resolved: ResolvedOperation,
  paramsType: string,
  method: string,
  emptyParams: boolean,
  registry: UnionRegistry,
): string {
  const plan = planOperation(op);
  const segments = parsePathTemplate(op.path);
  const pathArgList = op.pathParams.map((p) => `${methodName(p.name)}: &str`);
  const pathArgNames = op.pathParams.map((p) => methodName(p.name));

  const returnType = renderResponseType(op, registry);
  const bodyRequired = isBodyRequired(op);
  const tokenParam = bearerOverrideToken(op);

  const sig: string[] = [];

  // Convenience method — no per-request options. Delegates to `_with_options`.
  for (const line of methodDocLines(op)) sig.push(`    ${line}`);
  if (op.deprecated) sig.push(...deprecatedDelegatorAttrs(op));
  const argsConvenience = [
    '&self',
    ...pathArgList,
    ...(emptyParams ? [] : [`params: ${paramsType}`]),
    ...(tokenParam ? [`${tokenParam}: impl Into<String>`] : []),
  ];
  const convenienceSig = `    pub async fn ${method}(${argsConvenience.join(', ')}) -> Result<${returnType}, Error> {`;
  if (convenienceSig.length <= 100) {
    sig.push(convenienceSig);
  } else {
    sig.push(`    pub async fn ${method}(`);
    for (const arg of argsConvenience) sig.push(`        ${arg},`);
    sig.push(`    ) -> Result<${returnType}, Error> {`);
  }
  const delegateArgs = [
    ...pathArgNames,
    ...(emptyParams ? [] : ['params']),
    ...(tokenParam ? [tokenParam] : []),
    'None',
  ].join(', ');
  sig.push(`        self.${method}_with_options(${delegateArgs}).await`);
  sig.push('    }');
  sig.push('');

  // `_with_options` variant — per-request idempotency keys, custom headers, etc.
  sig.push(`    /// Variant of [\`Self::${method}\`] that accepts per-request [\`crate::RequestOptions\`].`);
  if (op.deprecated) sig.push(`    ${deprecatedAttr(operationDoc(op), 'operation')}`);
  const argsOpts = [
    '&self',
    ...pathArgList,
    ...(emptyParams ? [] : [`params: ${paramsType}`]),
    ...(tokenParam ? [`${tokenParam}: impl Into<String>`] : []),
    'options: Option<&crate::RequestOptions>',
  ];
  const optsSig = `    pub async fn ${method}_with_options(${argsOpts.join(', ')}) -> Result<${returnType}, Error> {`;
  if (optsSig.length <= 100) {
    sig.push(optsSig);
  } else {
    sig.push(`    pub async fn ${method}_with_options(`);
    for (const arg of argsOpts) sig.push(`        ${arg},`);
    sig.push(`    ) -> Result<${returnType}, Error> {`);
  }

  const pathFormat = segments
    .map((s) => (s.kind === 'literal' ? s.value : `{${methodName(s.name as string)}}`))
    .join('');
  const pathHasParams = segments.some((s) => s.kind === 'param');

  if (pathHasParams) {
    for (const p of op.pathParams) {
      const n = methodName(p.name);
      sig.push(`        let ${n} = crate::client::path_segment(${n});`);
    }
    sig.push(`        let path = format!(${JSON.stringify(pathFormat)});`);
  } else {
    sig.push(`        let path = ${JSON.stringify(pathFormat)}.to_string();`);
  }

  sig.push(`        let method = http::Method::${op.httpMethod.toUpperCase()};`);

  // Bearer override: build a one-off `RequestOptions` that re-merges any
  // caller-supplied options with the override Authorization header. Done
  // inline so the call site can keep using the standard request helpers.
  if (tokenParam) {
    sig.push(`        let ${tokenParam}: String = ${tokenParam}.into();`);
    sig.push(`        let auth = http::HeaderValue::from_str(&format!("Bearer {${tokenParam}}"))`);
    sig.push(`            .map_err(|e| Error::Builder(format!("invalid bearer token: {e}")))?;`);
    sig.push('        let mut merged = options.cloned().unwrap_or_default();');
    sig.push('        merged.extra_headers.push((http::header::AUTHORIZATION, auth));');
    sig.push('        let options = Some(&merged);');
  }

  // For empty-params endpoints, pass `&()` as the (empty) query — `()`
  // serialises to nothing under serde, matching the previous empty-struct
  // behaviour without surfacing the struct in the public API.
  const queryRef = emptyParams ? '&()' : '&params';
  const emptyResp = isEmptyResponse(op);
  const bodyMethod = emptyResp ? 'request_with_body_opts_empty' : 'request_with_body_opts';
  const queryMethod = emptyResp ? 'request_with_query_opts_empty' : 'request_with_query_opts';

  if (op.requestBody) {
    sig.push('        self.client');
    if (bodyRequired) {
      sig.push(`            .${bodyMethod}(method, &path, ${queryRef}, Some(&params.body), options)`);
    } else {
      sig.push(`            .${bodyMethod}(method, &path, ${queryRef}, params.body.as_ref(), options)`);
    }
    sig.push('            .await');
  } else {
    sig.push('        self.client');
    sig.push(`            .${queryMethod}(method, &path, ${queryRef}, options)`);
    sig.push('            .await');
  }

  sig.push('    }');

  void plan;
  void resolved;
  return sig.join('\n');
}

/**
 * Render a URL-builder method. URL-builder ops (e.g. `GET /sso/authorize`,
 * `GET /sso/logout`) issue no HTTP request — they format a redirect URL the
 * application sends the user to. Generated methods return `Result<String,
 * Error>` because percent-encoding the query string can still fail.
 */
function renderUrlBuilderMethod(
  op: Operation,
  resolved: ResolvedOperation,
  paramsType: string,
  method: string,
  emptyParams: boolean,
): string {
  const segments = parsePathTemplate(op.path);
  const pathArgList = op.pathParams.map((p) => `${methodName(p.name)}: &str`);
  const pathArgNames = op.pathParams.map((p) => methodName(p.name));

  const sig: string[] = [];
  for (const line of methodDocLines(op)) sig.push(`    ${line}`);
  if (op.deprecated) sig.push(`    ${deprecatedAttr(operationDoc(op), 'operation')}`);
  const args = ['&self', ...pathArgList, ...(emptyParams ? [] : [`params: ${paramsType}`])];
  const headSig = `    pub fn ${method}(${args.join(', ')}) -> Result<String, Error> {`;
  if (headSig.length <= 100) {
    sig.push(headSig);
  } else {
    sig.push(`    pub fn ${method}(`);
    for (const arg of args) sig.push(`        ${arg},`);
    sig.push('    ) -> Result<String, Error> {');
  }

  const pathFormat = segments
    .map((s) => (s.kind === 'literal' ? s.value : `{${methodName(s.name as string)}}`))
    .join('');
  const pathHasParams = segments.some((s) => s.kind === 'param');

  if (pathHasParams) {
    for (const p of op.pathParams) {
      const n = methodName(p.name);
      sig.push(`        let ${n} = crate::client::path_segment(${n});`);
    }
    sig.push(`        let path = format!(${JSON.stringify(pathFormat)});`);
  } else {
    sig.push(`        let path = ${JSON.stringify(pathFormat)}.to_string();`);
  }

  // Bake constant defaults + inferred client fields directly into the query.
  // The runtime helper handles encoding, including arrays and flatten-enum
  // groups, so we just hand it whatever serde produces from `params`.
  const defaults = (resolved.defaults ?? {}) as Record<string, string | number | boolean>;
  const inferred = resolved.inferFromClient ?? [];
  const hasDefaults = Object.keys(defaults).length > 0 || inferred.length > 0;
  if (hasDefaults) {
    sig.push('        let mut overlay = serde_json::Map::new();');
    for (const [k, v] of Object.entries(defaults)) {
      sig.push(`        overlay.insert(${JSON.stringify(k)}.to_string(), serde_json::json!(${JSON.stringify(v)}));`);
    }
    for (const k of inferred) {
      if (k === 'client_secret') {
        sig.push(`        let client_secret = ${clientSecretExpression(method)};`);
        sig.push('        if let Some(client_secret) = client_secret {');
        sig.push(
          `            overlay.insert(${JSON.stringify(k)}.to_string(), serde_json::Value::String(client_secret.to_string()));`,
        );
        sig.push('        }');
        continue;
      }
      sig.push(
        `        overlay.insert(${JSON.stringify(k)}.to_string(), serde_json::Value::String(${clientFieldExpression(k)}.to_string()));`,
      );
    }
    if (!emptyParams) {
      sig.push('        let params_value = serde_json::to_value(&params)');
      sig.push('            .map_err(|e| Error::Builder(format!("query encode failed: {e}")))?;');
      sig.push('        if let serde_json::Value::Object(map) = params_value {');
      sig.push('            for (k, v) in map { overlay.insert(k, v); }');
      sig.push('        }');
    }
    sig.push('        let merged = serde_json::Value::Object(overlay);');
    sig.push('        let qs = crate::query::encode_query(&merged)?;');
  } else if (!emptyParams) {
    sig.push('        let qs = crate::query::encode_query(&params)?;');
  } else {
    sig.push('        let qs = String::new();');
  }

  sig.push('        let url = if qs.is_empty() {');
  sig.push('            format!("{}{}", self.client.base_url(), path)');
  sig.push('        } else {');
  sig.push('            format!("{}{}?{}", self.client.base_url(), path, qs)');
  sig.push('        };');
  sig.push('        Ok(url)');
  sig.push('    }');

  // Unused path params would otherwise warn; keep them in scope.
  void pathArgNames;
  return sig.join('\n');
}

/**
 * Generate a `<method>_auto_paging` helper from `op.pagination`. Returns null
 * when the operation isn't paginated, when the strategy isn't `cursor`, or
 * when the response model lacks the expected `data` / pagination-cursor
 * fields (defensive — the IR shouldn't produce that combination today).
 */
function renderAutoPagingMethod(
  op: Operation,
  resolved: ResolvedOperation,
  paramsType: string,
  method: string,
  ctx: EmitterContext,
  registry: UnionRegistry,
): string | null {
  if (!op.pagination) return null;
  // Only cursor pagination is implemented today; offset / link-header would
  // need a different stream wrapper.
  if (op.pagination.strategy !== 'cursor') return null;
  if (resolved.urlBuilder) return null;

  const cursorParam = op.pagination.param;
  const dataPath = op.pagination.dataPath ?? 'data';
  let itemType: string;

  if (op.response.kind === 'model') {
    const responseModel = ctx.spec.models.find((m) => m.name === (op.response as { name: string }).name);
    if (!responseModel) return null;

    const dataField = responseModel.fields.find((f) => f.name === dataPath);
    if (!dataField || dataField.type.kind !== 'array') return null;
    const listMetadataField = responseModel.fields.find((f) => f.name === 'list_metadata');
    if (!listMetadataField || listMetadataField.type.kind !== 'model') return null;

    // The response cursor lives on the list-metadata model under the same name
    // as the request param. Bail if it doesn't — that would mean a spec/IR
    // mismatch and a hand-written wrapper is safer than a broken generated one.
    const metadataModel = ctx.spec.models.find((m) => m.name === (listMetadataField.type as { name: string }).name);
    if (!metadataModel) return null;
    if (!metadataModel.fields.some((f) => f.name === cursorParam)) return null;

    // The IR's `pagination.itemType` is the response wrapper model (e.g.
    // `OrganizationList`), so reach into the model's `data: Vec<T>` field to
    // pull out the actual element type.
    itemType = mapTypeRef(dataField.type.items, { registry });
  } else if (isInlineEnvelopeList(op) && cursorParam === 'after') {
    // Inline-envelope responses decode into `crate::pagination::Page<T>`,
    // which declares `data` + `list_metadata.after` by construction — only
    // the request-side cursor param needs to exist.
    if (!op.queryParams.some((p) => p.name === cursorParam)) return null;
    itemType = mapTypeRef((op.response as { items: TypeRef }).items, { registry });
  } else {
    return null;
  }

  const cursorField = fieldName(cursorParam);
  const dataAccessor = fieldName(dataPath);
  // A caller-supplied opposite cursor (`before` when paging on `after`) only
  // applies to the first page; replaying it next to the new cursor asks the
  // API for a conflicting window.
  const oppositeCursor = oppositeCursorParam(op, resolved, cursorParam);

  // Path args are taken by owned `String` so the returned stream borrows
  // nothing but `&self`.
  const pathArgList = op.pathParams.map((p) => `${methodName(p.name)}: impl Into<String>`);
  const pathArgNames = op.pathParams.map((p) => methodName(p.name));

  const sig: string[] = [];
  sig.push('');
  sig.push(`    /// Returns an async [\`futures_util::Stream\`] that yields every \`${itemType}\``);
  sig.push(`    /// across all pages, advancing the \`${cursorParam}\` cursor under the hood.`);
  sig.push('    ///');
  sig.push('    /// ```ignore');
  sig.push('    /// use futures_util::TryStreamExt;');
  sig.push(`    /// let all: Vec<${itemType}> = self`);
  sig.push(`    ///     .${method}_auto_paging(${[...pathArgNames, 'params'].join(', ')})`);
  sig.push('    ///     .try_collect()');
  sig.push('    ///     .await?;');
  sig.push('    /// ```');
  // The closure assigns the cursor fields of the params struct. rustc lints an
  // assignment to a `#[deprecated]` field, and `cargo clippy -D warnings` then
  // fails the SDK build.
  const assignsDeprecatedField = [cursorParam, oppositeCursor].some(
    (name) => name !== null && op.queryParams.some((p) => p.name === name && p.deprecated),
  );
  if (op.deprecated) sig.push(...deprecatedDelegatorAttrs(op));
  else if (assignsDeprecatedField) sig.push('    #[allow(deprecated)]');

  const argsAll = ['&self', ...pathArgList, `params: ${paramsType}`];
  const optsSig = `    pub fn ${method}_auto_paging(${argsAll.join(', ')}) -> impl futures_util::Stream<Item = Result<${itemType}, Error>> + '_ {`;
  if (optsSig.length <= 110) {
    sig.push(optsSig);
  } else {
    sig.push(`    pub fn ${method}_auto_paging(`);
    for (const arg of argsAll) sig.push(`        ${arg},`);
    sig.push(`    ) -> impl futures_util::Stream<Item = Result<${itemType}, Error>> + '_ {`);
  }

  for (const n of pathArgNames) {
    sig.push(`        let ${n}: String = ${n}.into();`);
  }
  sig.push('        crate::pagination::auto_paginate_pages(move |after| {');
  for (const n of pathArgNames) sig.push(`            let ${n} = ${n}.clone();`);
  sig.push('            let mut params = params.clone();');
  // The runtime gives `None` on the first call. The params of the caller go
  // out unchanged then, so a cursor that the caller set selects the first page.
  sig.push('            if after.is_some() {');
  if (oppositeCursor) sig.push(`                params.${fieldName(oppositeCursor)} = None;`);
  sig.push(`                params.${cursorField} = after;`);
  sig.push('            }');
  sig.push('            async move {');
  const callArgs = [...pathArgNames.map((n) => `&${n}`), 'params'].join(', ');
  sig.push(`                let page = self.${method}(${callArgs}).await?;`);
  sig.push(`                Ok((page.${dataAccessor}, page.list_metadata.${cursorField}))`);
  sig.push('            }');
  sig.push('        })');
  sig.push('    }');

  return sig.join('\n');
}

/**
 * The optional query param that pages in the opposite direction of `cursorParam`
 * (`before` for `after` and vice versa), or null when the operation has none.
 */
function oppositeCursorParam(op: Operation, resolved: ResolvedOperation, cursorParam: string): string | null {
  const opposite = cursorParam === 'after' ? 'before' : cursorParam === 'before' ? 'after' : null;
  if (!opposite) return null;
  // Same exclusions as `planParamsStruct`: hidden or grouped params have no field.
  if (Object.keys(resolved.defaults ?? {}).includes(opposite)) return null;
  if ((resolved.inferFromClient ?? []).includes(opposite)) return null;
  for (const group of op.parameterGroups ?? []) {
    if (group.variants.some((v) => v.parameters.some((p) => p.name === opposite))) return null;
  }
  return op.queryParams.some((p) => p.name === opposite && !p.required) ? opposite : null;
}

/** One field of a wrapper method's params struct. */
export interface RustWrapperParamsField {
  fname: string;
  rust: string;
  required: boolean;
  defaultExpr: string | null;
  param: ResolvedWrapperParam;
}

/** The fields of a wrapper method's params struct, in declaration order. */
export function planWrapperParamsStruct(
  name: string,
  params: ResolvedWrapperParam[],
  registry: UnionRegistry,
  ctx: EmitterContext,
): RustWrapperParamsField[] {
  const fields: RustWrapperParamsField[] = [];
  const seen = new Set<string>();
  for (const rp of params) {
    const fname = fieldName(rp.paramName);
    if (seen.has(fname)) continue;
    seen.add(fname);
    let rust: string;
    if (rp.field) {
      rust = mapTypeRef(rp.field.type, {
        hint: `${name}${typeName(rp.paramName)}`,
        registry,
      });
    } else {
      rust = 'String';
    }
    if (rp.isOptional && !rust.startsWith('Option<')) rust = makeOptional(rust);
    rust = applySecretRedaction(rust, rp.paramName, rp.field ?? undefined);
    const fieldDefault = rp.field?.default;
    const required = !rp.isOptional && !rust.startsWith('Option<');
    const defaultExpr =
      fieldDefault != null && rp.field
        ? rustDefaultExpr(fieldDefault, rp.field.type, rust.startsWith('Option<'), ctx)
        : null;
    fields.push({ fname, rust, required, defaultExpr, param: rp });
  }
  return fields;
}

function renderWrapperParamsStruct(
  name: string,
  _op: Operation,
  _wrapper: ResolvedWrapper,
  params: ResolvedWrapperParam[],
  registry: UnionRegistry,
  ctx: EmitterContext,
): string {
  const fields = planWrapperParamsStruct(name, params, registry, ctx);
  const fieldLines: string[] = [];
  for (const { fname, rust, required, param: rp } of fields) {
    const desc = rp.field?.description?.trim();
    if (desc) {
      for (const c of paramDocComment(desc)) fieldLines.push(`    ${c}`);
    }
    const fieldDefault = rp.field?.default;
    if (fieldDefault != null) {
      if (desc) fieldLines.push('    ///');
      fieldLines.push(`    /// Defaults to \`${formatDefault(fieldDefault)}\`.`);
    }
    if (required) {
      if (desc || fieldDefault != null) fieldLines.push('    ///');
      fieldLines.push('    /// Required.');
    }
    if (rust.startsWith('Option<')) {
      fieldLines.push('    #[serde(skip_serializing_if = "Option::is_none")]');
    }
    if (fname !== rp.paramName) {
      fieldLines.push(`    #[serde(rename = ${JSON.stringify(rp.paramName)})]`);
    }
    fieldLines.push(`    pub ${fname}: ${rust},`);
  }

  // Mirror the regular params struct: derive `Default` only when every field
  // is optional and no field carries a spec-level default; spec defaults need
  // a manual `impl Default` (Option<T>::default() is None).
  const defaultKind = paramsDefaultKind(fields);
  const derives = defaultKind === 'derive' ? 'Debug, Clone, Default, Serialize' : 'Debug, Clone, Serialize';

  const out: string[] = [];
  if (fieldLines.length === 0) {
    out.push(`#[derive(${derives})]`, `pub struct ${name} {}`);
  } else {
    out.push(`#[derive(${derives})]`, `pub struct ${name} {`, ...fieldLines, '}');
  }

  if (defaultKind === 'manual') {
    const defaultInitLines = fields.map((f) => `            ${f.fname}: ${f.defaultExpr ?? 'Default::default()'},`);
    out.push('');
    out.push(`impl Default for ${name} {`);
    out.push('    fn default() -> Self {');
    out.push('        Self {');
    out.push(...defaultInitLines);
    out.push('        }');
    out.push('    }');
    out.push('}');
  }

  const wrapperCtorFields = ctorParams(
    name,
    fields.map((f) => ({ name: f.fname, rust: f.rust, required: f.required })),
    ctx,
  );
  if (wrapperCtorFields.length > 0) {
    const ctorByName = new Map(wrapperCtorFields.map((p) => [p.name, p]));
    const ctorArgs = wrapperCtorFields.map(ctorParamDecl).join(', ');
    const initLines: string[] = [];
    for (const f of fields) {
      const p = ctorByName.get(f.fname);
      if (p) {
        initLines.push(ctorParamInit(p));
      } else {
        initLines.push(`            ${f.fname}: ${f.defaultExpr ?? 'Default::default()'},`);
      }
    }
    out.push('');
    out.push(`impl ${name} {`);
    out.push(`    /// Construct a new \`${name}\` with the required fields set.`);
    out.push(`    pub fn new(${ctorArgs}) -> Self {`);
    out.push('        Self {');
    out.push(...initLines);
    out.push('        }');
    out.push('    }');
    out.push('}');
  }

  return out.join('\n');
}

function renderWrapperMethod(
  op: Operation,
  wrapper: ResolvedWrapper,
  params: ResolvedWrapperParam[],
  paramsType: string,
  method: string,
  ctx: EmitterContext,
  registry: UnionRegistry,
): string {
  const segments = parsePathTemplate(op.path);
  const pathArgList = op.pathParams.map((p) => `${methodName(p.name)}: &str`);
  const pathArgNames = op.pathParams.map((p) => methodName(p.name));
  const responseRef = wrapperResponseRef(wrapper, ctx);
  const returnType = responseRef ? mapTypeRef(responseRef, { registry }) : renderResponseType(op, registry);

  const sig: string[] = [];
  const docLines: string[] = [];
  const desc = (operationDoc(op) ?? '').trim();
  if (desc) {
    for (const raw of desc.split('\n')) {
      const t = raw.trim();
      docLines.push(t.length === 0 ? '    ///' : `    /// ${t}`);
    }
  } else {
    docLines.push(`    /// ${op.httpMethod.toUpperCase()} ${op.path} (${wrapper.name})`);
  }

  // Convenience method — delegates to `_with_options`.
  sig.push(...docLines);
  if (op.deprecated) sig.push(...deprecatedDelegatorAttrs(op));
  const argsConvenience = ['&self', ...pathArgList, `params: ${paramsType}`];
  const convenienceSig = `    pub async fn ${method}(${argsConvenience.join(', ')}) -> Result<${returnType}, Error> {`;
  if (convenienceSig.length <= 100) {
    sig.push(convenienceSig);
  } else {
    sig.push(`    pub async fn ${method}(`);
    for (const arg of argsConvenience) sig.push(`        ${arg},`);
    sig.push(`    ) -> Result<${returnType}, Error> {`);
  }
  const delegateArgs = [...pathArgNames, 'params', 'None'].join(', ');
  sig.push(`        self.${method}_with_options(${delegateArgs}).await`);
  sig.push('    }');
  sig.push('');

  // `_with_options` variant.
  sig.push(`    /// Variant of [\`Self::${method}\`] that accepts per-request [\`crate::RequestOptions\`].`);
  if (op.deprecated) sig.push(`    ${deprecatedAttr(operationDoc(op), 'operation')}`);
  const argsOpts = ['&self', ...pathArgList, `params: ${paramsType}`, 'options: Option<&crate::RequestOptions>'];
  const optsSig = `    pub async fn ${method}_with_options(${argsOpts.join(', ')}) -> Result<${returnType}, Error> {`;
  if (optsSig.length <= 100) {
    sig.push(optsSig);
  } else {
    sig.push(`    pub async fn ${method}_with_options(`);
    for (const arg of argsOpts) sig.push(`        ${arg},`);
    sig.push(`    ) -> Result<${returnType}, Error> {`);
  }

  const pathFormat = segments
    .map((s) => (s.kind === 'literal' ? s.value : `{${methodName(s.name as string)}}`))
    .join('');
  const pathHasParams = segments.some((s) => s.kind === 'param');

  if (pathHasParams) {
    for (const p of op.pathParams) {
      const n = methodName(p.name);
      sig.push(`        let ${n} = crate::client::path_segment(${n});`);
    }
    sig.push(`        let path = format!(${JSON.stringify(pathFormat)});`);
  } else {
    sig.push(`        let path = ${JSON.stringify(pathFormat)}.to_string();`);
  }

  sig.push(`        let method = http::Method::${op.httpMethod.toUpperCase()};`);

  // Build the JSON body inline: defaults + each exposed param. inferFromClient
  // fields (read from the client at request time) are added afterwards, and
  // only when non-empty — a client configured without an API key (e.g. a
  // public client running a PKCE flow) must omit `client_secret` entirely
  // rather than send `""`, which the API rejects. Mirrors the Go emitter's
  // `omitempty` on inferred fields. `client_secret` comes from the client's
  // accessor, whose `None` is that omission and whose error ends the call
  // before a request is made.
  const inferredFields = wrapper.inferFromClient ?? [];
  sig.push(`        let ${inferredFields.length > 0 ? 'mut ' : ''}body = serde_json::json!({`);
  for (const [k, v] of Object.entries(wrapper.defaults ?? {})) {
    sig.push(`            ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  }
  for (const rp of params) {
    sig.push(`            ${JSON.stringify(rp.paramName)}: params.${fieldName(rp.paramName)},`);
  }
  sig.push('        });');
  for (const k of inferredFields) {
    if (k === 'client_secret') {
      sig.push(`        let client_secret = ${clientSecretExpression(method)};`);
      sig.push('        if let Some(client_secret) = client_secret {');
      sig.push(`            body[${JSON.stringify(k)}] = serde_json::Value::String(client_secret.to_string());`);
      sig.push('        }');
      continue;
    }
    const expr = clientFieldExpression(k);
    sig.push(`        if !${expr}.is_empty() {`);
    sig.push(`            body[${JSON.stringify(k)}] = serde_json::Value::String(${expr}.to_string());`);
    sig.push('        }');
  }

  sig.push('        #[derive(Serialize)]');
  sig.push('        struct EmptyQuery {}');
  sig.push('        self.client');
  sig.push('            .request_with_body_opts(method, &path, &EmptyQuery {}, Some(&body), options)');
  sig.push('            .await');
  sig.push('    }');

  return sig.join('\n');
}

/**
 * Rust expression for reading a client-config field at request time. Mirrors
 * the Go emitter's `clientFieldExpression`. Throws on unknown fields rather
 * than falling back to an empty literal: with the `if !expr.is_empty()` guard
 * in `renderWrapperMethod`, an empty literal would silently drop the field from
 * every request body (and emit dead `if !"".is_empty()` Rust). Failing loud at
 * generation time surfaces a missing case instead of shipping a broken SDK.
 */
function clientFieldExpression(field: string): string {
  switch (field) {
    case 'client_id':
      return 'self.client.client_id()';
    default:
      throw new Error(
        `Rust emitter: no client-config accessor for inferFromClient field "${field}". ` +
          'Add a case to clientFieldExpression.',
      );
  }
}

/**
 * Rust expression for the `client_secret` an operation sends from client
 * config: `Option<&str>` after `?`. Generated code never reads the client's
 * API key for it directly. The hand-written
 * `Client::client_secret(&self, method: &str) -> Result<Option<&str>, Error>`
 * returns the API key, `None` for a client that has none and may leave the
 * field out, or an error for a client that cannot make the call at all.
 *
 * @param method Rust method name, used by the accessor in its error message.
 */
function clientSecretExpression(method: string): string {
  return `self.client.client_secret(${JSON.stringify(method)})?`;
}

/** Multi-line `///` doc comment from a free-form description. */
function paramDocComment(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => `/// ${l}`);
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

/**
 * Render a spec-level default value as a Rust expression suitable for an
 * `impl Default` body or a `new(…)` initialiser. When `isOptional` is true the
 * result is wrapped in `Some(…)` so it matches an `Option<T>` field.
 *
 * Returns `null` for types/values the emitter doesn't know how to materialise
 * — caller falls back to `Default::default()`.
 */
function rustDefaultExpr(value: unknown, ref: TypeRef, isOptional: boolean, ctx: EmitterContext): string | null {
  if (ref.kind === 'nullable') {
    return rustDefaultExpr(value, ref.inner, isOptional, ctx);
  }

  let expr: string | null = null;
  switch (ref.kind) {
    case 'primitive':
      if (ref.type === 'integer' && typeof value === 'number' && Number.isFinite(value)) {
        expr = String(Math.trunc(value));
      } else if (ref.type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
        // Floats need a decimal point so the literal parses as `f64`, not `i32`.
        expr = Number.isInteger(value) ? `${value}.0` : String(value);
      } else if (ref.type === 'boolean' && typeof value === 'boolean') {
        expr = String(value);
      } else if (ref.type === 'string' && typeof value === 'string') {
        expr = `${JSON.stringify(value)}.to_string()`;
      }
      break;
    case 'enum': {
      if (typeof value !== 'string' && typeof value !== 'number') break;
      const enumDef = ctx.spec.enums.find((e) => e.name === ref.name);
      if (!enumDef) break;
      const ev = enumDef.values.find((v) => v.value === value);
      if (!ev) break;
      expr = `${typeName(ref.name)}::${variantName(ev.value)}`;
      break;
    }
    default:
      break;
  }

  if (expr === null) return null;
  return isOptional ? `Some(${expr})` : expr;
}

function methodDocLines(op: Operation): string[] {
  const lines: string[] = [];
  const doc = operationDoc(op);
  if (doc) {
    lines.push(...docCommentLines(doc));
  } else {
    lines.push(`/// ${op.httpMethod.toUpperCase()} ${op.path}`);
  }
  return lines;
}

/**
 * The Rust type of the response of `op`. The registry has no hint here, so it
 * gets only the union of a lossy discriminated base (see `mapTypeRef`): that
 * union decodes to the struct of the variant, as it does in a model field.
 */
function renderResponseType(op: Operation, registry: UnionRegistry): string {
  if (isEmptyResponse(op)) return '()';
  if (isInlineEnvelopeList(op)) {
    return `crate::pagination::Page<${mapTypeRef((op.response as { items: TypeRef }).items, { registry })}>`;
  }
  return mapTypeRef(op.response!, { registry });
}

/**
 * True when the spec declared this response as an inline pagination envelope
 * (`{ object, data: [...], list_metadata }` without a named component). The IR
 * models these as a bare array plus `pagination.dataPath`, but the wire format
 * is still the envelope — decoding the body straight into `Vec<T>` fails, so
 * these ops decode into the hand-maintained `crate::pagination::Page<T>`
 * instead. Restricted to `data` because that's the field `Page<T>` declares.
 *
 * The `=== 'data'` is a strict equality on purpose — deliberately *not* the
 * `?? 'data'` fallback used elsewhere. `dataPath` is the only signal that
 * separates an inline envelope (decoded as `Page<T>`) from a genuine paginated
 * bare array (decoded as `Vec<T>`, see the `responseKind === 'array'` branch in
 * tests.ts). This therefore relies on the IR setting `dataPath: 'data'`
 * explicitly for envelope responses and leaving it unset for bare arrays. If
 * the IR ever omitted it for an envelope op, this would return `false` and the
 * op would decode into `Vec<T>` and fail — so that invariant must hold upstream.
 */
export function isInlineEnvelopeList(op: Operation): boolean {
  return op.response?.kind === 'array' && op.pagination?.dataPath === 'data';
}

/**
 * True when the operation has no usable response schema. We treat the IR's
 * `primitive: unknown` and missing-response cases the same way: the spec
 * declared no JSON body, so the SDK promises nothing about the contents.
 * Returning `Result<(), Error>` is more honest than handing back a
 * `serde_json::Value` that's almost always `Object({})` — and it lets the
 * caller `?` the result without an unused-variable warning.
 */
export function isEmptyResponse(op: Operation): boolean {
  if (!op.response) return true;
  if (op.response.kind === 'primitive' && op.response.type === 'unknown') return true;
  return false;
}

/** Treat a body as optional when the IR wraps it in `nullable`. */
function isBodyRequired(op: Operation): boolean {
  return op.requestBody !== undefined && op.requestBody.kind !== 'nullable';
}

/**
 * `true` when the resolved operation contributes nothing to a params struct:
 * no request body, and every exposed query/header/cookie parameter is
 * inferred from the client or supplied as a default. Such methods take no
 * `params:` arg in the public API and skip the empty struct entirely.
 */
export function isEmptyParams(op: Operation, resolved: ResolvedOperation): boolean {
  if (op.requestBody) return false;
  const hidden = new Set<string>([...Object.keys(resolved.defaults ?? {}), ...(resolved.inferFromClient ?? [])]);
  const grouped = new Set<string>();
  for (const g of op.parameterGroups ?? []) {
    for (const v of g.variants) for (const p of v.parameters) grouped.add(p.name);
  }
  const visibleQuery = op.queryParams.filter((p) => !hidden.has(p.name) && !grouped.has(p.name));
  const visibleHeader = op.headerParams.filter((p) => !hidden.has(p.name));
  const visibleCookie = (op.cookieParams ?? []).filter((p) => !hidden.has(p.name));
  return (
    visibleQuery.length === 0 &&
    visibleHeader.length === 0 &&
    visibleCookie.length === 0 &&
    (op.parameterGroups?.length ?? 0) === 0
  );
}

function renderResourcesBarrel(exports: { module: string; struct: string }[]): string {
  const seen = new Set<string>();
  const unique: { module: string; struct: string }[] = [];
  for (const e of exports) {
    if (seen.has(e.module)) continue;
    seen.add(e.module);
    unique.push(e);
  }
  unique.sort((a, b) => a.module.localeCompare(b.module));

  const lines: string[] = [];
  for (const { module } of unique) lines.push(`pub mod ${module};`);
  lines.push('');
  for (const { module, struct } of unique) lines.push(`pub use ${module}::${struct};`);
  return lines.join('\n') + '\n';
}
