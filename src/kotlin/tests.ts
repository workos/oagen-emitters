import type {
  ApiSpec,
  EmitterContext,
  GeneratedFile,
  Operation,
  Service,
  Model,
  TypeRef,
  ResolvedOperation,
  ResolvedWrapper,
} from '@workos/oagen';
import { planOperation } from '@workos/oagen';
import {
  resolveApiClassName,
  packageSegment,
  resolveMethodName,
  ktStringLiteral,
  className,
  propertyName,
  domainPropertyName,
  buildExportedClassNameSet,
  KTLINT_MAX_LINE_LENGTH,
} from './naming.js';
import { mapTypeRef } from './type-map.js';
import {
  scopedMountGroups,
  lookupResolved,
  buildResolvedLookup,
  buildHiddenParams,
  collectGroupedParamNames,
  isModelInScope,
  isEnumInScope,
  fileExistsAfterRun,
  isScopedRun,
  groupTypeBaseName,
} from '../shared/resolved-ops.js';
import { isListWrapperModel, isListMetadataModel, catchAllFixtureKey } from '../shared/model-utils.js';
import {
  dataClassCatchAll,
  dataClassNamedWireKeys,
  sealedBases,
  sealedUnknownKeepsPayload,
  SEALED_UNKNOWN_CLASS,
  type SealedBase,
} from './models.js';
import {
  type AggregateBlock,
  keysWithInScopeOwner,
  readPriorFile,
  reconcileScopedBlocks,
} from '../shared/scoped-aggregate-merge.js';
import { isHandwrittenOverride } from './overrides.js';
import { methodBaselineParams, orderedVariantParameters, sortPathParamsByTemplateOrder } from './resources.js';
import { resolveRequestBodyModel } from '../shared/request-body.js';
import type { ApiParam } from '@workos/oagen/compat';
import { resolveKotlinWrapperParams } from './wrappers.js';

const TEST_PREFIX = 'src/test/kotlin/';

// Per-item FILE paths (target-root-relative, matching the prior manifest) the
// model/enum emitters write. The whole-suite test aggregates below reference
// these classes by name, so they may only list an item whose file will EXIST
// on disk after the run (in-scope ∪ prior manifest) — otherwise a scoped
// (`--services`) run references a `Class::class.java` whose `.kt` was never
// emitted. Must stay in sync with the paths in `models.ts` / `enums.ts`.
const MODELS_FILE_PREFIX = 'src/main/kotlin/com/workos/models/';
const ENUMS_FILE_PREFIX = 'src/main/kotlin/com/workos/types/';

function modelFilePath(modelName: string): string {
  return `${MODELS_FILE_PREFIX}${className(modelName)}.kt`;
}

function enumFilePath(enumName: string): string {
  return `${ENUMS_FILE_PREFIX}${className(enumName)}.kt`;
}

/**
 * Mirror the ISO-8601 hint promotion the resource/model emitters use so tests
 * synthesize values whose Kotlin type matches the generated method signature.
 * Kept in sync with the helpers in `resources.ts` / `models.ts`; if the
 * detection rule changes, update all three.
 */
const ISO_8601_DESCRIPTION_RE = /\bISO[-_ ]?8601\b/i;

function looksLikeIso8601String(description: string | undefined): boolean {
  if (!description) return false;
  return ISO_8601_DESCRIPTION_RE.test(description);
}

function promoteIso8601TypeRef(type: TypeRef, description: string | undefined): TypeRef {
  if (!looksLikeIso8601String(description)) return type;
  const promote = (t: TypeRef): TypeRef => {
    if (t.kind === 'primitive' && t.type === 'string' && !t.format) {
      return { kind: 'primitive', type: 'string', format: 'date-time' };
    }
    if (t.kind === 'nullable') return { kind: 'nullable', inner: promote(t.inner) };
    return t;
  };
  return promote(type);
}

/**
 * Generate one JUnit 5 + WireMock test class per API mount group, plus a
 * cross-cutting model round-trip test.
 *
 * Per mount group the emitter produces:
 *  - A happy-path test for every operation whose required arguments can be
 *    synthesized (primitives, enums, arrays, maps). Deserializes a minimal
 *    JSON response and asserts a non-null result.
 *  - 401/404/429/500 error-mapping tests against one representative operation
 *    in the group.
 *
 * Operations with required arguments we can't synthesize (e.g. a required
 * model object in the request body) fall back to error-only coverage using
 * the representative operation.
 */
export function generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const mountGroups = scopedMountGroups(ctx);
  const resolvedLookup = buildResolvedLookup(ctx);

  const exportedClasses = buildExportedClassNameSet(ctx);
  for (const [mountName, group] of mountGroups) {
    const content = generateServiceTestClass(mountName, group.operations, ctx, resolvedLookup);
    if (!content) continue;
    const pkg = packageSegment(mountName);
    files.push({
      path: `${TEST_PREFIX}com/workos/${pkg}/${resolveApiClassName(mountName, exportedClasses)}Test.kt`,
      content,
      overwriteExisting: true,
    });
  }

  // Whole-suite AGGREGATE files under `com/workos/models` pack one block per
  // model into a single file covering EVERY model, so they can't obey per-model
  // scoping the way a per-model source file does.
  //
  // `GeneratedModelRoundTripTest.kt` reconciles per-model blocks against the
  // prior on-disk file (see generateModelRoundTripTest), so a scoped run
  // refreshes ONLY in-scope models' fixtures and freezes the rest byte-for-byte.
  // This is required: an in-scope model whose shape changed (e.g. a data class
  // the spec now deduplicates into a `typealias` onto a wider model with an
  // extra required field) would otherwise keep a stale fixture that no longer
  // deserializes. It is emitted in every run.
  const roundTripFile = generateModelRoundTripTest(spec, ctx);
  if (roundTripFile) files.push(roundTripFile);

  // `GeneratedForwardCompatTest.kt` tests a representative slice (a handful of
  // enums + one model), not a per-model block set, so per-block reconciliation
  // doesn't apply; skip it under scoping to leave the on-disk copy untouched.
  if (!isScopedRun(ctx)) {
    const forwardCompatFile = generateForwardCompatTest(spec, ctx);
    if (forwardCompatFile) files.push(forwardCompatFile);
  }

  return files;
}

interface OpTest {
  method: string;
  httpMethod: string; // lowercase for WireMock
  pathForWireMock: string;
  callArgs: string;
  responseClass: string | null;
  minimalResponseBody: string;
  canEmitHappyPath: boolean;
  imports: Set<string>;
  /** Wire field names required in the request body — asserted via matchingJsonPath. */
  requiredBodyPaths: string[];
  /** `name=value` pairs required on the query string — asserted via matchingRegex. */
  requiredQueryAssertions: { name: string; valueRegex: string }[];
  /** Wire field names that must NOT appear as query params (e.g. password on POST). */
  forbiddenQueryParams: string[];
  /** Assertions on response fields: { kotlinAccessor, expectedExpr }. */
  responseAssertions: { accessor: string; expectedExpr: string }[];
}

function generateServiceTestClass(
  mountName: string,
  operations: Operation[],
  ctx: EmitterContext,
  resolvedLookup: Map<string, ResolvedOperation>,
): string | null {
  const imports = new Set<string>();
  // Base JUnit/exception imports — always present.
  imports.add('com.workos.common.exceptions.GenericServerException');
  imports.add('com.workos.common.exceptions.NotFoundException');
  imports.add('com.workos.common.exceptions.RateLimitException');
  imports.add('com.workos.common.exceptions.UnauthorizedException');
  imports.add('com.workos.test.TestBase');
  imports.add('org.junit.jupiter.api.Assertions.assertNotNull');
  imports.add('org.junit.jupiter.api.Assertions.assertThrows');
  imports.add('org.junit.jupiter.api.Test');

  const opTests: OpTest[] = [];
  const apiCls = resolveApiClassName(mountName, buildExportedClassNameSet(ctx));

  for (const op of operations) {
    if (isHandwrittenOverride(op)) continue;
    const resolved = lookupResolved(op, resolvedLookup);
    const wrappers = resolved?.wrappers ?? [];
    if (wrappers.length > 0) {
      // Union-split operation — emit one test per wrapper.
      for (const wrapper of wrappers) {
        const test = buildWrapperTest(op, wrapper, ctx);
        if (test) opTests.push(test);
      }
      continue;
    }

    const test = buildOperationTest(op, resolved, ctx, apiCls);
    if (test) opTests.push(test);
  }

  if (opTests.length === 0) return null;

  // Deduplicate by method name (split operations map to distinct methods;
  // non-wrapper operations already have unique names).
  const seen = new Set<string>();
  const uniqueTests = opTests.filter((t) => {
    if (seen.has(t.method)) return false;
    seen.add(t.method);
    return true;
  });

  // Pick a "representative" op for error-mapping tests. Prefer the first op
  // that has no path params (simplest URL to stub). Fall back to the first.
  const repOp = uniqueTests.find((t) => !t.pathForWireMock.includes('sample-arg')) ?? uniqueTests[0];

  // Only register per-op imports for tests that will actually emit a body.
  // Ops that can't synthesize a happy path don't contribute to the file, so
  // their imports (HTTP methods, payload types) would be unused.
  const httpMethodsUsed = new Set<string>();
  for (const t of uniqueTests) {
    if (!t.canEmitHappyPath) continue;
    t.imports.forEach((i) => imports.add(i));
    httpMethodsUsed.add(t.httpMethod);
  }
  // The representative op is used for error-mapping tests regardless of its
  // happy-path status, so its type imports are always needed.
  repOp.imports.forEach((i) => imports.add(i));
  httpMethodsUsed.add(repOp.httpMethod);

  // Register request-verification imports only for operations that actually
  // emit verify() calls (i.e., have body/query assertions). This avoids
  // unused `*RequestedFor` and `urlPathMatching` imports in test files where
  // no happy-path test has scalar required params.
  const verifyMethods = new Set<string>();
  for (const t of uniqueTests) {
    if (!t.canEmitHappyPath) continue;
    if (t.requiredBodyPaths.length > 0 || t.requiredQueryAssertions.length > 0 || t.forbiddenQueryParams.length > 0) {
      verifyMethods.add(t.httpMethod);
    }
  }
  if (verifyMethods.size > 0) {
    imports.add('com.github.tomakehurst.wiremock.client.WireMock.urlPathMatching');
    for (const m of verifyMethods) {
      imports.add(`com.github.tomakehurst.wiremock.client.WireMock.${m}RequestedFor`);
    }
  }
  const anyBody = uniqueTests.some((t) => t.canEmitHappyPath && t.requiredBodyPaths.length > 0);
  const anyQuery = uniqueTests.some((t) => t.canEmitHappyPath && t.requiredQueryAssertions.length > 0);
  const anyForbidden = uniqueTests.some((t) => t.canEmitHappyPath && t.forbiddenQueryParams.length > 0);
  if (anyBody) imports.add('com.github.tomakehurst.wiremock.client.WireMock.matchingJsonPath');
  if (anyQuery) imports.add('com.github.tomakehurst.wiremock.client.WireMock.matching');
  if (anyForbidden) imports.add('com.github.tomakehurst.wiremock.client.WireMock.absent');
  // assertEquals is needed when any test has response field assertions.
  if (uniqueTests.some((t) => t.canEmitHappyPath && t.responseAssertions.length > 0)) {
    imports.add('org.junit.jupiter.api.Assertions.assertEquals');
  }

  const pkg = packageSegment(mountName);

  // If any operation would emit a disabled placeholder test, preregister
  // the `Disabled` import before we serialize the header.
  if (uniqueTests.some((t) => !t.canEmitHappyPath)) {
    imports.add('org.junit.jupiter.api.Disabled');
  }

  const lines: string[] = [];
  lines.push(`package com.workos.${pkg}`);
  lines.push('');
  for (const imp of [...imports].sort()) {
    lines.push(`import ${imp}`);
  }
  lines.push('');
  lines.push(`class ${apiCls}Test : TestBase() {`);
  lines.push(`  private fun api() = ${apiCls}(createWorkOSClient())`);

  for (const t of uniqueTests) {
    if (t.canEmitHappyPath) {
      emitHappyPathTest(lines, t);
    } else {
      // Previously these were silently dropped.  Emitting a disabled test
      // keeps the method visible in test reports so contributors know there
      // is intentionally no synthesized coverage, rather than being surprised
      // that the method has zero tests.
      emitDisabledHappyPathTest(lines, t);
    }
  }

  emitErrorTest(lines, '401', 'UnauthorizedException', repOp);
  emitErrorTest(lines, '404', 'NotFoundException', repOp);
  emitErrorTest(lines, '429', 'RateLimitException', repOp);
  emitErrorTest(lines, '500', 'GenericServerException', repOp);

  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

/**
 * Whether a positional call passing `argNames` (the schema-order names a
 * generated test supplies, `''` for a parameter-group argument it already
 * passes by name) would bind differently under the baseline signature. The
 * positional names must be exactly the baseline's leading parameters: a name
 * the baseline lacks sits after `requestOptions`, and a different relative
 * order binds the wrong slots. A named group argument is only valid ahead of
 * positional ones when it sits in its own slot, which the baseline may have
 * moved, so any group makes the test name every argument. Such a test passes
 * every argument by name.
 */
export function baselineReordersArgs(baseline: ApiParam[] | undefined, argNames: string[]): boolean {
  if (!baseline) return false;
  if (argNames.includes('')) return true;
  return argNames.some((name, i) => baseline[i]?.name !== name);
}

function buildOperationTest(
  op: Operation,
  resolved: ResolvedOperation | undefined,
  ctx: EmitterContext,
  apiCls: string,
): OpTest | null {
  const svc = findService(ctx, op);
  if (!svc) return null;
  const method = resolveMethodName(op, svc, ctx);
  const plan = planOperation(op);
  const mountPackage = packageSegment(resolved?.mountOn ?? svc.name);

  const hidden = buildHiddenParams(resolved);

  // Build call args in the order expected by the generated method signature:
  //   pathParams ++ requiredQuery ++ requiredGroups ++ requiredBodyFields ++ optionalGroups
  const imports = new Set<string>();
  const argParts: string[] = [];
  // Kotlin parameter name per positional arg; a signature ordered from the
  // api-surface baseline may differ from the schema order, so its test passes
  // every argument by name.
  const argNames: string[] = [];
  const requiredBodyPaths: string[] = [];
  const requiredQueryAssertions: { name: string; valueRegex: string }[] = [];

  // Path arguments in the order the method declares them: URL template order
  // (see renderMethod), which the spec's parameter list need not follow.
  for (const pp of sortPathParamsByTemplateOrder(op)) {
    argParts.push(ktStringLiteral('sample-arg'));
    argNames.push(propertyName(pp.name));
  }

  const groupedParamNames = collectGroupedParamNames(op);

  const queryFields = op.queryParams.filter((p) => !hidden.has(p.name) && !groupedParamNames.has(p.name));
  const sortedQuery = [...queryFields].sort((a, b) => (a.required === b.required ? 0 : a.required ? -1 : 1));
  const sharedQueryBodyParams = new Set<string>();
  const bodyModel = resolveRequestBodyModel(op, ctx.spec.models, 'Kotlin');
  for (const qp of queryFields) {
    const matchingBodyField = bodyModel?.fields.find((field) => field.name === qp.name);
    if (matchingBodyField && mapTypeRef(qp.type) === mapTypeRef(matchingBodyField.type)) {
      sharedQueryBodyParams.add(qp.name);
    }
  }
  for (const qp of sortedQuery) {
    if (!qp.required) break;
    const promotedType = promoteIso8601TypeRef(qp.type, qp.description);
    const val = synthValue(promotedType, ctx, imports);
    if (val === null) return null;
    argParts.push(val);
    argNames.push(propertyName(qp.name));
    // Best-effort wire assertion: for primitives/strings we know the synthesized
    // value so we can assert equality; otherwise just assert presence.
    const regex = queryValueRegexFor(promotedType);
    if (regex !== null) requiredQueryAssertions.push({ name: qp.name, valueRegex: regex });
  }

  // Parameter group args — emit as named args. Required groups sit right after
  // the required query params, so their named args land in position and the
  // positional body args that follow still compile. Optional groups sit among
  // the defaulted params, so they must trail every positional arg.
  const groupParamNames = assignGroupParameterNames(op, hidden, queryFields, bodyModel, groupedParamNames);
  const pushGroupArg = (group: import('@workos/oagen').ParameterGroup): boolean => {
    const variant = group.variants[0];
    const sealedName = sealedGroupName(group);
    const variantName = className(variant.name);
    // Positional construction, so walk the variant's parameters in the same
    // order [generateSealedClass] declares them — optional members trail the
    // required ones. Every member gets a value, including the optional ones.
    //
    // A member is not always a string: it can be a model, an enum, or a list
    // (a connection's `saml_options`, a membership's `role_slugs`). Route
    // through synthValue so the stub matches the declared member type.
    const variantValues = orderedVariantParameters(variant).parameters.map((p) => synthValue(p.type, ctx, imports));
    if (variantValues.some((v) => v === null)) return false;
    const variantArgs = variantValues.join(', ');
    imports.add(`com.workos.${mountPackage}.${sealedName}`);
    argParts.push(`${groupParamNames.get(group.name)!} = ${sealedName}.${variantName}(${variantArgs})`);
    argNames.push('');
    return true;
  };
  for (const group of op.parameterGroups ?? []) {
    if (!group.optional && !pushGroupArg(group)) return null;
  }

  if (bodyModel) {
    // Body fields always pass; colliding names are renamed (e.g. slug →
    // bodySlug) by the resources emitter, so every required body field still
    // needs a test argument here.
    const bodyFields = bodyModel.fields.filter((f) => !hidden.has(f.name) && !groupedParamNames.has(f.name));
    const sortedBody = [...bodyFields].sort((a, b) => (a.required === b.required ? 0 : a.required ? -1 : 1));
    for (const bf of sortedBody) {
      if (sharedQueryBodyParams.has(bf.name)) continue;
      if (!bf.required) break;
      const promotedType = promoteIso8601TypeRef(bf.type, bf.description);
      const val = synthValue(promotedType, ctx, imports);
      if (val === null) return null;
      argParts.push(val);
      const natural = propertyName(bf.name);
      const collides = argNames.includes(natural) || queryFields.some((qp) => propertyName(qp.name) === natural);
      argNames.push(collides ? `body${natural.charAt(0).toUpperCase()}${natural.slice(1)}` : natural);
      // matchingJsonPath on an array/map body field fails on empty
      // synthesized collections because JsonPath returns an empty result
      // set.  Scalar fields always materialize with a concrete value, so
      // we only assert those paths.
      if (isScalarBodyField(promotedType)) requiredBodyPaths.push(bf.name);
    }
  }

  for (const group of op.parameterGroups ?? []) {
    if (group.optional && !pushGroupArg(group)) return null;
  }

  const plan2 = plan;
  const responseClass = plan2.isPaginated
    ? 'Page'
    : plan2.responseModelName
      ? className(plan2.responseModelName)
      : null;

  const minimalBody = buildResponseBody(plan2, ctx);

  // A method with no response model (most DELETE operations) needs no
  // response class or body: it succeeds when the call completes without
  // throwing. We can emit a happy-path test as long as we were able to
  // synthesize all required arguments.
  const isVoidMethod = responseClass === null;
  const canEmitHappyPath = isVoidMethod || (responseClass !== null && minimalBody !== null);

  // Build response field assertions for non-paginated, non-array model responses.
  // Array responses return List<T>, so `result.field` doesn't compile.
  const responseAssertions =
    !plan2.isPaginated && !plan2.isArrayResponse && plan2.responseModelName
      ? buildResponseAssertions(plan2.responseModelName, ctx)
      : [];

  // For POST/PUT/PATCH with parameter groups, collect all wire field names
  // from the groups — these must NOT appear as query parameters.
  const forbiddenQueryParams: string[] = [];
  const httpUpper = op.httpMethod.toUpperCase();
  if (['POST', 'PUT', 'PATCH'].includes(httpUpper) && (op.parameterGroups?.length ?? 0) > 0) {
    for (const group of op.parameterGroups!) {
      for (const variant of group.variants) {
        for (const p of variant.parameters) {
          if (!forbiddenQueryParams.includes(p.name)) forbiddenQueryParams.push(p.name);
        }
      }
    }
  }

  return {
    method,
    httpMethod: op.httpMethod.toLowerCase(),
    pathForWireMock: op.path.replace(/\{[^}]+\}/g, 'sample-arg'),
    callArgs: (baselineReordersArgs(methodBaselineParams(ctx, apiCls, method), argNames)
      ? argParts.map((arg, i) => (argNames[i] ? `${argNames[i]} = ${arg}` : arg))
      : argParts
    ).join(', '),
    responseClass,
    minimalResponseBody: minimalBody ?? '{}',
    canEmitHappyPath,
    imports,
    requiredBodyPaths,
    requiredQueryAssertions,
    forbiddenQueryParams,
    responseAssertions,
  };
}

function assignGroupParameterNames(
  op: Operation,
  hidden: Set<string>,
  queryFields: Operation['queryParams'],
  bodyModel: Model | null,
  groupedParamNames: Set<string> = new Set(),
): Map<string, string> {
  const occupiedNames = new Set<string>();

  for (const pp of op.pathParams) occupiedNames.add(propertyName(pp.name));
  for (const qp of queryFields) occupiedNames.add(propertyName(qp.name));

  for (const bf of bodyModel?.fields ?? []) {
    if (hidden.has(bf.name) || groupedParamNames.has(bf.name)) continue;
    const natural = propertyName(bf.name);
    if (occupiedNames.has(natural)) {
      occupiedNames.add(`body${natural.charAt(0).toUpperCase()}${natural.slice(1)}`);
    } else {
      occupiedNames.add(natural);
    }
  }

  const names = new Map<string, string>();
  for (const group of op.parameterGroups ?? []) {
    const natural = propertyName(sealedGroupName(group));
    const assigned = reserveUniqueGroupParameterName(natural, occupiedNames);
    names.set(group.name, assigned);
  }
  return names;
}

function sealedGroupName(group: import('@workos/oagen').ParameterGroup): string {
  // groupTypeBaseName, not group.name: where two operations' declarations of one
  // group diverge, oagen qualifies the base name so each gets its own sealed
  // type instead of both collapsing onto one that fits only one of them.
  const resolved = className(groupTypeBaseName(group));
  if (resolved === 'Password') return 'CreateUserPassword';
  if (resolved === 'Role') return 'CreateUserRole';
  return resolved;
}

function reserveUniqueGroupParameterName(base: string, occupiedNames: Set<string>): string {
  if (!occupiedNames.has(base)) {
    occupiedNames.add(base);
    return base;
  }

  const capitalized = `${base.charAt(0).toUpperCase()}${base.slice(1)}`;
  const prefixed = `group${capitalized}`;
  if (!occupiedNames.has(prefixed)) {
    occupiedNames.add(prefixed);
    return prefixed;
  }

  let index = 2;
  while (occupiedNames.has(`${prefixed}${index}`)) index += 1;
  const fallback = `${prefixed}${index}`;
  occupiedNames.add(fallback);
  return fallback;
}

/** True if the synthesized body value serializes to a concrete JSON scalar. */
function isScalarBodyField(type: TypeRef): boolean {
  const inner = type.kind === 'nullable' ? type.inner : type;
  if (inner.kind === 'primitive') return inner.format !== 'binary';
  if (inner.kind === 'enum') return true;
  if (inner.kind === 'literal') return true;
  return false;
}

/**
 * When we can recognize the synthesized test value for a query param,
 * return a regex that matches the expected serialized form. Returns null
 * when the value is too complex to assert (e.g. arrays, models).
 */
function queryValueRegexFor(type: TypeRef): string | null {
  const inner = type.kind === 'nullable' ? type.inner : type;
  if (inner.kind === 'primitive') {
    // The fixed instant `synthValue` passes, as the resource renders it
    // (`toInstant().toString()`): UTC, `Z`, seconds present.
    if (inner.format === 'date-time') return '2024-01-01T00:00:00Z';
    switch (inner.type) {
      case 'string':
        return 'sample-arg';
      case 'integer':
        return '0';
      case 'number':
        return '0\\.0';
      case 'boolean':
        return 'false';
    }
    return null;
  }
  return null;
}

function buildResponseBody(plan: ReturnType<typeof planOperation>, ctx: EmitterContext): string | null {
  if (plan.isPaginated) {
    return `{"data": [], "list_metadata": {"before": null, "after": null}}`;
  }
  if (!plan.responseModelName) return null;
  const itemJson = synthJsonForModelName(plan.responseModelName, ctx, new Set());
  if (itemJson === null) return null;
  // For `type: array` responses, the Kotlin method returns `List<T>` and
  // Jackson expects a JSON array on the wire, not a single object.
  if (plan.isArrayResponse) return `[${itemJson}]`;
  return itemJson;
}

function buildWrapperTest(op: Operation, wrapper: ResolvedWrapper, ctx: EmitterContext): OpTest | null {
  const method = propertyName(wrapper.name);
  const imports = new Set<string>();
  const argParts: string[] = [];

  for (const _pp of op.pathParams) argParts.push(ktStringLiteral('sample-arg'));

  const resolved = resolveKotlinWrapperParams(wrapper, ctx);
  for (const rp of resolved) {
    if (rp.isOptional) continue;
    if (!rp.field) {
      argParts.push(ktStringLiteral('sample-arg'));
      continue;
    }
    const promotedType = promoteIso8601TypeRef(rp.field.type, rp.field.description);
    const val = synthValue(promotedType, ctx, imports);
    if (val === null) return null;
    argParts.push(val);
  }

  const responseClass = wrapper.responseModelName ? className(wrapper.responseModelName) : null;
  const minimalBody = wrapper.responseModelName
    ? synthJsonForModelName(wrapper.responseModelName, ctx, new Set())
    : null;
  const isVoidMethod = responseClass === null;
  const canEmitHappyPath = isVoidMethod || (responseClass !== null && minimalBody !== null);
  const responseAssertions = wrapper.responseModelName ? buildResponseAssertions(wrapper.responseModelName, ctx) : [];

  return {
    method,
    httpMethod: op.httpMethod.toLowerCase(),
    pathForWireMock: op.path.replace(/\{[^}]+\}/g, 'sample-arg'),
    callArgs: argParts.join(', '),
    responseClass,
    minimalResponseBody: minimalBody ?? '{}',
    canEmitHappyPath,
    imports,
    requiredBodyPaths: [],
    requiredQueryAssertions: [],
    forbiddenQueryParams: [],
    responseAssertions,
  };
}

/** Synthesize a Kotlin expression for a typed value. Returns null if we cannot. */
function synthValue(type: TypeRef, ctx: EmitterContext, imports: Set<string>): string | null {
  if (type.kind === 'nullable') {
    return 'null';
  }
  if (type.kind === 'primitive') {
    if (type.format === 'binary') return 'ByteArray(0)';
    if (type.format === 'date-time') {
      // A fixed instant, so the wire assertion (`queryValueRegexFor`) can pin
      // the exact serialized form; `now()` would not be reproducible.
      imports.add('java.time.OffsetDateTime');
      return 'OffsetDateTime.parse("2024-01-01T00:00:00Z")';
    }
    switch (type.type) {
      case 'string':
        return '"sample-arg"';
      case 'integer':
        if (type.format === 'int64') return '0L';
        return '0';
      case 'number':
        return '0.0';
      case 'boolean':
        return 'false';
    }
    return null;
  }
  if (type.kind === 'enum') {
    const cls = className(type.name);
    imports.add(`com.workos.types.${cls}`);
    // Skip `Unknown` (index 0) — serializing the Unknown sentinel throws
    // because it exists only for forward-compat deserialization. Pick the
    // first concrete variant instead.
    return `${cls}.values().first { it != ${cls}.Unknown }`;
  }
  if (type.kind === 'array') {
    // Empty list of the right item type. Kotlin's List<T> is invariant.
    const itemType = renderTypeForSynthesis(type.items, ctx, imports);
    if (itemType === null) return null;
    return `emptyList<${itemType}>()`;
  }
  if (type.kind === 'map') {
    const valueType = renderTypeForSynthesis(type.valueType, ctx, imports);
    if (valueType === null) return null;
    return `emptyMap<String, ${valueType}>()`;
  }
  if (type.kind === 'literal') {
    if (typeof type.value === 'string') return ktStringLiteral(type.value);
    if (typeof type.value === 'number') return String(type.value);
    if (typeof type.value === 'boolean') return String(type.value);
    return 'null';
  }
  // model / union — too complex to synthesize generically.
  return null;
}

/**
 * Render a Kotlin type string for use as a generic type parameter in a
 * synthesized empty collection. Registers any required imports (enums,
 * models). Returns null when the type can't be reduced to a concrete
 * Kotlin class.
 */
function renderTypeForSynthesis(type: TypeRef, ctx: EmitterContext, imports: Set<string>): string | null {
  if (type.kind === 'model') {
    const cls = className(type.name);
    imports.add(`com.workos.models.${cls}`);
    return cls;
  }
  if (type.kind === 'enum') {
    const cls = className(type.name);
    imports.add(`com.workos.types.${cls}`);
    return cls;
  }
  if (type.kind === 'union') {
    // Unions render as Any; an empty list is still valid.
    return 'Any';
  }
  // For everything else (primitives, arrays, maps, literals) the IR mapping
  // produces a self-contained Kotlin type expression.
  return mapTypeRef(type);
}

/**
 * Build a minimal JSON string whose required fields satisfy the model's
 * contract. Nested model references are resolved recursively. Returns null
 * if a required field has a type we can't synthesize (e.g. open union).
 *
 * The JSON of a sealed base is the JSON of one of its variants, as the API
 * sends it (`sealedBaseSample`). When no variant has a sample, the JSON holds
 * the fields of the base only, and the SDK reads it as the `Unknown` variant.
 */
function synthJsonForModelName(name: string, ctx: EmitterContext, visited: Set<string>): string | null {
  const sealedBase = sealedBases(ctx.spec.models, ctx).get(name);
  if (sealedBase) {
    const sample = sealedBaseSample(sealedBase, ctx, visited);
    if (sample) return sample.json;
  }
  if (visited.has(name)) return null;
  visited.add(name);
  const model = ctx.spec.models.find((m) => m.name === name);
  if (!model) return null;

  const catchAll = dataClassCatchAll(model);
  const entries: string[] = [];
  for (const field of model.fields) {
    // The catch-all map is not a wire key. The code below adds its sample entry.
    if (field === catchAll) continue;
    if (!field.required) continue;
    const val = synthJsonValue(field.type, ctx, visited);
    if (val === null) {
      visited.delete(name);
      return null;
    }
    entries.push(`${JSON.stringify(field.name)}: ${val}`);
  }
  const sample = catchAllSampleEntry(model, ctx, visited);
  if (sample) entries.push(`${JSON.stringify(sample.key)}: ${sample.json}`);
  visited.delete(name);
  return `{${entries.join(', ')}}`;
}

/**
 * The JSON of one variant of a sealed base: the JSON of the model of the
 * variant. The result is null when the model has no sample, and when the
 * sample does not select the variant. It selects the variant when the model
 * has the discriminator as a required constant with the value of the mapping.
 */
function sealedVariantSample(
  base: SealedBase,
  entry: SealedBase['mapping'][number],
  ctx: EmitterContext,
  visited: Set<string>,
): string | null {
  const discriminator = entry.variant.fields.find((f) => f.name === base.property);
  if (!discriminator?.required || discriminator.type.kind !== 'literal') return null;
  if (String(discriminator.type.value) !== entry.wireValue) return null;
  return synthJsonForModelName(entry.variant.name, ctx, visited);
}

/** The first variant of a sealed base that has a sample (`sealedVariantSample`), with that sample. */
function sealedBaseSample(
  base: SealedBase,
  ctx: EmitterContext,
  visited: Set<string>,
): { variant: Model; json: string } | null {
  for (const entry of base.mapping) {
    const json = sealedVariantSample(base, entry, ctx, visited);
    if (json !== null) return { variant: entry.variant, json };
  }
  return null;
}

/**
 * A payload of a sealed base with a discriminator that the mapping does not
 * have: a variant that a later version of the API adds. It holds the required
 * properties of the interface and one more key. The result is null when a
 * required property has no sample.
 */
function sealedUnknownSample(
  base: SealedBase,
  ctx: EmitterContext,
): { json: string; discriminator: string; extraKey: string } | null {
  let discriminator = 'unknown_variant';
  while (base.mapping.some((entry) => entry.wireValue === discriminator)) discriminator = `${discriminator}_`;
  const entries = new Map<string, string>([[base.property, JSON.stringify(discriminator)]]);
  for (const member of base.members) {
    if (!member.required || entries.has(member.name)) continue;
    const value = synthJsonValue(member.type, ctx, new Set());
    if (value === null) return null;
    entries.set(member.name, value);
  }
  let extraKey = 'extra';
  while (entries.has(extraKey) || base.members.some((member) => member.name === extraKey)) extraKey = `${extraKey}_`;
  entries.set(extraKey, 'true');
  const json = `{${[...entries].map(([key, value]) => `${JSON.stringify(key)}: ${value}`).join(', ')}}`;
  return { json, discriminator, extraKey };
}

/**
 * The sample entry that the JSON of a model with a catch-all map holds at the
 * top level, as the API writes it. The key is one that no named field claims
 * (`catchAllFixtureKey`). The value has the value type of the map.
 *
 * The result is null when the data class has no catch-all property, and when
 * no value is possible (a model that leads back to itself, for example). The
 * JSON then has no entry. `visited` holds the models in progress, with the
 * model itself.
 */
function catchAllSampleEntry(
  model: Model,
  ctx: EmitterContext,
  visited: Set<string>,
): { key: string; json: string } | null {
  const catchAll = dataClassCatchAll(model);
  const key = catchAllFixtureKey(model);
  if (!catchAll || catchAll.type.kind !== 'map' || key === undefined) return null;
  const json = synthJsonValue(catchAll.type.valueType, ctx, visited);
  return json === null ? null : { key, json };
}

/**
 * The two Kotlin expressions of an assertion on the catch-all map of a parsed
 * model: the map holds the sample entry of the JSON, and no other key. Thus a
 * named field that goes into the map fails the assertion too.
 */
function catchAllAssertion(model: Model, ctx: EmitterContext): { accessor: string; expectedExpr: string } | null {
  const catchAll = dataClassCatchAll(model);
  const sample = catchAllSampleEntry(model, ctx, new Set([model.name]));
  if (!catchAll || !sample) return null;
  // The property is nullable unless the field is required.
  const keys = catchAll.required ? '.keys' : '?.keys';
  return { accessor: `${domainPropertyName(catchAll)}${keys}`, expectedExpr: `setOf(${ktStringLiteral(sample.key)})` };
}

/** Produce a JSON literal (string) for a given IR TypeRef, or null. */
function synthJsonValue(type: TypeRef, ctx: EmitterContext, visited: Set<string>): string | null {
  if (type.kind === 'nullable') return 'null';
  if (type.kind === 'primitive') {
    if (type.format === 'binary') return '""';
    if (type.format === 'date-time') return '"2024-01-01T00:00:00Z"';
    if (type.format === 'date') return '"2024-01-01"';
    switch (type.type) {
      case 'string':
        return '"sample"';
      case 'integer':
        return '0';
      // `number` maps to Kotlin `Double`, which Jackson reserializes as `0.0`.
      // The round-trip test compares parsed JsonNode trees, and Jackson's
      // numeric nodes are type-strict (`IntNode(0) != DoubleNode(0.0)`), so an
      // integer literal here fails the round trip. Carry the decimal point.
      case 'number':
        return '0.0';
      case 'boolean':
        return 'false';
    }
    return null;
  }
  if (type.kind === 'enum') {
    const em = ctx.spec.enums.find((e) => e.name === type.name);
    if (em && em.values.length > 0) {
      return JSON.stringify(String(em.values[0].value));
    }
    return '"unknown"';
  }
  if (type.kind === 'array') return '[]';
  if (type.kind === 'map') return '{}';
  if (type.kind === 'literal') {
    if (typeof type.value === 'string') return JSON.stringify(type.value);
    if (typeof type.value === 'number') return String(type.value);
    if (typeof type.value === 'boolean') return String(type.value);
    return 'null';
  }
  if (type.kind === 'model') {
    return synthJsonForModelName(type.name, ctx, visited);
  }
  if (type.kind === 'union') {
    // Try to pick a synthesizable variant.
    for (const v of type.variants) {
      const syn = synthJsonValue(v, ctx, visited);
      if (syn !== null) return syn;
    }
    return null;
  }
  return null;
}

/**
 * Build assertEquals assertions for required scalar fields on a response model.
 * Returns `{ accessor, expectedExpr }` pairs for fields whose JSON value we
 * synthesize and whose Kotlin type we can assert against.
 *
 * Only asserts fields present on ALL structurally-identical models in the
 * dedup group. This avoids broken assertions when the Kotlin class is a
 * typealias pointing at a canonical model with a different field set.
 * As a practical heuristic we restrict to fields that appear on the
 * response model itself (models that get deduplicated share the same fields).
 */
const MAX_RESPONSE_ASSERTIONS = 5;

function buildResponseAssertions(
  responseModelName: string | null,
  ctx: EmitterContext,
): { accessor: string; expectedExpr: string }[] {
  if (!responseModelName) return [];
  const model = ctx.spec.models.find((m) => m.name === responseModelName);
  if (!model) return [];

  // The result of a sealed base has the type of the interface, and the
  // response body is the sample of one variant (`synthJsonForModelName`).
  // Thus the assertions read the properties that the interface declares, with
  // the values of that variant.
  const sealedBase = sealedBases(ctx.spec.models, ctx).get(responseModelName);
  let fields = model.fields;
  if (sealedBase) {
    const memberNames = new Set(sealedBase.members.map((member) => member.name));
    const sampleModel = sealedBaseSample(sealedBase, ctx, new Set())?.variant ?? model;
    fields = sampleModel.fields.filter((field) => memberNames.has(field.name));
  }

  const assertions: { accessor: string; expectedExpr: string }[] = [];
  for (const field of fields) {
    if (!field.required) continue;
    if (assertions.length >= MAX_RESPONSE_ASSERTIONS) break;
    // DOMAIN identifier: the property accessor on the deserialized model.
    // Honors a `domainName` override; the synthesized JSON above keys off
    // `field.name` (the wire key).
    const ktProp = domainPropertyName(field);
    const type = field.type;
    if (type.kind === 'primitive') {
      if (type.format === 'date-time') continue;
      switch (type.type) {
        case 'string':
          assertions.push({ accessor: ktProp, expectedExpr: '"sample"' });
          break;
        case 'integer':
          assertions.push({ accessor: ktProp, expectedExpr: type.format === 'int32' ? '0' : '0L' });
          break;
        case 'number':
          assertions.push({ accessor: ktProp, expectedExpr: '0.0' });
          break;
        case 'boolean':
          assertions.push({ accessor: ktProp, expectedExpr: 'false' });
          break;
      }
    } else if (type.kind === 'literal') {
      if (typeof type.value === 'string') {
        assertions.push({ accessor: ktProp, expectedExpr: ktStringLiteral(type.value) });
      } else if (typeof type.value === 'number') {
        assertions.push({ accessor: ktProp, expectedExpr: String(type.value) });
      } else if (typeof type.value === 'boolean') {
        assertions.push({ accessor: ktProp, expectedExpr: String(type.value) });
      }
    }
  }
  // The response body holds the sample entry of a catch-all map at the top
  // level. Assert that it is in the map of the typed result. An interface
  // declares no map.
  const catchAll = sealedBase ? null : catchAllAssertion(model, ctx);
  if (catchAll) assertions.push(catchAll);
  return assertions;
}

function emitHappyPathTest(lines: string[], t: OpTest): void {
  lines.push('');
  lines.push(`  @Test`);
  const isVoid = t.responseClass === null;
  const testLabel = isVoid ? `${t.method} completes without throwing` : `${t.method} returns a typed response`;
  lines.push(`  fun \`${testLabel}\`() {`);

  // A method with no response model has no body to read: its stub has no
  // body, and answers 204 to a DELETE. `isVoid` comes first. A DELETE that
  // declares a response model is not void: its stub answers 200 with that
  // model, as the stub of each other verb does.
  const statusCode = isVoid ? (t.httpMethod === 'delete' ? 204 : 200) : 200;
  if (isVoid) {
    lines.push(
      `    stubResponse(${ktStringLiteral(t.httpMethod.toUpperCase())}, ${ktStringLiteral(t.pathForWireMock)}, ${statusCode})`,
    );
  } else {
    const bodyString = ktStringLiteral(t.minimalResponseBody);
    const stubLine = `    stubResponse(${ktStringLiteral(t.httpMethod.toUpperCase())}, ${ktStringLiteral(t.pathForWireMock)}, ${statusCode}, ${bodyString})`;
    if (stubLine.length <= KTLINT_MAX_LINE_LENGTH) {
      lines.push(stubLine);
    } else {
      lines.push('    stubResponse(');
      lines.push(`      ${ktStringLiteral(t.httpMethod.toUpperCase())},`);
      lines.push(`      ${ktStringLiteral(t.pathForWireMock)},`);
      lines.push(`      ${statusCode},`);
      emitStubResponseBody(lines, '      ', t.minimalResponseBody);
      lines.push('    )');
    }
  }

  if (isVoid) {
    emitCall(lines, '    ', `api().${t.method}`, t.callArgs);
  } else {
    emitCall(lines, '    ', `val result = api().${t.method}`, t.callArgs);
    lines.push('    assertNotNull(result)');
    // Emit exact-value assertions for required scalar fields in the response.
    for (const a of t.responseAssertions) {
      lines.push(`    assertEquals(${a.expectedExpr}, result.${a.accessor})`);
    }
  }

  // Verify the outbound request shape.  Body fields and query assertions
  // live on the `OpTest` and are only emitted when we know the synthesized
  // arguments produce a deterministic wire representation.
  if (t.requiredBodyPaths.length > 0 || t.requiredQueryAssertions.length > 0 || t.forbiddenQueryParams.length > 0) {
    lines.push('    wireMockRule.verify(');
    lines.push(`      ${t.httpMethod}RequestedFor(urlPathMatching(${ktStringLiteral(t.pathForWireMock)}))`);
    for (const path of t.requiredBodyPaths) {
      lines.push(`        .withRequestBody(matchingJsonPath(${ktStringLiteral(`$.${path}`)}))`);
    }
    for (const qa of t.requiredQueryAssertions) {
      lines.push(`        .withQueryParam(${ktStringLiteral(qa.name)}, matching(${ktStringLiteral(qa.valueRegex)}))`);
    }
    // Assert sensitive fields from parameter groups never leak into the URL.
    for (const name of t.forbiddenQueryParams) {
      lines.push(`        .withQueryParam(${ktStringLiteral(name)}, absent())`);
    }
    lines.push('    )');
  }
  lines.push('  }');
}

/**
 * Emit a `@Disabled` placeholder for operations whose happy-path arguments
 * could not be synthesized (for example, a required body union that the
 * test generator cannot construct).  The disabled test keeps the method in
 * the test report so CI surfaces the coverage gap.
 */
function emitDisabledHappyPathTest(lines: string[], t: OpTest): void {
  lines.push('');
  lines.push(`  @Test`);
  lines.push(`  @Disabled("generator: could not synthesize required arguments for ${t.method}")`);
  lines.push(`  fun \`${t.method} returns a typed response\`() {`);
  lines.push(`    // Intentionally empty: the generator could not synthesize required arguments.`);
  lines.push('  }');
}

function emitErrorTest(lines: string[], status: string, exceptionName: string, t: OpTest): void {
  lines.push('');
  lines.push(`  @Test`);
  lines.push(`  fun \`${t.method} translates ${status} to ${exceptionName}\`() {`);
  lines.push(
    `    stubResponse(${ktStringLiteral(t.httpMethod.toUpperCase())}, ${ktStringLiteral(t.pathForWireMock)}, ${status})`,
  );
  lines.push(`    assertThrows(${exceptionName}::class.java) {`);
  emitCall(lines, '      ', `api().${t.method}`, t.callArgs);
  lines.push('    }');
  lines.push('  }');
}

/**
 * Emit `val json = "..."` on a single line when it fits within KTLINT_MAX_LINE_LENGTH,
 * otherwise split the string literal across lines joined with `+`. `name` is
 * the name of the value, for a test that has more than one.
 */
function emitJsonVal(lines: string[], indent: string, rawJson: string, name = 'json'): void {
  const encoded = ktStringLiteral(rawJson);
  const singleLine = `${indent}val ${name} = ${encoded}`;
  if (singleLine.length <= KTLINT_MAX_LINE_LENGTH) {
    lines.push(singleLine);
    return;
  }
  // ktlint: "A multiline expression should start on a new line"
  lines.push(`${indent}val ${name} =`);
  // ktlint indent rules (with indent_size=2, continuation_indent=2):
  //   first continuation after `=`:  indent + 2  (e.g. 6 spaces)
  //   subsequent `+` continuations:  indent + 4  (e.g. 8 spaces)
  const firstIndent = `${indent}  `;
  const restIndent = `${indent}    `;
  // Budget for the widest indent so every chunk fits.
  const maxChunkLineLen = KTLINT_MAX_LINE_LENGTH - restIndent.length - 2; // 2 for " +"
  const chunks = splitEscapedStringLiteral(encoded, maxChunkLineLen);
  for (let i = 0; i < chunks.length; i++) {
    const suffix = i === chunks.length - 1 ? '' : ' +';
    const lineIndent = i === 0 ? firstIndent : restIndent;
    lines.push(`${lineIndent}${chunks[i]}${suffix}`);
  }
}

/**
 * Emit the body argument for a multi-line `stubResponse(...)` call. When the
 * encoded literal fits on one line it is emitted directly; otherwise it is
 * broken into string-plus-string chunks joined with `+`.
 */
function emitStubResponseBody(lines: string[], indent: string, body: string): void {
  const encoded = ktStringLiteral(body);
  if (`${indent}${encoded}`.length <= KTLINT_MAX_LINE_LENGTH) {
    lines.push(`${indent}${encoded}`);
    return;
  }
  const continuationIndent = indent.length + 2;
  const maxChunkLineLen = KTLINT_MAX_LINE_LENGTH - continuationIndent - 2;
  const chunks = splitEscapedStringLiteral(encoded, maxChunkLineLen);
  for (let i = 0; i < chunks.length; i++) {
    const suffix = i === chunks.length - 1 ? '' : ' +';
    const prefix = i === 0 ? '' : '  ';
    lines.push(`${indent}${prefix}${chunks[i]}${suffix}`);
  }
}

/**
 * Split a Kotlin string literal (including its wrapping quotes) into
 * smaller literals such that each one is <= [maxChunkLen] characters. Splits
 * preferentially after commas or spaces, and never inside a `\X` escape
 * sequence.
 */
function splitEscapedStringLiteral(literal: string, maxChunkLen: number): string[] {
  // Strip the outer wrapping quotes.
  const inner = literal.slice(1, -1);
  const chunks: string[] = [];
  // Reserve 2 chars for the wrapping quotes of each output chunk.
  const target = Math.max(20, maxChunkLen - 2);
  let i = 0;
  while (i < inner.length) {
    if (inner.length - i <= target) {
      chunks.push(`"${inner.slice(i)}"`);
      break;
    }
    // Prefer a split right after a comma or space within the window. The
    // window is `[i, i + target - 1]` so `safeEnd = j + 1 <= i + target`,
    // keeping the emitted chunk content <= `target` characters long.
    const windowEnd = i + target - 1;
    let safeEnd = -1;
    for (let j = windowEnd; j > i; j--) {
      const ch = inner[j];
      if ((ch === ',' || ch === ' ') && !endsWithOddBackslash(inner, i, j)) {
        safeEnd = j + 1;
        break;
      }
    }
    if (safeEnd === -1) {
      // No comma/space — back up over any trailing backslash pair.
      let end = i + target;
      while (end > i && endsWithOddBackslash(inner, i, end)) end--;
      safeEnd = end;
    }
    chunks.push(`"${inner.slice(i, safeEnd)}"`);
    i = safeEnd;
  }
  return chunks;
}

/** True if the number of trailing `\` chars in `inner[start..pos-1]` is odd. */
function endsWithOddBackslash(inner: string, start: number, pos: number): boolean {
  let count = 0;
  for (let k = pos - 1; k >= start && inner[k] === '\\'; k--) count++;
  return count % 2 === 1;
}

/**
 * Emit `<prefix>(<args>)` either on a single line or, if that would exceed
 * ktlint's 140-char limit, broken across multiple lines with one argument
 * per line. [indent] is the leading whitespace on the expression line.
 *
 * When splitting a `val name = call.expr(...)` form, the assignment's RHS is
 * moved to its own line (ktlint: "A multiline expression should start on a
 * new line").
 */
function emitCall(lines: string[], indent: string, prefix: string, args: string): void {
  const single = `${indent}${prefix}(${args})`;
  if (single.length <= KTLINT_MAX_LINE_LENGTH) {
    lines.push(single);
    return;
  }
  // If the prefix is an assignment (`val x = expr.call`), split the assignment
  // so the expression starts on its own line with an extra indent level.
  const assignMatch = /^((?:val|var) [^=]+=)\s*(.+)$/.exec(prefix);
  const exprPrefix = assignMatch ? assignMatch[2] : prefix;
  const exprIndent = assignMatch ? `${indent}  ` : indent;
  if (assignMatch) lines.push(`${indent}${assignMatch[1]}`);
  lines.push(`${exprIndent}${exprPrefix}(`);
  const argIndent = `${exprIndent}  `;
  const parts = splitTopLevelArgs(args);
  for (let i = 0; i < parts.length; i++) {
    const suffix = i === parts.length - 1 ? '' : ',';
    lines.push(`${argIndent}${parts[i]}${suffix}`);
  }
  lines.push(`${exprIndent})`);
}

/** Split a call-argument string on top-level commas (ignoring nested parens/quotes). */
function splitTopLevelArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inString = false;
  let buf = '';
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (inString) {
      buf += ch;
      if (ch === '\\' && i + 1 < args.length) {
        buf += args[++i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      buf += ch;
      continue;
    }
    if (ch === '(' || ch === '<' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === '>' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/**
 * True when a TypeRef is safe for JSON round-trip testing: primitives,
 * nullable wrappers around primitives, literals, and empty arrays/maps.
 * Nested model and enum references are excluded because Jackson
 * reserializes them with additional optional-field defaults that weren't
 * in the original fixture JSON.
 */
function isRoundTripSafeType(ref: TypeRef): boolean {
  if (ref.kind === 'primitive') return true;
  if (ref.kind === 'literal') return true;
  if (ref.kind === 'nullable') return isRoundTripSafeType(ref.inner);
  if (ref.kind === 'array') return isRoundTripSafeType(ref.items);
  if (ref.kind === 'map') return isRoundTripSafeType(ref.valueType);
  return false;
}

function generateModelRoundTripTest(spec: ApiSpec, ctx: EmitterContext): GeneratedFile | null {
  // Collect round-trippable models: non-list-wrapper data classes for which
  // we can synthesize a complete JSON fixture (required fields only).
  // Uses synthJsonForModelName which handles primitives, enums, nested
  // models, arrays, maps, and literals — much broader than the old
  // primitives-only filter.
  const targets: { model: Model; text: string }[] = [];
  const seenModelClassNames = new Set<string>();
  // Scope of every class name this loop considered, whether or not it survived
  // the gates below. A scoped run uses it to DROP the prior block of an in-scope
  // model that no longer qualifies (its `.kt` was regenerated, so the stale
  // fixture would assert a shape the fresh data class can't produce) instead of
  // carrying it over. Two IR names can collapse to one class name (see the
  // `seenModelClassNames` dedup below); that class name is also the `.kt` path,
  // so colliding models share ONE file and any in-scope owner regenerates it —
  // keysWithInScopeOwner claims the key on that basis.
  const keyOwners: { key: string; inScope: boolean }[] = [];
  const sealed = sealedBases(ctx.spec.models, ctx);
  for (const m of spec.models) {
    keyOwners.push({ key: className(m.name), inScope: isModelInScope(m.name, ctx) });
    if (isListWrapperModel(m) || isListMetadataModel(m)) continue;
    const sealedBase = sealed.get(m.name);
    // A sealed base with no field of its own is an interface, and has a test.
    if (m.fields.length === 0 && !sealedBase) continue;
    // AGGREGATE gate: this whole-suite test references `${cls}::class.java`. In a
    // scoped run only in-scope model files are emitted, so skip a brand-new
    // OUT-OF-SCOPE model whose `.kt` won't exist on disk. In-scope ∪ prior
    // manifest is retained; a full run keeps everything (gate is inert).
    if (!fileExistsAfterRun(modelFilePath(m.name), isModelInScope(m.name, ctx), ctx)) continue;
    const cls = className(m.name);
    if (seenModelClassNames.has(cls)) continue;
    seenModelClassNames.add(cls);
    // A sealed base is an interface. Its test reads each variant through the
    // interface.
    if (sealedBase) {
      const text = renderSealedBaseRoundTripMethod(sealedBase, ctx);
      if (text !== null) targets.push({ model: m, text });
      continue;
    }
    // A model with a catch-all map gets a different test. The map is not
    // required, and its values can be models, so the tree comparison below
    // does not apply. The test reads the sample entry from the top level of
    // the JSON, and writes it back there.
    const catchAll = catchAllAssertion(m, ctx);
    if (catchAll) {
      const json = synthJsonForModelName(m.name, ctx, new Set());
      if (json !== null) targets.push({ model: m, text: renderCatchAllRoundTripMethod(cls, json, m, catchAll, ctx) });
      continue;
    }
    // Only include models where ALL fields are required AND all types are
    // round-trip safe (primitives, nullable, literals, simple arrays/maps).
    // Nested model/enum references break round-trip because Jackson
    // reserializes with additional default fields not in the original JSON.
    if (!m.fields.every((f) => f.required && isRoundTripSafeType(f.type))) continue;
    const json = synthJsonForModelName(m.name, ctx, new Set());
    if (json !== null) targets.push({ model: m, text: renderRoundTripMethod(cls, json) });
  }
  // Render one block per model, tagged with in-scope so a scoped run can
  // reconcile against the prior on-disk file: refresh in-scope models' fixtures,
  // freeze the rest byte-for-byte. `targets` is already gated to in-scope ∪
  // on-disk models (fileExistsAfterRun above), matching the reconciler's input
  // contract. A full run reconciles trivially (every block is fresh).
  const scoped = isScopedRun(ctx);
  const newBlocks: AggregateBlock[] = targets.map(({ model, text }) => ({
    key: className(model.name),
    text,
    inScope: isModelInScope(model.name, ctx),
  }));

  const path = `${TEST_PREFIX}com/workos/models/GeneratedModelRoundTripTest.kt`;
  let priorBlocks: AggregateBlock[] = [];
  if (scoped) {
    try {
      priorBlocks = parseRoundTripMethods(readPriorFile(path, ctx));
    } catch (err) {
      // The prior aggregate exists but is unreadable. Emitting now would
      // reconcile against an empty prior and silently drop every out-of-scope
      // fixture; leave the on-disk copy untouched instead (a later run with a
      // readable prior refreshes it).
      console.warn(
        `[oagen] kotlin: leaving ${path} untouched — could not read prior file: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }
  const methods = reconcileScopedBlocks(newBlocks, priorBlocks, scoped, keysWithInScopeOwner(keyOwners));
  if (methods.length === 0) return null;

  // Only a catch-all test calls these two functions. Read the methods to find
  // them: a scoped run keeps blocks of the prior file, and ktlint refuses an
  // import that the file does not use.
  const extraAssertions = ['assertFalse', 'assertTrue'].filter((fn) => methods.some((m) => m.includes(`${fn}(`)));
  const lines: string[] = [
    'package com.workos.models',
    '',
    'import com.workos.common.json.ObjectMapperFactory',
    'import org.junit.jupiter.api.Assertions.assertEquals',
    ...extraAssertions.map((fn) => `import org.junit.jupiter.api.Assertions.${fn}`),
    'import org.junit.jupiter.api.Test',
    '',
    'class GeneratedModelRoundTripTest {',
    '  private val mapper = ObjectMapperFactory.create()',
  ];
  for (const method of methods) lines.push('', ...method.split('\n'));
  lines.push('}', '');

  return { path, content: lines.join('\n'), overwriteExisting: true };
}

/** Render a single model's round-trip `@Test` method (no surrounding blanks). */
function renderRoundTripMethod(cls: string, json: string): string {
  const lines = ['  @Test', `  fun \`${cls} round-trips through Jackson\`() {`];
  emitJsonVal(lines, '    ', json);
  lines.push(
    `    val parsed = mapper.readValue(json, ${cls}::class.java)`,
    '    val reserialized = mapper.writeValueAsString(parsed)',
    '    val tree1 = mapper.readTree(json)',
    '    val tree2 = mapper.readTree(reserialized)',
    '    assertEquals(tree1, tree2)',
    '  }',
  );
  return lines.join('\n');
}

/**
 * Render the round-trip `@Test` method of a sealed base. For each variant
 * that has a sample, the test reads the sample through the interface and
 * fails if the result is not the data class of the variant, if the JSON of
 * the result does not have the discriminator, or if a second read gives a
 * different JSON. It then reads a payload with a discriminator that the SDK
 * does not know (`sealedUnknownSample`), and fails if the result is not the
 * `Unknown` class or if its JSON loses the discriminator or the other key.
 *
 * The comparison of two JSON trees applies to each property type. The data
 * classes are not compared: a `ByteArray` property is equal to itself only.
 *
 * The method has the name and the block shape of `renderRoundTripMethod`.
 * Thus `parseRoundTripMethods` can read it back in a scoped run. The result is
 * null when no variant and no unknown payload has a sample.
 */
function renderSealedBaseRoundTripMethod(base: SealedBase, ctx: EmitterContext): string | null {
  const cls = className(base.model.name);
  const property = ktStringLiteral(base.property);
  const rewritten = (tree: string): string =>
    `mapper.readTree(mapper.writeValueAsString(mapper.treeToValue(${tree}, cls)))`;
  const body: string[] = [];

  let index = 0;
  for (const entry of base.mapping) {
    const json = sealedVariantSample(base, entry, ctx, new Set());
    if (json === null) continue;
    index += 1;
    emitJsonVal(body, '    ', json, `json${index}`);
    body.push(
      `    val parsed${index} = mapper.readValue(json${index}, cls)`,
      `    assertTrue(parsed${index} is ${className(entry.variant.name)})`,
      `    val written${index} = mapper.readTree(mapper.writeValueAsString(parsed${index}))`,
      `    assertEquals(${ktStringLiteral(entry.wireValue)}, written${index}.get(${property}).asText())`,
      `    assertEquals(written${index}, ${rewritten(`written${index}`)})`,
    );
  }

  const unknown = sealedUnknownSample(base, ctx);
  if (unknown) {
    emitJsonVal(body, '    ', unknown.json, 'unknownJson');
    body.push(
      '    val unknown = mapper.readValue(unknownJson, cls)',
      `    assertTrue(unknown is ${cls}.${SEALED_UNKNOWN_CLASS})`,
      '    val unknownWritten = mapper.readTree(mapper.writeValueAsString(unknown))',
      `    assertEquals(${ktStringLiteral(unknown.discriminator)}, unknownWritten.get(${property}).asText())`,
    );
    // With no catch-all map, the class keeps the declared properties only.
    if (sealedUnknownKeepsPayload(base)) {
      body.push(`    assertTrue(unknownWritten.get(${ktStringLiteral(unknown.extraKey)}).asBoolean())`);
    }
    body.push(`    assertEquals(unknownWritten, ${rewritten('unknownWritten')})`);
  }

  if (body.length === 0) return null;
  return [
    '  @Test',
    `  fun \`${cls} round-trips through Jackson\`() {`,
    `    val cls = ${cls}::class.java`,
    ...body,
    '  }',
  ].join('\n');
}

/**
 * Render the round-trip `@Test` method of a model with a catch-all map. `json`
 * holds the sample entry at the top level, as the API sends it. The test
 * fails if the entry is not in the map after the read, is not at the top
 * level after the write, or is not in the map after a second read.
 *
 * A model with named properties too gets the lines of `namedKeyClashLines`.
 *
 * The method has the name and the block shape of `renderRoundTripMethod`.
 * Thus `parseRoundTripMethods` can read it back in a scoped run.
 */
function renderCatchAllRoundTripMethod(
  cls: string,
  json: string,
  model: Model,
  catchAll: { accessor: string; expectedExpr: string },
  ctx: EmitterContext,
): string {
  const key = ktStringLiteral(catchAllFixtureKey(model)!);
  const lines = ['  @Test', `  fun \`${cls} round-trips through Jackson\`() {`];
  emitJsonVal(lines, '    ', json);
  lines.push(
    `    val parsed = mapper.readValue(json, ${cls}::class.java)`,
    `    assertEquals(${catchAll.expectedExpr}, parsed.${catchAll.accessor})`,
    '    val written = mapper.readTree(mapper.writeValueAsString(parsed))',
    `    assertTrue(written.has(${key}))`,
  );
  // A property that the spec names `additionalProperties` is a real wire key.
  // Only the catch-all map must not have that name on the wire.
  const catchAllProp = dataClassCatchAll(model);
  if (!model.fields.some((f) => f !== catchAllProp && f.name === 'additionalProperties')) {
    lines.push('    assertFalse(written.has("additionalProperties"))');
  }
  lines.push(
    `    val reparsed = mapper.treeToValue(written, ${cls}::class.java)`,
    `    assertEquals(${catchAll.expectedExpr}, reparsed.${catchAll.accessor})`,
  );
  lines.push(...namedKeyClashLines(model, ctx), '  }');
  return lines.join('\n');
}

/**
 * The lines of a catch-all round-trip test that apply to a model with named
 * properties too. An entry of the map must not have the wire key of a named
 * property, set or null. The lines put the sample entry under each named key
 * of a copy, and assert that the JSON of the copy is the JSON of the model:
 * no entry under a named key, and no key two times. They also assert that a
 * second read gives the same JSON. The result is empty for a model that is
 * only the map.
 */
function namedKeyClashLines(model: Model, ctx: EmitterContext): string[] {
  const catchAll = dataClassCatchAll(model);
  const namedKeys = dataClassNamedWireKeys(model, ctx);
  if (!catchAll || namedKeys.length === 0) return [];
  const prop = domainPropertyName(catchAll);
  // The property is nullable unless the field is required.
  const entries = catchAll.required ? `parsed.${prop}` : `parsed.${prop}.orEmpty()`;
  const literals = namedKeys.map((key) => ktStringLiteral(key));
  const oneLine = `    val namedKeys = listOf(${literals.join(', ')})`;
  const namedKeysLines =
    oneLine.length <= KTLINT_MAX_LINE_LENGTH
      ? [oneLine]
      : [
          '    val namedKeys =',
          '      listOf(',
          ...literals.map((literal, i) => `        ${literal}${i === literals.length - 1 ? '' : ','}`),
          '      )',
        ];
  return [
    '    assertEquals(mapper.writeValueAsString(parsed), mapper.writeValueAsString(reparsed))',
    ...namedKeysLines,
    `    val entry = ${entries}.getValue(${ktStringLiteral(catchAllFixtureKey(model)!)})`,
    `    val clashing = parsed.copy(${prop} = ${entries} + namedKeys.associateWith { entry })`,
    '    assertEquals(mapper.writeValueAsString(parsed), mapper.writeValueAsString(clashing))',
  ];
}

/**
 * Parse the per-model `@Test` methods out of a prior GeneratedModelRoundTripTest,
 * keyed by class name, so a scoped run can freeze out-of-scope blocks verbatim.
 * Each generated method runs from its `  @Test` line to the first `  }` at
 * method indent (the JSON body is a string literal, so no inner 2-space `}`).
 */
function parseRoundTripMethods(content: string | null): AggregateBlock[] {
  if (!content) return [];
  const lines = content.split('\n');
  const blocks: AggregateBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== '@Test') continue;
    const start = i;
    const m = (lines[i + 1] ?? '').match(/^\s*fun `(.+?) round-trips through Jackson`\(\)/);
    let end = i + 1;
    while (end < lines.length && lines[end] !== '  }') end++;
    if (m && end < lines.length) blocks.push({ key: m[1], text: lines.slice(start, end + 1).join('\n') });
    i = end;
  }
  return blocks;
}

/**
 * Emit a forward-compatibility suite that proves:
 *  - unrecognized enum wire values map to the `Unknown` sentinel rather
 *    than throwing (covers the Jackson @JsonEnumDefaultValue wiring);
 *  - unknown top-level JSON fields on a model do not fail deserialization
 *    (FAIL_ON_UNKNOWN_PROPERTIES=false);
 *  - ISO-8601 timestamps round-trip through `OffsetDateTime` without
 *    precision loss.
 *
 * Tests a representative set of enums (up to MAX_ENUM_FORWARD_COMPAT) and
 * the first synthesizable model.
 */
const MAX_ENUM_FORWARD_COMPAT = 15;

function generateForwardCompatTest(spec: ApiSpec, ctx: EmitterContext): GeneratedFile | null {
  // Select multiple enums for forward-compat testing, not just the first.
  // AGGREGATE gate: each selected enum is imported as `com.workos.types.X`. In a
  // scoped run only in-scope enum files are emitted, so skip a brand-new
  // OUT-OF-SCOPE enum whose `.kt` won't exist on disk (in-scope ∪ prior manifest
  // retained; full run keeps everything).
  const enumTargets = spec.enums
    .filter((e) => e.values.length > 0)
    .filter((e) => fileExistsAfterRun(enumFilePath(e.name), isEnumInScope(e.name, ctx), ctx))
    .slice(0, MAX_ENUM_FORWARD_COMPAT);
  const sealed = sealedBases(ctx.spec.models, ctx);
  const modelTarget = spec.models.find((m) => {
    if (isListWrapperModel(m) || isListMetadataModel(m)) return false;
    if (m.fields.length === 0) return false;
    // The `Unknown` variant of a sealed base keeps each unknown field.
    if (sealed.has(m.name)) return false;
    // Same aggregate gate as the round-trip test: the model is referenced as
    // `${cls}::class.java`, so it must exist on disk after the run.
    if (!fileExistsAfterRun(modelFilePath(m.name), isModelInScope(m.name, ctx), ctx)) return false;
    // A model with a catch-all map ignores no field. It reads an unknown key
    // as an entry of the map, and refuses a value of a different type.
    if (dataClassCatchAll(m)) return false;
    return synthJsonForModelName(m.name, ctx, new Set()) !== null;
  });
  if (enumTargets.length === 0 && !modelTarget) return null;

  const enumImports = new Set<string>();
  for (const e of enumTargets) enumImports.add(`com.workos.types.${className(e.name)}`);

  const lines: string[] = [
    'package com.workos.models',
    '',
    'import com.fasterxml.jackson.core.type.TypeReference',
    'import com.workos.common.json.ObjectMapperFactory',
  ];
  for (const imp of [...enumImports].sort()) lines.push(`import ${imp}`);
  lines.push(
    'import org.junit.jupiter.api.Assertions.assertEquals',
    'import org.junit.jupiter.api.Assertions.assertNotNull',
    'import org.junit.jupiter.api.Test',
    '',
    'class GeneratedForwardCompatTest {',
    '  private val mapper = ObjectMapperFactory.create()',
  );

  for (const enumTarget of enumTargets) {
    const enumCls = className(enumTarget.name);
    lines.push(
      '',
      `  @Test`,
      `  fun \`unknown ${enumCls} wire values deserialize to Unknown\`() {`,
      '    // Simulates a future server release that introduces a new enum variant.',
      `    val parsed = mapper.readValue(${ktStringLiteral('"__oagen_new_variant__"')}, ${enumCls}::class.java)`,
      `    assertEquals(${enumCls}.Unknown, parsed)`,
      '  }',
    );
  }

  if (modelTarget) {
    const modelCls = className(modelTarget.name);
    const jsonLiteral = synthJsonForModelName(modelTarget.name, ctx, new Set())!;
    const jsonWithExtra = jsonLiteral.replace('{', '{"__oagen_future_field__": "ignored", ');
    lines.push('', `  @Test`, `  fun \`${modelCls} ignores unknown JSON fields\`() {`);
    emitJsonVal(lines, '    ', jsonWithExtra);
    lines.push(`    val parsed = mapper.readValue(json, ${modelCls}::class.java)`, '    assertNotNull(parsed)', '  }');
  }

  lines.push(
    '',
    '  @Test',
    '  fun `OffsetDateTime round-trips through the configured mapper`() {',
    '    val jsonIn = "\\"2024-01-15T12:34:56.789Z\\""',
    '    val parsed = mapper.readValue(jsonIn, object : TypeReference<java.time.OffsetDateTime>() {})',
    '    val reserialized = mapper.writeValueAsString(parsed)',
    '    // Jackson serializes OffsetDateTime as an ISO-8601 string when',
    '    // WRITE_DATES_AS_TIMESTAMPS is disabled. The wire form may choose a',
    '    // different offset representation (e.g. "+00:00" vs "Z") so compare',
    '    // logical equality of the parsed value rather than the raw string.',
    '    val reparsed = mapper.readValue(reserialized, object : TypeReference<java.time.OffsetDateTime>() {})',
    '    assertEquals(parsed.toInstant(), reparsed.toInstant())',
    '  }',
    '}',
    '',
  );

  return {
    path: `${TEST_PREFIX}com/workos/models/GeneratedForwardCompatTest.kt`,
    content: lines.join('\n'),
    overwriteExisting: true,
  };
}

function findService(ctx: EmitterContext, op: Operation): Service | undefined {
  for (const service of ctx.spec.services) {
    if (service.operations.includes(op)) return service;
  }
  return undefined;
}
