import type {
  ApiSpec,
  Service,
  Operation,
  EmitterContext,
  GeneratedFile,
  Model,
  ResolvedOperation,
  TypeRef,
} from '@workos/oagen';
import type { ApiParam } from '@workos/oagen/compat';
import { resolveRequestBodyModel } from '../shared/request-body.js';
import { phpStringLiteral } from './strings.js';
import { planOperation } from '@workos/oagen';
import {
  className,
  enumClassName,
  guardEnumCaseName,
  resolveMethodName,
  fixtureName,
  servicePropertyName,
  domainFieldName,
  resolveServiceTarget,
  buildExportedClassNameSet,
  toCamelCase,
  toPascalCase,
} from './naming.js';
import { isDispatchedUnion, isListWrapperModel, type DispatchedUnion } from './models.js';
import { generateFixtures, generateModelFixture, unionFixtureVariant } from './fixtures.js';
import { unionResponse } from './union-response.js';
import { discriminatedBaseName } from '../shared/discriminated-base.js';
import { isPlainObject } from '../shared/fixture-examples.js';
import { catchAllField, catchAllFixtureKey } from '../shared/model-utils.js';
import {
  getMountTarget,
  scopedMountGroups,
  buildHiddenParams,
  getOpDefaults,
  getOpInferFromClient,
  collectGroupedParamNames,
  groupTypeBaseName,
} from '../shared/resolved-ops.js';
import { resolveWrapperParams } from '../shared/wrapper-utils.js';
import { buildParamNames, isRedirectEndpoint, deriveVariantFieldName } from './resources.js';
import { baselineMethodParams, matchBaselineParams } from '../shared/baseline-params.js';
import { isDeleteWithoutResponse } from '../shared/delete-response.js';

// Deterministic date-time seed shared by generated call args and request-body
// assertions so the two stay in sync. TEST_DATE_TIME_WIRE is the form the
// generated client emits for `\DateTimeImmutable` through
// `Internal\DateTimeFormat::iso8601`: UTC, milliseconds, a literal `Z`.
const TEST_DATE_TIME_ARG = "new \\DateTimeImmutable('2023-01-01T00:00:00Z')";
const TEST_DATE_TIME_WIRE = '2023-01-01T00:00:00.000Z';

/**
 * Generate PHPUnit test files and fixture JSON files.
 */
export function generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];

  // TestHelper is now hand-maintained in the target SDK (@oagen-ignore-file).

  // Collect all operations per mount target using resolved per-operation mounts.
  // This correctly handles operationHint mountOn overrides (e.g., audit_logs_retention → AuditLogs).
  // In a scoped (`--services`) run this returns only the selected post-mount
  // services so we emit per-service test files for those alone. ClientTest.php
  // is a trivial constructor test (no per-model deps) and always emits. Fixtures
  // below are scoped per-model via `generateFixtures(spec, ctx)`.
  const mountGroupsFromResolved = scopedMountGroups(ctx);
  const mountGroups = new Map<string, { op: Operation; service: Service; resolvedOp?: ResolvedOperation }[]>();
  if (mountGroupsFromResolved.size > 0 || ctx.scopedServices?.size) {
    for (const [target, group] of mountGroupsFromResolved) {
      mountGroups.set(
        target,
        group.resolvedOps.map((r) => ({ op: r.operation, service: r.service, resolvedOp: r })),
      );
    }
  } else {
    // Fallback: group by service
    for (const service of spec.services) {
      const target = getMountTarget(service, ctx);
      if (!mountGroups.has(target)) mountGroups.set(target, []);
      for (const op of service.operations) {
        mountGroups.get(target)!.push({ op, service });
      }
    }
  }

  // Generate resource tests (one per mount target, all operations included)
  // Use overwriteExisting so the integration step always writes the latest
  // test content rather than attempting additive AST merge.
  for (const [target, ops] of mountGroups) {
    files.push({
      path: `tests/Service/${className(target)}Test.php`,
      content: generateMountGroupTest(target, ops, ctx),
      overwriteExisting: true,
    });
  }

  // Generate client test
  files.push({
    path: 'tests/ClientTest.php',
    content: generateClientTest(ctx),
    overwriteExisting: true,
  });

  // Generate fixture JSON files. Pass `ctx` so a scoped (`--services`) run only
  // (re)emits fixtures for SELECTED (in-scope) models; out-of-scope fixtures are
  // left untouched on disk (byte-for-byte), matching the per-model file gate in
  // models.ts. PHP has no monolithic model round-trip test — model round-trips
  // are exercised inline in the per-service `*Test.php` files (already scoped via
  // `scopedMountGroups`) — so there is no whole-suite aggregate to skip here.
  // Fixtures are fully generated artifacts: overwrite instead of deep-merging
  // into the on-disk JSON, which would preserve stale entries (e.g. a leftover
  // object-valued `metadata: { "key": {} }` map placeholder).
  const fixtures = generateFixtures(spec, ctx);
  for (const fixture of fixtures) {
    files.push({
      path: fixture.path,
      content: fixture.content,
      headerPlacement: 'skip',
      overwriteExisting: true,
    });
  }

  return files;
}

function generateMountGroupTest(
  target: string,
  ops: { op: Operation; service: Service; resolvedOp?: ResolvedOperation }[],
  ctx: EmitterContext,
): string {
  const ns = ctx.namespacePascal;
  const name = className(target);
  const accessor = servicePropertyName(target);
  const resourceName = className(resolveServiceTarget(target, buildExportedClassNameSet(ctx)));
  const lines: string[] = [];

  // No <?php here — the file header from fileHeader() provides it
  lines.push('namespace Tests\\Service;');
  lines.push('');
  lines.push('use PHPUnit\\Framework\\TestCase;');
  lines.push('use WorkOS\\TestHelper;');
  lines.push('');
  lines.push(`class ${name}Test extends TestCase`);
  lines.push('{');
  lines.push('    use TestHelper;');

  // Track emitted test names to avoid duplicates
  const emitted = new Set<string>();

  // Generate tests for all operations across all services in the mount group.
  // Uses the hand-maintained TestHelper API:
  //   - loadFixture(name) appends .json automatically
  //   - createMockClient([['status' => N, 'body' => [...]]]) wraps into Response
  for (const { op, service, resolvedOp } of ops) {
    // Skip base method when wrappers exist (matches resources.ts)
    if (resolvedOp?.wrappers && resolvedOp.wrappers.length > 0) continue;

    const plan = planOperation(op);
    const method = resolveMethodName(op, service, ctx);
    const testName = `test${method.charAt(0).toUpperCase()}${method.slice(1)}`;
    const hidden = buildHiddenParams(resolvedOp);
    const baseline = baselineMethodParams(ctx, resourceName, method);

    if (emitted.has(testName)) continue;
    emitted.add(testName);

    lines.push('');
    lines.push(`    public function ${testName}(): void`);
    lines.push('    {');

    const expectedPath = buildExpectedPath(op, ctx);
    // The method decodes a dispatched union response to one variant, and the
    // test gives it the fixture of that variant.
    const unionSample = unionResponseSample(op, ctx);
    const responseModelName = unionSample?.modelName ?? plan.responseModelName;

    if (isDeleteWithoutResponse(plan)) {
      lines.push("        $client = $this->createMockClient([['status' => 204]]);");
      lines.push(`        $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { hidden, baseline })});`);
      // Request assertions
      lines.push('        $request = $this->getLastRequest();');
      lines.push("        $this->assertSame('DELETE', $request->getMethod());");
      lines.push(`        $this->assertStringEndsWith('${expectedPath}', $request->getUri()->getPath());`);
      // Body assertions for DELETE-with-body
      if (plan.hasBody) {
        emitBodyAssertions(lines, op, ctx, hidden, baseline);
      }
    } else if (plan.isPaginated && op.pagination?.itemType.kind === 'model') {
      const fixtureStem = `list_${resolveFixtureModelName(op.pagination.itemType.name, ctx)}`;
      // Pass all params (including optional enums) to verify serialization
      lines.push(`        $fixture = $this->loadFixture('${fixtureStem}');`);
      lines.push("        $client = $this->createMockClient([['status' => 200, 'body' => $fixture]]);");
      lines.push(
        `        $result = $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { includeOptional: true, hidden, baseline })});`,
      );
      lines.push(`        $this->assertInstanceOf(\\${ns}\\PaginatedResponse::class, $result);`);
      // Request assertions
      lines.push('        $request = $this->getLastRequest();');
      lines.push(`        $this->assertSame('${op.httpMethod.toUpperCase()}', $request->getMethod());`);
      lines.push(`        $this->assertStringEndsWith('${expectedPath}', $request->getUri()->getPath());`);
      // Query string serialization assertions
      emitQueryAssertions(lines, op, ctx, hidden);
    } else if (plan.isPaginated) {
      // The items of the page are no model (a union, a scalar): the runtime
      // has no class to decode them with, and the page holds the raw items.
      lines.push(
        "        $client = $this->createMockClient([['status' => 200, 'body' => ['data' => [], 'list_metadata' => []]]]);",
      );
      lines.push(
        `        $result = $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { includeOptional: true, hidden, baseline })});`,
      );
      lines.push(`        $this->assertInstanceOf(\\${ns}\\PaginatedResponse::class, $result);`);
      // Request assertions
      lines.push('        $request = $this->getLastRequest();');
      lines.push(`        $this->assertSame('${op.httpMethod.toUpperCase()}', $request->getMethod());`);
      lines.push(`        $this->assertStringEndsWith('${expectedPath}', $request->getUri()->getPath());`);
      // Query string serialization assertions
      emitQueryAssertions(lines, op, ctx, hidden);
    } else if (isRedirectEndpoint(op, resolvedOp)) {
      // Redirect endpoint: URL is built locally, no HTTP request made.
      // Pass all params (including optional) to verify they appear in the URL.
      lines.push('        $client = $this->createMockClient([]);');
      lines.push(
        `        $result = $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { includeOptional: true, hidden, baseline })});`,
      );
      lines.push('        $this->assertIsString($result);');
      lines.push(`        $this->assertStringContainsString('${expectedPath}', $result);`);
      // Query param assertions for the generated URL
      emitRedirectQueryAssertions(lines, op, ctx, hidden, resolvedOp);
    } else if (responseModelName) {
      const modelName = className(responseModelName);
      const fixtureStem = `${fixtureName(responseModelName)}`;
      lines.push(`        $fixture = $this->loadFixture('${fixtureStem}');`);
      if (unionSample?.pin) {
        // The fixture of the variant does not have the discriminator value
        // that selects the variant.
        lines.push(
          `        $fixture[${phpStringLiteral(unionSample.property)}] = ${phpStringLiteral(unionSample.value)};`,
        );
      }
      if (op.response.kind === 'array') {
        lines.push("        $client = $this->createMockClient([['status' => 200, 'body' => [$fixture]]]);");
      } else {
        lines.push("        $client = $this->createMockClient([['status' => 200, 'body' => $fixture]]);");
      }
      lines.push(
        `        $result = $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { hidden, baseline })});`,
      );
      if (op.response.kind === 'array') {
        lines.push('        $this->assertIsArray($result);');
        lines.push(`        $this->assertInstanceOf(\\${ns}\\Resource\\${modelName}::class, $result[0]);`);
        emitFieldHydrationAssertions(lines, responseModelName, '$result[0]', '$fixture', ctx);
        emitVariantAssertions(lines, responseModelName, '$result[0]', ctx);
        // Round-trip: fromArray -> toArray must not throw
        lines.push('        $this->assertIsArray($result[0]->toArray());');
        emitCatchAllAssertions(lines, responseModelName, '$result[0]', ctx);
      } else {
        lines.push(`        $this->assertInstanceOf(\\${ns}\\Resource\\${modelName}::class, $result);`);
        emitFieldHydrationAssertions(lines, responseModelName, '$result', '$fixture', ctx);
        emitVariantAssertions(lines, responseModelName, '$result', ctx);
        // Round-trip: fromArray -> toArray must not throw
        lines.push('        $this->assertIsArray($result->toArray());');
        emitCatchAllAssertions(lines, responseModelName, '$result', ctx);
      }
      // Request assertions
      lines.push('        $request = $this->getLastRequest();');
      lines.push(`        $this->assertSame('${op.httpMethod.toUpperCase()}', $request->getMethod());`);
      lines.push(`        $this->assertStringEndsWith('${expectedPath}', $request->getUri()->getPath());`);
      // Body assertions for POST/PUT/PATCH, and for a DELETE that sends a
      // body and returns a model (the 204 branch above asserts the body of a
      // DELETE that returns nothing).
      if (plan.hasBody && (plan.isDelete || ['post', 'put', 'patch'].includes(op.httpMethod.toLowerCase()))) {
        emitBodyAssertions(lines, op, ctx, hidden, baseline);
      }
    } else {
      lines.push("        $client = $this->createMockClient([['status' => 200, 'body' => []]]);");
      lines.push(`        $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { hidden, baseline })});`);
      // Request assertions
      lines.push('        $request = $this->getLastRequest();');
      lines.push(`        $this->assertSame('${op.httpMethod.toUpperCase()}', $request->getMethod());`);
      lines.push(`        $this->assertStringEndsWith('${expectedPath}', $request->getUri()->getPath());`);
    }

    lines.push('    }');
  }

  // Generate tests for wrapper methods (union split operations)
  for (const resolved of ctx.resolvedOperations ?? []) {
    if (resolved.mountOn !== target) continue;
    for (const wrapper of resolved.wrappers ?? []) {
      const method = toCamelCase(wrapper.name);
      const testName = `test${method.charAt(0).toUpperCase()}${method.slice(1)}`;

      if (emitted.has(testName)) continue;
      emitted.add(testName);

      const op = resolved.operation;
      const unionSample = unionResponseSample(op, ctx);
      const responseModel = unionSample?.modelName ?? (op.response.kind === 'model' ? op.response.name : null);
      // The wrapper decodes an array of a dispatched union item by item.
      const isUnionArray = unionSample !== undefined && op.response.kind === 'array';

      lines.push('');
      lines.push(`    public function ${testName}(): void`);
      lines.push('    {');

      // Build required args for wrapper methods
      const wrapperArgs = buildWrapperTestArgs(wrapper, ctx);

      if (responseModel) {
        const modelName = className(responseModel);
        const fixtureStem = `${fixtureName(responseModel)}`;
        lines.push(`        $fixture = $this->loadFixture('${fixtureStem}');`);
        if (unionSample?.pin) {
          lines.push(
            `        $fixture[${phpStringLiteral(unionSample.property)}] = ${phpStringLiteral(unionSample.value)};`,
          );
        }
        const body = isUnionArray ? '[$fixture]' : '$fixture';
        lines.push(`        $client = $this->createMockClient([['status' => 200, 'body' => ${body}]]);`);
        lines.push(`        $result = $client->${accessor}()->${method}(${wrapperArgs});`);
        lines.push(
          `        $this->assertInstanceOf(\\${ns}\\Resource\\${modelName}::class, ${isUnionArray ? '$result[0]' : '$result'});`,
        );
      } else {
        lines.push("        $client = $this->createMockClient([['status' => 200, 'body' => []]]);");
        lines.push(`        $client->${accessor}()->${method}(${wrapperArgs});`);
        lines.push('        $this->assertTrue(true);');
      }

      lines.push('    }');
    }
  }

  // Pagination boundary test: verify iteration works when before/after cursors are null
  const firstPaginatedOp = ops.find(({ op }) => {
    const p = planOperation(op);
    return p.isPaginated && op.pagination?.itemType.kind === 'model';
  });
  if (firstPaginatedOp) {
    const testName = 'testPaginationBoundary';
    if (!emitted.has(testName)) {
      emitted.add(testName);
      const op = firstPaginatedOp.op;
      const paginatedHidden = buildHiddenParams(firstPaginatedOp.resolvedOp);
      const itemType = op.pagination!.itemType as { name: string };
      const fixtureStem = `list_${resolveFixtureModelName(itemType.name, ctx)}`;
      const method = resolveMethodName(op, firstPaginatedOp.service, ctx);
      const baseline = baselineMethodParams(ctx, resourceName, method);

      lines.push('');
      lines.push(`    public function ${testName}(): void`);
      lines.push('    {');
      lines.push(`        $fixture = $this->loadFixture('${fixtureStem}');`);
      lines.push('        // Ensure cursors are null (first/last page boundary)');
      lines.push("        $fixture['list_metadata']['before'] = null;");
      lines.push("        $fixture['list_metadata']['after'] = null;");
      lines.push("        $client = $this->createMockClient([['status' => 200, 'body' => $fixture]]);");
      lines.push(
        `        $result = $client->${accessor}()->${method}(${buildTestArgs(op, ctx, { hidden: paginatedHidden, baseline })});`,
      );
      lines.push(`        $this->assertInstanceOf(\\${ns}\\PaginatedResponse::class, $result);`);
      lines.push('        // Verify cursors are null on boundary page');
      lines.push("        $this->assertNull($result->listMetadata['before']);");
      lines.push("        $this->assertNull($result->listMetadata['after']);");
      lines.push('        // Iterating should not throw on null cursors');
      lines.push('        foreach ($result as $item) {');
      lines.push('            $this->assertNotNull($item);');
      lines.push('            break;');
      lines.push('        }');
      lines.push('    }');
    }
  }

  lines.push('}');
  return lines.join('\n');
}

function generateClientTest(ctx: EmitterContext): string {
  const ns = ctx.namespacePascal;
  const lines: string[] = [];

  // No <?php here — the file header from fileHeader() provides it
  lines.push('namespace Tests;');
  lines.push('');
  lines.push('use PHPUnit\\Framework\\TestCase;');
  lines.push(`use ${ns}\\${ns};`);
  lines.push('');
  lines.push('class ClientTest extends TestCase');
  lines.push('{');
  lines.push('    public function testConstructor(): void');
  lines.push('    {');
  lines.push(`        $client = new ${ns}(apiKey: 'test-key');`);
  lines.push('        $this->assertNotNull($client);');
  lines.push('    }');
  lines.push('}');

  return lines.join('\n');
}

/** Resolve baseline-required inputs to the current parameter spelling. */
function requiredBaselineNames(
  op: Operation,
  names: ReturnType<typeof buildParamNames>,
  baseline: ApiParam[] = [],
): Set<string> {
  const current = new Set([
    ...op.pathParams.map((p) => toCamelCase(p.name)),
    ...names.query.values(),
    ...names.body.values(),
    ...(op.parameterGroups ?? []).map((group) => toCamelCase(group.name)),
    'options',
  ]);
  const matches = matchBaselineParams(
    [...current].map((name) => ({ name })),
    baseline,
  );
  return new Set(baseline.filter((p) => !p.optional).map((p) => matches.get(p.name)?.name ?? p.name));
}

/**
 * A test request must satisfy one branch, not an arbitrary mix of alternatives.
 * Prefer the first branch that supplies every baseline-required input.
 */
function testRequestBodyModel(
  op: Operation,
  ctx: EmitterContext,
  baseline?: ApiParam[],
  hidden: Set<string> = new Set(),
): Model | null {
  const names = buildParamNames(op, resolveRequestBodyModel(op, ctx.spec.models, 'PHP'), hidden);
  const leaves = (ref: TypeRef): TypeRef[] => (ref.kind === 'union' ? ref.variants.flatMap(leaves) : [ref]);
  const branches = (op.requestBody ? leaves(op.requestBody) : []).map((requestBody) =>
    resolveRequestBodyModel({ ...op, requestBody }, ctx.spec.models, 'PHP'),
  );
  if (branches.length === 0) return null;
  const required = requiredBaselineNames(op, names, baseline);
  const otherNames = new Set([...op.pathParams.map((p) => toCamelCase(p.name)), ...names.query.values()]);
  const supplies = (model: Model | null): boolean => {
    const supplied = new Set(otherNames);
    for (const f of model?.fields ?? []) {
      const phpName = names.body.get(f.name);
      if (phpName) supplied.add(phpName);
    }
    return [...required].every((name) => supplied.has(name));
  };
  return branches.find(supplies) ?? branches[0];
}

function buildTestArgs(
  op: Operation,
  ctx: EmitterContext,
  opts?: { includeOptional?: boolean; hidden?: Set<string>; baseline?: ApiParam[] },
): string {
  const includeOptional = opts?.includeOptional ?? false;
  const hidden = opts?.hidden ?? new Set<string>();
  const args: string[] = [];
  const usedNames = new Set<string>();

  // Baseline-preserved slots may differ from schema order; names work in either order.
  for (const p of op.pathParams) {
    const value =
      p.type.kind === 'enum' || p.type.kind === 'model' ? generateTestValue(p.type, ctx) : `'test_${p.name}'`;
    args.push(opts?.baseline ? `${toCamelCase(p.name)}: ${value}` : value);
    usedNames.add(toCamelCase(p.name));
  }

  // Required body fields
  const mergedBody = resolveRequestBodyModel(op, ctx.spec.models, 'PHP');
  const names = buildParamNames(op, mergedBody, hidden);
  const required = requiredBaselineNames(op, names, opts?.baseline);
  const bodyModel = testRequestBodyModel(op, ctx, opts?.baseline, hidden);
  if (bodyModel) {
    for (const f of bodyModel.fields) {
      const phpName = names.body.get(f.name);
      if (!phpName) continue;
      if (!f.required && !includeOptional && !required.has(phpName)) continue;
      if (usedNames.has(phpName)) continue;
      usedNames.add(phpName);
      args.push(`${phpName}: ${generateTestValue(f.type, ctx)}`);
    }
  }

  // Parameter group args (union-typed) — emit first variant constructor
  const groupedParamNames = collectGroupedParamNames(op);
  for (const group of op.parameterGroups ?? []) {
    if (!group.optional || includeOptional) {
      const variant = group.variants[0];
      const variantClass = `${className(groupTypeBaseName(group))}${className(variant.name)}`;
      // A group member is not always a string — it can be a model, an enum, or
      // an array (a connection's `saml_options`, a membership's `role_slugs`).
      // Route through generateTestValue so the stub matches the member type.
      const variantArgs = variant.parameters
        .map((p) => `${deriveVariantFieldName(p.name, group.name)}: ${generateTestValue(p.type, ctx)}`)
        .join(', ');
      args.push(`${toCamelCase(group.name)}: new \\${ctx.namespacePascal}\\Service\\${variantClass}(${variantArgs})`);
    }
  }

  // Query params (skip grouped params — they're handled above)
  for (const q of op.queryParams) {
    if (hidden.has(q.name)) continue;
    if (groupedParamNames.has(q.name)) continue;
    const phpName = names.query.get(q.name);
    if (!phpName) continue;
    if (!q.required && !includeOptional && !required.has(phpName)) continue;
    if (usedNames.has(phpName)) continue;
    usedNames.add(phpName);
    args.push(`${phpName}: ${generateTestValue(q.type, ctx)}`);
  }

  // No single branch supplies every baseline-required input: fill the rest from the merged body.
  for (const f of mergedBody?.fields ?? []) {
    const phpName = names.body.get(f.name);
    if (!phpName || !required.has(phpName) || usedNames.has(phpName)) continue;
    usedNames.add(phpName);
    args.push(`${phpName}: ${generateTestValue(f.type, ctx)}`);
  }

  return args.join(', ');
}

function generateTestValue(ref: TypeRef, ctx?: EmitterContext): string {
  switch (ref.kind) {
    case 'literal':
      return typeof ref.value === 'string' ? phpStringLiteral(ref.value) : String(ref.value);
    case 'union':
      return generateTestValue(ref.variants[0], ctx);
    case 'primitive':
      if (ref.format === 'date-time') {
        return TEST_DATE_TIME_ARG;
      }
      switch (ref.type) {
        case 'string':
          return "'test_value'";
        case 'integer':
          return '1';
        case 'number':
          return '1.0';
        case 'boolean':
          return 'true';
        default:
          return "'test_value'";
      }
    case 'enum': {
      // Use the first enum value so PHP type-checking passes
      if (ctx && ref.name) {
        const e = ctx.spec.enums.find((en) => en.name === ref.name);
        if (e && e.values.length > 0) {
          const enumClass = enumClassName(ref.name);
          // Must match the case-name logic in enums.ts
          const caseName = guardEnumCaseName(toPascalCase(String(e.values[0].name).toLowerCase()));
          return `\\WorkOS\\Resource\\${enumClass}::${caseName}`;
        }
      }
      return "'test_value'";
    }
    case 'array':
      return '[]';
    case 'map':
      return '[]';
    case 'nullable':
      return generateTestValue(ref.inner, ctx);
    case 'model': {
      if (ref.name) {
        const modelClass = className(ref.name);
        const fixtureStem = fixtureName(ref.name);
        return `\\WorkOS\\Resource\\${modelClass}::fromArray($this->loadFixture('${fixtureStem}'))`;
      }
      return '[]';
    }
    default:
      return "'test_value'";
  }
}

/**
 * Build test arguments for wrapper method calls, providing values for required exposed params.
 */
function buildWrapperTestArgs(wrapper: import('@workos/oagen').ResolvedWrapper, ctx: EmitterContext): string {
  const params = resolveWrapperParams(wrapper, ctx);
  const args: string[] = [];
  for (const { paramName, field, isOptional } of params) {
    if (isOptional) continue;
    const phpName = toCamelCase(paramName);
    const value = field ? generateTestValue(field.type, ctx) : "'test_value'";
    args.push(`${phpName}: ${value}`);
  }
  return args.join(', ');
}

/**
 * Resolve the fixture model name, unwrapping list wrapper models to match
 * the fixture generator's naming (which unwraps before naming).
 */
function resolveFixtureModelName(modelName: string, ctx: EmitterContext): string {
  const model = ctx.spec.models.find((m: Model) => m.name === modelName);
  if (model && isListWrapperModel(model)) {
    const dataField = model.fields.find((f) => f.name === 'data');
    if (dataField?.type.kind === 'array' && dataField.type.items.kind === 'model') {
      return fixtureName(dataField.type.items.name);
    }
  }
  return fixtureName(modelName);
}

/**
 * Build the expected URL path for an operation, substituting test values for path params.
 */
function buildExpectedPath(op: Operation, ctx: EmitterContext): string {
  let path = op.path.replace(/^\//, '');
  for (const p of op.pathParams) {
    if (p.type.kind === 'enum' && (p.type as { name: string }).name) {
      // Use the actual first enum backing value for the path
      const e = ctx.spec.enums.find((en) => en.name === (p.type as { name: string }).name);
      const firstValue = e?.values[0]?.value;
      path = path.replace(`{${p.name}}`, firstValue != null ? String(firstValue) : `test_${p.name}`);
    } else {
      path = path.replace(`{${p.name}}`, `test_${p.name}`);
    }
  }
  return path;
}

/**
 * Emit field hydration assertions: verify that deserialized model fields
 * match the fixture data. Checks up to 2 primitive string fields (id + one more).
 */
function emitFieldHydrationAssertions(
  lines: string[],
  modelName: string,
  resultVar: string,
  fixtureVar: string,
  ctx: EmitterContext,
): void {
  const model = ctx.spec.models.find((m) => m.name === modelName);
  if (!model) return;

  // Pick required primitive string fields for assertion (id first, then others)
  const candidates = model.fields.filter(
    (f) => f.required && f.type.kind === 'primitive' && f.type.type === 'string' && !f.type.format,
  );
  const idField = candidates.find((f) => f.name === 'id');
  const others = candidates.filter((f) => f.name !== 'id');
  const assertFields = [idField, others[0]].filter(Boolean);

  for (const f of assertFields) {
    if (!f) continue;
    // DOMAIN identifier: the deserialized model's PHP property (honors `domainName`).
    // The fixture key `f.name` is the WIRE key and stays unchanged.
    const phpProp = domainFieldName(f);
    lines.push(`        $this->assertSame(${fixtureVar}['${f.name}'], ${resultVar}->${phpProp});`);
  }
}

/**
 * The variant that the test of a dispatched union response uses: the model
 * whose fixture the mock returns, and the discriminator value that selects it.
 * `pin` is true when the fixture of the model does not have that value (the
 * model has no literal for its discriminator property), so the test must set
 * it.
 */
function unionResponseSample(
  op: Operation,
  ctx: EmitterContext,
): { property: string; value: string; modelName: string; pin: boolean } | undefined {
  const response = unionResponse(op);
  if (!response) return undefined;
  const variant = unionFixtureVariant(response.union);
  const field = ctx.spec.models
    .find((m) => m.name === variant.modelName)
    ?.fields.find((f) => f.name === variant.property);
  const pin = !(field?.type.kind === 'literal' && field.type.value === variant.value && field.example === undefined);
  return { ...variant, pin };
}

/**
 * Where a field holds a union that replaces a lossy discriminated base (see
 * `discriminated-base.ts`): the value itself, each item of an array, or each
 * value of a map. `undefined` for each other field.
 */
function variantPosition(ref: TypeRef): { union: DispatchedUnion; kind: 'value' | 'array' | 'map' } | undefined {
  const bare = (type: TypeRef): TypeRef => (type.kind === 'nullable' ? type.inner : type);
  const type = bare(ref);
  const kind = type.kind === 'array' ? 'array' : type.kind === 'map' ? 'map' : 'value';
  const union = bare(type.kind === 'array' ? type.items : type.kind === 'map' ? type.valueType : type);
  return isDispatchedUnion(union) && discriminatedBaseName(union) !== undefined ? { union, kind } : undefined;
}

/**
 * Emit the assertions for each field of a response model that holds a union
 * that replaces a lossy discriminated base: the value has the class of the
 * variant that the fixture shows, and the field is the same after a round trip
 * through JSON.
 *
 * A union that the IR has throws for a discriminator value that the mapping
 * does not have, so the decode of the fixture already proves its dispatch. A
 * union with a base class does not throw. Without these assertions a dispatch
 * that fails gives the base class, the variant fields are lost, and no test
 * fails.
 */
function emitVariantAssertions(lines: string[], modelName: string, resultVar: string, ctx: EmitterContext): void {
  const model = ctx.spec.models.find((m) => m.name === modelName);
  if (!model) return;
  // The catch-all map has its own assertions (`emitCatchAllAssertions`).
  const catchAll = catchAllField(model);
  const positions = model.fields.flatMap((field) => {
    const position = field === catchAll ? undefined : variantPosition(field.type);
    return position ? [{ field, ...position }] : [];
  });
  if (positions.length === 0) return;

  const modelMap = new Map(ctx.spec.models.map((m) => [m.name, m]));
  const enumMap = new Map(ctx.spec.enums.map((e) => [e.name, e]));
  const fixture = generateModelFixture(model, modelMap, enumMap);
  const resource = (name: string) => `\\${ctx.namespacePascal}\\Resource\\${className(name)}`;
  let hasRoundTrip = false;
  for (const { field, union, kind } of positions) {
    // DOMAIN identifier: the deserialized model's PHP property. The fixture
    // key `field.name` is the WIRE key.
    const prop = `${resultVar}->${domainFieldName(field)}`;
    const value: unknown = fixture[field.name];
    // The sample of the union in the fixture, and the PHP expression for it.
    let sample: unknown = value;
    let element = prop;
    if (kind === 'array') {
      sample = Array.isArray(value) ? value[0] : undefined;
      element = `${prop}[0]`;
    } else if (kind === 'map') {
      const key = isPlainObject(value) ? Object.keys(value)[0] : undefined;
      sample = key === undefined ? undefined : (value as Record<string, unknown>)[key];
      element = `${prop}[${phpStringLiteral(key ?? '')}]`;
    }
    if (!isPlainObject(sample)) continue;

    const { property, mapping } = union.discriminator;
    const variantName: string | undefined = mapping[String(sample[property])];
    lines.push(
      `        $this->assertInstanceOf(${resource(variantName ?? discriminatedBaseName(union)!)}::class, ${element});`,
    );
    // `toArray()` writes the discriminator value back only for a variant that
    // has the property as a field.
    if (variantName && !modelMap.get(variantName)?.fields.some((f) => f.name === property)) continue;
    if (!hasRoundTrip) {
      hasRoundTrip = true;
      lines.push(
        `        $roundTrip = ${resource(modelName)}::fromArray(json_decode(json_encode(${resultVar}), true));`,
      );
    }
    lines.push(`        $this->assertEquals(${prop}, $roundTrip->${domainFieldName(field)});`);
  }
}

/**
 * Emit the assertions for a response model that has a catch-all map: the
 * fixture's sample entry, and no named field, is in the property; `toArray()`
 * writes the entry at the top level, with no `additionalProperties` key; and
 * the entries survive a round trip through JSON.
 */
function emitCatchAllAssertions(lines: string[], modelName: string, resultVar: string, ctx: EmitterContext): void {
  const model = ctx.spec.models.find((m) => m.name === modelName);
  const catchAll = model ? catchAllField(model) : undefined;
  if (!model || !catchAll) return;
  // The model emitter drops the catch-all when a named field takes its PHP name.
  if (model.fields.some((f) => f !== catchAll && domainFieldName(f) === domainFieldName(catchAll))) return;

  const property = `${resultVar}->${domainFieldName(catchAll)}`;
  const key = phpStringLiteral(catchAllFixtureKey(model)!);
  const valueType = (catchAll.type as { valueType: TypeRef }).valueType;
  const cls = `\\${ctx.namespacePascal}\\Resource\\${className(modelName)}`;
  lines.push(`        $this->assertSame([${key}], array_keys(${property}));`);
  if (valueType.kind === 'model') {
    lines.push(
      `        $this->assertInstanceOf(\\${ctx.namespacePascal}\\Resource\\${className(valueType.name)}::class, ${property}[${key}]);`,
    );
  }
  lines.push(`        $this->assertArrayHasKey(${key}, ${resultVar}->toArray());`);
  if (!model.fields.some((f) => f !== catchAll && f.name === catchAll.name)) {
    lines.push(`        $this->assertArrayNotHasKey(${phpStringLiteral(catchAll.name)}, ${resultVar}->toArray());`);
  }
  lines.push(
    `        $this->assertEquals(${property}, ${cls}::fromArray(json_decode(json_encode(${resultVar}), true))->${domainFieldName(catchAll)});`,
  );
}

/**
 * Emit query string assertions for list operations.
 * Asserts that all query params (including optional enums) are serialized correctly.
 */
function emitQueryAssertions(lines: string[], op: Operation, ctx: EmitterContext, hidden?: Set<string>): void {
  if (op.queryParams.length === 0) return;
  const groupedParams = collectGroupedParamNames(op);
  lines.push('        parse_str($request->getUri()->getQuery(), $query);');
  // Assert first variant's params from parameter groups
  for (const group of op.parameterGroups ?? []) {
    const variant = group.variants[0];
    for (const param of variant.parameters) {
      lines.push(`        $this->assertSame('test_value', $query['${param.name}']);`);
    }
  }
  for (const q of op.queryParams) {
    if (hidden?.has(q.name)) continue;
    if (groupedParams.has(q.name)) continue;
    const innerType =
      q.type.kind === 'nullable' ? (q.type as { inner: { kind: string; type?: string; name?: string } }).inner : q.type;
    if (innerType.kind === 'enum' && innerType.name) {
      // Assert enum is serialized as its backing value, not the enum instance
      const e = ctx.spec.enums.find((en) => en.name === innerType.name);
      if (e && e.values.length > 0) {
        lines.push(`        $this->assertSame('${e.values[0].value}', $query['${q.name}']);`);
      }
    } else if (innerType.kind === 'primitive') {
      if ((innerType as { format?: string }).format === 'date-time') {
        lines.push(`        $this->assertArrayHasKey('${q.name}', $query);`);
      } else {
        switch (innerType.type) {
          case 'string':
            lines.push(`        $this->assertSame('test_value', $query['${q.name}']);`);
            break;
          case 'integer':
          case 'number':
            lines.push(`        $this->assertArrayHasKey('${q.name}', $query);`);
            break;
          case 'boolean':
            lines.push(`        $this->assertArrayHasKey('${q.name}', $query);`);
            break;
        }
      }
    }
  }
}

/**
 * Emit query param assertions for redirect endpoint URLs.
 * Parses the query string from the built URL and asserts visible params,
 * hidden defaults (e.g., response_type), and inferred client fields (e.g., client_id).
 */
function emitRedirectQueryAssertions(
  lines: string[],
  op: Operation,
  ctx: EmitterContext,
  hidden: Set<string>,
  resolvedOp?: ResolvedOperation,
): void {
  const hasVisibleQueryParams = op.queryParams.some((q) => !hidden.has(q.name));
  const defaults = getOpDefaults(resolvedOp);
  const inferred = getOpInferFromClient(resolvedOp);
  if (!hasVisibleQueryParams && Object.keys(defaults).length === 0 && inferred.length === 0) return;

  lines.push("        parse_str(parse_url($result, PHP_URL_QUERY) ?? '', $query);");

  // Assert visible query params (same logic as emitQueryAssertions but reading from $query parsed from URL)
  for (const q of op.queryParams) {
    if (hidden.has(q.name)) continue;
    const innerType =
      q.type.kind === 'nullable' ? (q.type as { inner: { kind: string; type?: string; name?: string } }).inner : q.type;
    if (innerType.kind === 'enum' && innerType.name) {
      const e = ctx.spec.enums.find((en) => en.name === innerType.name);
      if (e && e.values.length > 0) {
        lines.push(`        $this->assertSame('${e.values[0].value}', $query['${q.name}']);`);
      }
    } else if (innerType.kind === 'primitive') {
      switch (innerType.type) {
        case 'string':
          lines.push(`        $this->assertSame('test_value', $query['${q.name}']);`);
          break;
        case 'integer':
        case 'number':
        case 'boolean':
          lines.push(`        $this->assertArrayHasKey('${q.name}', $query);`);
          break;
      }
    }
  }

  // Assert hidden defaults (e.g., response_type => 'code')
  for (const [key, value] of Object.entries(defaults)) {
    lines.push(`        $this->assertSame('${value}', $query['${key}']);`);
  }

  // Assert inferred client fields are present (e.g., client_id)
  for (const key of inferred) {
    lines.push(`        $this->assertArrayHasKey('${key}', $query);`);
  }
}

/**
 * Emit body field assertions for POST/PUT/PATCH operations.
 * Only asserts primitive required fields (strings, numbers, booleans).
 */
function emitBodyAssertions(
  lines: string[],
  op: Operation,
  ctx: EmitterContext,
  hidden?: Set<string>,
  baseline?: ApiParam[],
): void {
  const bodyModel = testRequestBodyModel(op, ctx, baseline, hidden);
  if (!bodyModel) return;
  // Skip fields that collide with path param names (they get deduped in the resource)
  const pathParamNames = new Set(op.pathParams.map((p) => p.name));
  const primitiveRequired = bodyModel.fields.filter(
    (f) =>
      f.required &&
      (f.type.kind === 'primitive' || f.type.kind === 'literal') &&
      !pathParamNames.has(f.name) &&
      !hidden?.has(f.name),
  );
  if (primitiveRequired.length === 0) return;

  lines.push('        $body = json_decode((string) $request->getBody(), true);');
  for (const f of primitiveRequired) {
    if (f.type.kind === 'literal') {
      lines.push(`        $this->assertSame(${generateTestValue(f.type, ctx)}, $body['${f.name}']);`);
    } else if (f.type.kind === 'primitive' && f.type.format === 'date-time') {
      // Serialized by the client via DateTimeFormat::iso8601, not the raw string seed.
      lines.push(`        $this->assertSame('${TEST_DATE_TIME_WIRE}', $body['${f.name}']);`);
    } else if (f.type.kind === 'primitive' && f.type.type === 'string') {
      lines.push(`        $this->assertSame('test_value', $body['${f.name}']);`);
    } else if (f.type.kind === 'primitive' && f.type.type === 'integer') {
      lines.push(`        $this->assertSame(1, $body['${f.name}']);`);
    } else if (f.type.kind === 'primitive' && f.type.type === 'boolean') {
      lines.push(`        $this->assertTrue($body['${f.name}']);`);
    } else {
      lines.push(`        $this->assertArrayHasKey('${f.name}', $body);`);
    }
  }
}
