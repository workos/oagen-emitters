import fs from 'node:fs';
import path from 'node:path';
import { liveSurfaceHasFunction } from './live-surface.js';
import type {
  ApiSpec,
  Service,
  Operation,
  Model,
  Field,
  TypeRef,
  Parameter,
  Enum,
  EmitterContext,
  GeneratedFile,
} from '@workos/oagen';
import { ID_PREFIXES } from './fixtures.js';
import { tsPropertyName, tsStringLiteral } from './strings.js';
import {
  fieldName,
  wireFieldName,
  domainFieldName,
  fileName,
  resolveServiceDir,
  servicePropertyName,
  resolveMethodName,
  resolveInterfaceName,
  isHandOwnedModel,
  resolveServiceName,
  wireInterfaceName,
  getDiscriminatedTestBranches,
  toCamelCase,
  toPascalCase,
} from './naming.js';
import { catchAllSample, generateFixtures, buildBranchFixture, exampleFixtureValue } from './fixtures.js';
import { isPlainObject } from '../shared/fixture-examples.js';
import { buildSkipFormatFields, hasFormatConversion, needsNullGuard } from './field-plan.js';
import { importsForSuite, readPriorSerializerSuites, type PriorSerializerSuites } from './serializer-suites.js';
import {
  assertDeleteResponseIsSupported,
  resolveResourceClassName,
  resolveResourceDir,
  ignoredResourceMethodNames,
} from './resources.js';
import {
  assignModelsToServices,
  createServiceDirResolver,
  uncoveredOperations,
  relativeImport,
  isListMetadataModel,
  isListWrapperModel,
  modelHasNewFields,
  computeNonEventReachable,
  unwrapListModel,
} from './utils.js';
import { groupByMount, buildResolvedLookup, lookupResolved, isMountInScope } from '../shared/resolved-ops.js';
import { isNodeOwnedService, nodeOptions, planOperationFor, enumValueRemap } from './options.js';
import { isDeleteWithoutResponse } from '../shared/delete-response.js';
import { variantDispatchOf } from './variant-dispatch.js';

type BaselineMethod = {
  params: Array<{ name: string; type: string; optional?: boolean; passingStyle?: string }>;
  returnType?: string;
};

function operationOverrideFor(ctx: EmitterContext, op: Operation) {
  return nodeOptions(ctx).operationOverrides?.[`${op.httpMethod.toUpperCase()} ${op.path}`];
}

function baselineMethodFor(service: Service, method: string, ctx: EmitterContext): BaselineMethod | undefined {
  const serviceClass = resolveResourceClassName(service, ctx);
  return ctx.apiSurface?.classes?.[serviceClass]?.methods?.[method]?.[0] as BaselineMethod | undefined;
}

function optionsObjectParam(method: BaselineMethod | undefined): { name: string; type: string } | undefined {
  if (!method || method.params.length !== 1) return undefined;
  const [param] = method.params;
  if (param.name !== 'options') return undefined;
  if (param.passingStyle && param.passingStyle !== 'options_object') return undefined;
  // Strip the `| undefined` arm of an optional param's surface type so the
  // bare type name is used (mirrors resources.ts optionsObjectParam).
  const type = param.type?.replace(/(?:\s*\|\s*(?:undefined|null))+\s*$/, '').trim();
  if (!type || /^(Record|object|any|unknown)\b/.test(type)) return undefined;
  return { name: param.name, type };
}

function configuredOptionsMethod(ctx: EmitterContext, op: Operation): BaselineMethod | undefined {
  const optionsType = operationOverrideFor(ctx, op)?.optionsType;
  if (!optionsType) return undefined;
  return {
    params: [{ name: 'options', type: optionsType, passingStyle: 'options_object' }],
  };
}

function methodOptionsName(method: string, serviceClass: string): string {
  if (method === 'list') return `${toPascalCase(serviceClass)}ListOptions`;
  return `${toPascalCase(method)}Options`;
}

function hasOptionsInput(op: Operation, plan: any): boolean {
  return op.pathParams.length > 0 || plan.hasBody || plan.isPaginated || op.queryParams.length > 0;
}

function optionsMethodFor(
  service: Service,
  method: string,
  op: Operation,
  plan: any,
  ctx: EmitterContext,
): BaselineMethod | undefined {
  const baseline = baselineMethodFor(service, method, ctx);
  if (optionsObjectParam(baseline)) return baseline;

  const configured = configuredOptionsMethod(ctx, op);
  if (configured) return configured;

  if (!hasOptionsInput(op, plan)) return baseline;
  return {
    params: [
      {
        name: 'options',
        type: methodOptionsName(method, resolveResourceClassName(service, ctx)),
        passingStyle: 'options_object',
      },
    ],
  };
}

function autoPaginatableItemType(returnType: string | undefined): string | undefined {
  return returnType?.match(/\bAutoPaginatable<\s*([A-Za-z_$][\w$]*)/)?.[1];
}

export function generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
  const files: GeneratedFile[] = [];

  // Generate fixture JSON files
  const fixtures = generateFixtures(spec, ctx);
  for (const f of fixtures) {
    files.push({ path: f.path, content: f.content, headerPlacement: 'skip', skipIfExists: true });
  }

  // Build model lookup for response field assertions
  const modelMap = new Map(spec.models.map((m) => [m.name, m]));

  // Generate test files per mount target — merges all sub-services into one
  // test file. Skip operations already covered by existing hand-written classes.
  const mountGroups = groupByMount(ctx);

  // Build mount-target → property name map so tests use the same accessor
  // as the generated client, even when the mount target name doesn't match
  // any IR service name directly.
  const mountAccessors = new Map<string, string>();
  for (const r of ctx.resolvedOperations ?? []) {
    if (!mountAccessors.has(r.mountOn)) {
      mountAccessors.set(r.mountOn, servicePropertyName(r.mountOn));
    }
  }

  const testEntries: Array<{ name: string; operations: Operation[] }> =
    mountGroups.size > 0 || ctx.scopedServices?.size
      ? [...mountGroups].map(([name, group]) => ({ name, operations: group.operations }))
      : spec.services.map((s) => ({ name: resolveResourceClassName(s, ctx), operations: s.operations }));

  // When integrating into an existing SDK, only generate tests for services
  // that have a registered property on the WorkOS class.  The WorkOS client
  // file uses skipIfExists, so new service properties aren't added — tests
  // referencing workos.<service> would fail at compile time.
  const baselineWorkOSProps = new Set<string>();
  if (ctx.apiSurface?.classes?.['WorkOS']?.methods) {
    // The extractor stores property accessors as methods
    for (const name of Object.keys(ctx.apiSurface.classes['WorkOS'].methods)) {
      baselineWorkOSProps.add(name);
    }
  }
  if (ctx.apiSurface?.classes?.['WorkOS']?.properties) {
    for (const name of Object.keys(ctx.apiSurface.classes['WorkOS'].properties)) {
      baselineWorkOSProps.add(name);
    }
  }

  for (const { name: mountName, operations } of testEntries) {
    // Scope gate: in a scoped (`--services`) run, only emit per-service test
    // files for the selected post-mount names. `mountName` is the mount-group
    // key (the POST-MOUNT name that matches `ctx.scopedServices`). Applied as an
    // additional early continue ahead of the node-owned/coverage skip logic.
    if (!isMountInScope(mountName, ctx)) continue;
    if (operations.length === 0) continue;
    const mergedService: Service = { name: mountName, operations };
    const isOwnedService = isNodeOwnedService(ctx, mountName, resolveResourceClassName(mergedService, ctx));
    const ops = isOwnedService ? operations : uncoveredOperations(mergedService, ctx);
    if (ops.length === 0) continue;
    // Methods hand-owned inside an `@oagen-ignore` region of the resource
    // file: resources.ts skips generating those methods, so a generated test
    // would reference a shape that no longer matches the preserved hand-written
    // signature (e.g. SSO's `getAuthorizationUrl` returns a string, not
    // `{ url }`). Their `describe` blocks are skipped below, but the ops are
    // still passed through so entity-assertion helpers their preserved
    // hand-written test blocks rely on continue to be emitted.
    const ignoredMethodNames = ignoredResourceMethodNames(
      ctx,
      `src/${resolveResourceDir(mergedService, ctx)}/${fileName(resolveResourceClassName(mergedService, ctx))}.ts`,
    );

    // Skip tests for services without a WorkOS property in the baseline
    const propName = mountAccessors.get(mountName) ?? servicePropertyName(mountName);
    if (ctx.apiSurface && baselineWorkOSProps.size > 0 && !baselineWorkOSProps.has(propName)) continue;

    // Skip when the resource class diverges from the mount accessor — this
    // happens for services with constructor-incompatible baselines (e.g.
    // hand-written `Webhooks(crypto)` forks the emitted ops onto
    // `WebhooksEndpoints`). The generated test would do
    // `workos.<propName>.fooMethod(...)`, but those methods live on a
    // different class, so the test would fail to compile.
    const resourceClass = resolveResourceClassName(mergedService, ctx);
    if (resourceClass !== mountName) continue;

    const testService = ops.length < operations.length ? { ...mergedService, operations: ops } : mergedService;
    files.push(generateServiceTest(testService, spec, ctx, modelMap, mountAccessors, ignoredMethodNames));
  }

  // Generate serializer round-trip tests
  const serializerTests = generateSerializerTests(spec, ctx, new Set(fixtures.map((f) => f.path)));
  for (const f of serializerTests) {
    files.push(f);
  }

  return files;
}

function generateServiceTest(
  service: Service,
  spec: ApiSpec,
  ctx: EmitterContext,
  modelMap: Map<string, Model>,
  mountAccessors?: Map<string, string>,
  ignoredMethodNames: Set<string> = new Set(),
): GeneratedFile {
  const resolvedName = resolveResourceClassName(service, ctx);
  const serviceDir = resolveResourceDir(service, ctx);
  const serviceClass = resolvedName;
  // Accessor stays un-suffixed so `client.organizationMembership` resolves even
  // when the class was renamed to dodge a model-name collision.
  const serviceProp = mountAccessors?.get(service.name) ?? servicePropertyName(resolveServiceName(service, ctx));
  const testPath = `src/${serviceDir}/${fileName(resolvedName)}.spec.ts`;

  const allPlans = service.operations.map((op) => ({
    op,
    plan: planOperationFor(op, ctx),
    method: resolveMethodName(op, service, ctx),
  }));
  // `plans` drives everything that becomes generated text (fixture imports,
  // test-util imports, `describe` blocks): exclude hand-owned methods so we
  // don't emit broken tests against their preserved signatures. `allPlans`
  // is retained only for entity-helper counting — a hand-owned method's
  // preserved `@oagen-ignore` test block may still rely on an
  // `expect<Model>()` helper that the generated tests would otherwise drop.
  //
  // URL-builder ops (e.g. `getLogoutUrl`) return a string synchronously and
  // make no HTTP call, so the fetch-mock test shape (`fetchMethod()` etc.)
  // throws at runtime. Skip them — like the hand-owned URL helpers.
  const resolvedLookup = buildResolvedLookup(ctx);
  const preservedScopes = methodsWithPreservedTestBlocks(ctx, testPath);
  const plans = allPlans.filter((p) => {
    // Keep the describe when a preserved hand-written `@oagen-ignore` test
    // block is nested under it, so it isn't orphaned out of scope.
    if (preservedScopes.has(p.method)) return true;
    if (ignoredMethodNames.has(p.method)) return false;
    if (lookupResolved(p.op, resolvedLookup)?.urlBuilder) return false;
    return true;
  });

  // Sort plans to match the existing file's method order (same as resources.ts).
  if (ctx.overlayLookup?.methodByOperation) {
    const methodOrder = new Map<string, number>();
    let pos = 0;
    for (const [, info] of ctx.overlayLookup.methodByOperation) {
      if (!methodOrder.has(info.methodName)) {
        methodOrder.set(info.methodName, pos++);
      }
    }
    if (methodOrder.size > 0) {
      plans.sort((a, b) => {
        const aPos = methodOrder.get(a.method) ?? Number.MAX_SAFE_INTEGER;
        const bPos = methodOrder.get(b.method) ?? Number.MAX_SAFE_INTEGER;
        return aPos - bPos;
      });
    }
  }

  // Compute model-to-service mapping so fixture imports use the correct cross-service path.
  // A test for service A may reference a response model owned by service B — the fixture
  // lives in service B's fixtures directory, not service A's.
  const { modelToService, resolveDir } = createServiceDirResolver(spec.models, ctx.spec.services, ctx);

  const lines: string[] = [];

  lines.push("import fetch from 'jest-fetch-mock';");

  // Conditionally import test utilities based on what test types exist
  const hasPaginated = plans.some((p) => p.plan.isPaginated);
  const hasBody = plans.some((p) => p.plan.hasBody);
  const hasIdempotentPost = plans.some((p) => p.plan.isIdempotentPost);
  const testUtils = ['fetchOnce', 'fetchURL', 'fetchMethod'];
  if (hasPaginated) testUtils.push('fetchSearchParams');
  if (hasBody) testUtils.push('fetchBody');
  if (hasIdempotentPost) testUtils.push('fetchHeaders');
  lines.push('import {');
  for (const util of testUtils) {
    lines.push(`  ${util},`);
  }
  lines.push("} from '../common/utils/test-utils';");
  lines.push("import { WorkOS } from '../workos';");
  lines.push('');

  // Import fixtures — use correct cross-service paths when the response model
  // is owned by a different service than the current test file.
  const fixtureImports = new Set<string>();
  for (const { op, plan } of plans) {
    if (plan.isPaginated && op.pagination) {
      let itemModelName = op.pagination.itemType.kind === 'model' ? op.pagination.itemType.name : null;
      if (itemModelName) {
        // Unwrap list wrapper models to match the fixture file naming in fixtures.ts
        const rawModel = modelMap.get(itemModelName);
        if (rawModel) {
          const unwrapped = unwrapListModel(rawModel, modelMap);
          if (unwrapped) {
            itemModelName = unwrapped.name;
          }
        }
        // List fixtures are always generated in the current service's directory
        // (the service owning the list operation), not in the model's home service.
        // Always use a local import path.
        const fixturePath = `./fixtures/list-${fileName(itemModelName)}.json`;
        fixtureImports.add(`import list${itemModelName}Fixture from '${fixturePath}';`);
      }
    } else if (plan.responseModelName) {
      const respService = modelToService.get(plan.responseModelName);
      // An operation may mount outside its model's directory. A scoped
      // run must reuse the local fixture when the model's own fixture
      // is absent, including responses supplied by operation overrides.
      const modelDir = resolveDir(respService);
      const fixture = `fixtures/${fileName(plan.responseModelName)}.json`;
      const useLocal =
        modelDir === serviceDir ||
        (outputFileExists(`src/${serviceDir}/${fixture}`, ctx) && !outputFileExists(`src/${modelDir}/${fixture}`, ctx));
      const fixturePath = useLocal ? `./${fixture}` : `../${modelDir}/${fixture}`;
      fixtureImports.add(`import ${toCamelCase(plan.responseModelName)}Fixture from '${fixturePath}';`);
    }
    // NOTE: Request body fixtures are not imported for body tests because
    // fixtures use wire format (snake_case) but methods expect domain types
    // (camelCase).  Body tests use `{} as any` instead.
  }
  for (const imp of fixtureImports) {
    lines.push(imp);
  }

  lines.push('');
  lines.push("const workos = new WorkOS('sk_test_Sz3IQjepeSWaI4cMS4ms4sMuU');");
  lines.push('');

  // Generate per-entity assertion helpers for models used in 2+ tests.
  // This deduplicates the field assertion blocks that would otherwise be
  // copy-pasted across list/find/create/update test cases. Count across
  // `allPlans` (incl. hand-owned methods) so a helper a preserved hand test
  // block needs survives, but only emit one that an emitted `describe` or a
  // preserved `@oagen-ignore` block actually references — otherwise it would
  // be an unused function.
  const ignoreRegionText = existingTestIgnoreText(ctx, testPath);
  const { lines: helperLines, helpers: entityHelperNames } = generateEntityHelpers(
    service,
    allPlans,
    plans,
    ignoreRegionText,
    modelMap,
    ctx,
  );
  for (const line of helperLines) {
    lines.push(line);
  }

  lines.push(`describe('${serviceClass}', () => {`);
  lines.push('  beforeEach(() => fetch.resetMocks());');

  for (const { op, plan, method } of plans) {
    assertDeleteResponseIsSupported(op, plan);
    const existingMethod = optionsMethodFor(service, method, op, plan, ctx);
    lines.push('');
    lines.push(`  describe('${method}', () => {`);

    if (plan.isPaginated) {
      renderPaginatedTest(lines, op, plan, method, serviceProp, modelMap, ctx, entityHelperNames, existingMethod);
    } else if (isDeleteWithoutResponse(plan)) {
      // A DELETE that declares a response model takes the `renderGetTest`
      // branch below: its test serves the fixture and asserts the returned model.
      renderDeleteTest(lines, op, plan, method, serviceProp, modelMap, ctx, existingMethod);
    } else if (plan.hasBody && plan.responseModelName) {
      renderBodyTest(lines, op, plan, method, serviceProp, modelMap, ctx, entityHelperNames, existingMethod);
    } else if (plan.responseModelName) {
      renderGetTest(lines, op, plan, method, serviceProp, modelMap, ctx, entityHelperNames, existingMethod);
    } else {
      renderVoidTest(lines, op, plan, method, serviceProp, modelMap, ctx, existingMethod);
    }

    renderIdempotencyTest(lines, op, plan, method, serviceProp, modelMap, ctx, existingMethod);
    renderUnionBranchTests(lines, op, plan, method, serviceProp, modelMap, ctx, existingMethod);
    renderErrorPathTest(lines, op, plan, method, serviceProp, modelMap, ctx, existingMethod);

    lines.push('  });');
  }

  lines.push('});');

  // Inject imports for real TS enums referenced as member values (e.g.
  // `ConnectionType.ADFSSAML`). Import each from its own source file so the
  // value's enum is the same nominal declaration the field is typed with.
  const body = lines.join('\n');
  const enumImportLines: string[] = [];
  for (const [name, info] of Object.entries(ctx.apiSurface?.enums ?? {})) {
    if (!new RegExp(`\\b${name}\\.[A-Za-z_$]`).test(body)) continue;
    if (new RegExp(`import\\b[^;]*\\b${name}\\b[^;]*from`).test(body)) continue;
    const sourceFile = (info as { sourceFile?: string }).sourceFile;
    const spec = sourceFile ? relativeImport(testPath, sourceFile).replace(/\.ts$/, '') : './interfaces';
    enumImportLines.push(`import { ${name} } from '${spec}';`);
  }
  if (enumImportLines.length > 0) {
    const anchor = lines.indexOf("import { WorkOS } from '../workos';");
    const at = anchor >= 0 ? anchor + 1 : 0;
    lines.splice(at, 0, ...enumImportLines);
  }

  return { path: testPath, content: lines.join('\n'), overwriteExisting: true };
}

/** Compute the test value for a single path parameter.
 *  Uses distinct values per param name so multi-param paths don't all get 'test_id'.
 */
function pathParamTestValue(param: { type: TypeRef; name?: string } | undefined, paramName?: string): string {
  if (param?.type.kind === 'enum' && param.type.values?.length) {
    const first = param.type.values[0];
    return typeof first === 'string' ? first : String(first);
  }
  // Use distinct values for different path params to detect ordering bugs
  const name = paramName ?? (param as any)?.name;
  if (name) return `test_${fieldName(name)}`;
  return 'test_id';
}

/** Render an example value as a valid TS literal expression.
 *  Objects and nested arrays go through JSON.stringify so map-typed params
 *  (e.g. providerQueryParams) don't coerce to the literal text `[object Object]`.
 */
function renderExampleLiteral(value: unknown): string {
  if (typeof value === 'string') return tsStringLiteral(value);
  if (Array.isArray(value)) {
    return `[${value.map(renderExampleLiteral).join(', ')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

/** Resolve the enum members a query-param test value must satisfy. An enum is
 *  expressed several ways: an inline `EnumRef` with `values`, an `enum`/`model`
 *  ref by name, or — when the IR flattened the param to a bare string but the
 *  hand-written options interface still types the field as an enum — the
 *  baseline options field type (e.g. `ConnectionType`). */
/** All valid values for an enum named `name`. The extracted SDK surface is
 *  consulted first: when an options field is typed with a hand-written enum
 *  (e.g. `ConnectionType` from `connection-type.enum.ts`), that enum — not a
 *  same-named IR enum that may carry extra members like `Pending` — is what
 *  the generated test must type-check against. Falls back to the IR spec. */
function enumValuesByName(name: string, ctx?: EmitterContext): (string | number)[] | undefined {
  const members = ctx?.apiSurface?.enums?.[name]?.members;
  if (members && Object.keys(members).length > 0) return Object.values(members);
  const specValues = ctx?.spec.enums.find((e) => e.name === name)?.values;
  if (specValues?.length) return specValues.map((v) => v.value);
  return undefined;
}

function resolveParamEnumValues(
  param: Parameter,
  optionFieldType: string | undefined,
  ctx?: EmitterContext,
): (string | number)[] | undefined {
  // Prefer the enum the GENERATED options field is actually typed with — the
  // operation's own IR enum can diverge from it (e.g. the connection_type
  // query param resolves to `ConnectionsConnectionType` whose value
  // 'GithubOAuth' is absent from the `ConnectionType` enum the hand-written
  // options interface uses, where the member is 'GitHubOAuth').
  if (optionFieldType) {
    const bare = optionFieldType
      .replace(/\[\]/g, '')
      .replace(/\|\s*(undefined|null)/g, '')
      .trim();
    if (/^[A-Za-z_$][\w$]*$/.test(bare)) {
      const values = enumValuesByName(bare, ctx);
      if (values) return values;
    }
  }
  if ((param.type.kind === 'enum' || param.type.kind === 'model') && param.type.name) {
    const values = enumValuesByName(param.type.name, ctx);
    if (values) return values;
  }
  if (param.type.kind === 'enum' && param.type.values?.length) return param.type.values;
  return undefined;
}

/** When an options field is typed with a real (nominal) TS `enum` from the SDK
 *  surface, a string literal won't type-check — the value must be a member
 *  reference (`ConnectionType.ADFSSAML`). Returns the enum's name + members so
 *  the caller can both render the reference and import the right declaration. */
function resolveRealEnum(
  param: Parameter,
  optionFieldType: string | undefined,
  ctx?: EmitterContext,
): { name: string; members: Record<string, string | number> } | null {
  const candidates: string[] = [];
  if (optionFieldType) {
    const bare = optionFieldType
      .replace(/\[\]/g, '')
      .replace(/\|\s*(undefined|null)/g, '')
      .trim();
    if (/^[A-Za-z_$][\w$]*$/.test(bare)) candidates.push(bare);
  }
  if ((param.type.kind === 'enum' || param.type.kind === 'model') && param.type.name) candidates.push(param.type.name);
  for (const name of candidates) {
    const members = ctx?.apiSurface?.enums?.[name]?.members;
    if (members && Object.keys(members).length > 0) return { name, members };
  }
  return null;
}

function queryParamTestValue(
  param: Parameter,
  modelMap?: Map<string, Model>,
  ctx?: EmitterContext,
  optionFieldType?: string,
): string {
  // Resolving an enum by its baseline field type strips the [] suffix.
  // Construct the array first so a second generation still passes a list.
  if (param.type.kind === 'array') {
    const itemType = param.type.items;
    const fieldType = optionFieldType?.replace(/\[\](?=\s*(?:\||$))/, '');
    const examples = Array.isArray(param.example) ? param.example : [param.example];
    const items = examples.map((example) =>
      queryParamTestValue({ ...param, type: itemType, example }, modelMap, ctx, fieldType),
    );
    return `[${items.join(', ')}]`;
  }
  // Fields typed with a real TS enum need a member reference, not a string
  // literal (string enums are nominal). Pick the member whose value matches the
  // example, else the first member — `enumImportsToInject` later adds the import.
  const realEnum = resolveRealEnum(param, optionFieldType, ctx);
  if (realEnum) {
    const entries = Object.entries(realEnum.members);
    const match = typeof param.example === 'string' ? entries.find(([, v]) => v === param.example) : undefined;
    const [memberKey] = match ?? entries[0];
    return `${realEnum.name}.${memberKey}`;
  }
  // Otherwise (string-literal-union enums, inline enum refs) emit a value. A
  // spec `example` can drift from the enum (e.g. connection_type example
  // 'GithubOAuth' vs member 'GitHubOAuth'); prefer the example only when valid.
  const enumValues = resolveParamEnumValues(param, optionFieldType, ctx);
  if (enumValues?.length) {
    const valid =
      typeof param.example === 'string' && enumValues.includes(param.example) ? param.example : enumValues[0];
    return typeof valid === 'string' ? tsStringLiteral(valid) : String(valid);
  }
  // A big integer is a `bigint` in the options, unless the existing SDK
  // declares the option with another type.
  const isBigInteger =
    isBigIntegerType(param.type) && (optionFieldType === undefined || /\bbigint\b/.test(optionFieldType));
  if (param.example !== undefined) {
    const isDateTime = param.type.kind === 'primitive' && param.type.format === 'date-time';
    if (isDateTime && optionFieldType !== 'string' && typeof param.example === 'string') {
      return `new Date(${tsStringLiteral(param.example)})`;
    }
    if (isBigInteger && typeof param.example === 'number') return `BigInt(${param.example})`;
    return renderExampleLiteral(param.example);
  }
  const keeps: KeepsWireFormat = (model, field) => keepsWireFormat(ctx, model, field);
  return fixtureValueForType(param.type, param.name, 'Options', modelMap, false, keeps, !isBigInteger) ?? "'test'";
}

/** Build test arguments for all path params (handles multiple path params). */
function buildTestPathArgs(op: Operation): string {
  // Detect path template variables (may be more than op.pathParams if spec is incomplete)
  const templateVars = [...op.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => fieldName(name));
  const declaredNames = new Set(op.pathParams.map((p) => fieldName(p.name)));
  const paramByName = new Map(op.pathParams.map((p) => [fieldName(p.name), p]));
  // Merge declared + template vars, deduplicate, preserve order
  const allVars: string[] = [];
  for (const p of op.pathParams) allVars.push(fieldName(p.name));
  for (const v of templateVars) {
    if (!declaredNames.has(v)) allVars.push(v);
  }
  return allVars.map((varName) => tsStringLiteral(pathParamTestValue(paramByName.get(varName), varName))).join(', ');
}

function renderPaginatedTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  entityHelpers?: Set<string>,
  baselineMethod?: BaselineMethod,
): void {
  let itemModelName = op.pagination?.itemType.kind === 'model' ? op.pagination.itemType.name : 'Item';
  // Unwrap list wrapper models to match the fixture file naming in fixtures.ts
  const rawModel = itemModelName !== 'Item' ? modelMap.get(itemModelName) : null;
  if (rawModel) {
    const unwrapped = unwrapListModel(rawModel, modelMap);
    if (unwrapped) {
      itemModelName = unwrapped.name;
    }
  }
  const pathArgs = buildTestPathArgs(op);
  const optionsArg = buildOptionsObjectTestArg(op, plan, baselineMethod, modelMap, ctx);
  const baselineItemType = autoPaginatableItemType(baselineMethod?.returnType);
  const generatedItemType = ctx ? resolveInterfaceName(itemModelName, ctx) : null;
  const baselineHasNonPaginatableReturn = Boolean(baselineMethod?.returnType && !baselineItemType);
  const skipFieldAssertions =
    baselineHasNonPaginatableReturn ||
    Boolean(baselineItemType && generatedItemType && baselineItemType !== generatedItemType);

  lines.push("    it('returns paginated results', async () => {");
  lines.push(`      fetchOnce(list${itemModelName}Fixture);`);
  lines.push('');
  lines.push(`      const { data, listMetadata } = await workos.${serviceProp}.${method}(${optionsArg ?? pathArgs});`);
  lines.push('');
  lines.push("      expect(fetchMethod()).toBe('GET');");
  // Fix #12: Full URL path assertion instead of toContain()
  const expectedPath = buildExpectedPath(op);
  lines.push(`      expect(new URL(String(fetchURL())).pathname).toBe(${tsStringLiteral(expectedPath)});`);
  if (op.queryParams.some((p) => p.name === 'order')) {
    lines.push("      expect(fetchSearchParams()).toHaveProperty('order');");
  } else {
    lines.push("      expect(fetchSearchParams()).not.toHaveProperty('order');");
  }
  lines.push('      expect(Array.isArray(data)).toBe(true);');
  lines.push('      expect(listMetadata).toBeDefined();');

  // Assert on first item fields — use entity helper if available
  const paginatedHelperName = ctx ? `expect${resolveInterfaceName(itemModelName, ctx)}` : null;
  if (skipFieldAssertions) {
    lines.push('      expect(data.length).toBeGreaterThan(0);');
  } else if (paginatedHelperName && entityHelpers?.has(paginatedHelperName)) {
    lines.push('      expect(data.length).toBeGreaterThan(0);');
    lines.push(`      ${paginatedHelperName}(data[0]);`);
  } else {
    const itemModel = modelMap.get(itemModelName);
    if (itemModel) {
      const assertions = buildFieldAssertions(itemModel, 'data[0]', ctx, modelMap);
      if (assertions.length > 0) {
        lines.push('      expect(data.length).toBeGreaterThan(0);');
        for (const assertion of assertions) {
          lines.push(`      ${assertion}`);
        }
      }
    }
  }

  lines.push('    });');
}

function renderDeleteTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  baselineMethod?: BaselineMethod,
): void {
  const pathArgs = buildTestPathArgs(op);
  // Build realistic payload for body-bearing delete operations
  const payload = plan.hasBody ? buildTestPayload(op, modelMap, ctx) : null;
  const bodyArg = plan.hasBody ? (payload ? payload.camelCaseObj : fallbackBodyArg(op, modelMap)) : '';
  const optionsArg = buildOptionsObjectTestArg(op, plan, baselineMethod, modelMap, ctx);
  const args = optionsArg ?? (plan.hasBody ? (pathArgs ? `${pathArgs}, ${bodyArg}` : bodyArg) : pathArgs);

  lines.push("    it('sends a DELETE request', async () => {");
  lines.push('      fetchOnce({}, { status: 204 });');
  lines.push('');
  lines.push(`      await workos.${serviceProp}.${method}(${args});`);
  lines.push('');
  lines.push("      expect(fetchMethod()).toBe('DELETE');");
  // Fix #12: Full URL path assertion instead of toContain()
  const expectedPathDel = buildExpectedPath(op);
  lines.push(`      expect(new URL(String(fetchURL())).pathname).toBe(${tsStringLiteral(expectedPathDel)});`);
  if (plan.hasBody) {
    if (payload) {
      lines.push(`      expect(fetchBody()).toEqual(expect.objectContaining(${payload.snakeCaseObj}));`);
    } else {
      lines.push('      expect(fetchBody()).toBeDefined();');
    }
  }
  lines.push('    });');
}

function renderBodyTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  entityHelpers?: Set<string>,
  baselineMethod?: BaselineMethod,
): void {
  const responseModelName = plan.responseModelName!;
  const fixture = `${toCamelCase(responseModelName)}Fixture`;
  const pathArgs = buildTestPathArgs(op);

  // Build realistic payload from request body model fields
  const payload = buildTestPayload(op, modelMap, ctx);
  const payloadArg = payload ? payload.camelCaseObj : fallbackBodyArg(op, modelMap);
  const optionsArg = buildOptionsObjectTestArg(op, plan, baselineMethod, modelMap, ctx);
  const allArgs = optionsArg ?? (pathArgs ? `${pathArgs}, ${payloadArg}` : payloadArg);

  const isArrayResponse = !!plan.isArrayResponse;
  const fixtureExpr = isArrayResponse ? `[${fixture}]` : fixture;
  const accessor = isArrayResponse ? 'result[0]' : 'result';
  const canBeEmpty = op.successResponses?.some((r) => r.statusCode === 204);
  if (canBeEmpty) {
    lines.push("    it('returns null for 204 No Content', async () => {");
    lines.push("      fetchOnce(undefined, { status: 204, headers: { 'content-type': '' } });");
    lines.push(`      await expect(workos.${serviceProp}.${method}(${allArgs})).resolves.toBeNull();`);
    lines.push('    });');
  }
  lines.push("    it('sends the correct request and returns result', async () => {");
  lines.push(`      fetchOnce(${fixtureExpr});`);
  lines.push('');
  lines.push(`      const result = await workos.${serviceProp}.${method}(${allArgs});`);
  lines.push('');
  lines.push(`      expect(fetchMethod()).toBe('${op.httpMethod.toUpperCase()}');`);

  if (canBeEmpty) lines.push("      if (result == null) throw new Error('Expected a response body');");

  // Fix #12: Full URL path assertion instead of toContain()
  const expectedPath = buildExpectedPath(op);
  lines.push(`      expect(new URL(String(fetchURL())).pathname).toBe(${tsStringLiteral(expectedPath)});`);

  // Fix #10: Assert serialized wire format of request body
  if (payload) {
    lines.push(`      expect(fetchBody()).toEqual(expect.objectContaining(${payload.snakeCaseObj}));`);
  } else {
    lines.push('      expect(fetchBody()).toBeDefined();');
  }

  if (isArrayResponse) {
    lines.push('      expect(Array.isArray(result)).toBe(true);');
  }

  const override = ctx ? operationOverrideFor(ctx, op) : undefined;
  if (override?.returnExpression || override?.returnDataProperty) {
    lines.push('      expect(result).toBeDefined();');
    lines.push('    });');
    return;
  }

  // Use entity helper if available, otherwise inline assertions
  const bodyHelperName = ctx ? `expect${resolveInterfaceName(responseModelName, ctx)}` : null;
  if (bodyHelperName && entityHelpers?.has(bodyHelperName)) {
    lines.push(`      ${bodyHelperName}(${accessor});`);
  } else {
    const responseModel = modelMap.get(responseModelName);
    if (responseModel) {
      const assertions = buildFieldAssertions(responseModel, accessor, ctx, modelMap);
      if (assertions.length > 0) {
        for (const assertion of assertions) {
          lines.push(`      ${assertion}`);
        }
      } else {
        lines.push('      expect(result).toBeDefined();');
      }
    } else {
      lines.push('      expect(result).toBeDefined();');
    }
  }

  lines.push('    });');
}

function renderGetTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  entityHelpers?: Set<string>,
  baselineMethod?: BaselineMethod,
): void {
  const responseModelName = plan.responseModelName!;
  const fixture = `${toCamelCase(responseModelName)}Fixture`;
  const pathArgs = buildTestPathArgs(op);
  const optionsArg = buildOptionsObjectTestArg(op, plan, baselineMethod, modelMap, ctx);

  const isArrayResponse = !!plan.isArrayResponse;
  const fixtureExpr = isArrayResponse ? `[${fixture}]` : fixture;
  const accessor = isArrayResponse ? 'result[0]' : 'result';

  lines.push("    it('returns the expected result', async () => {");
  lines.push(`      fetchOnce(${fixtureExpr});`);
  lines.push('');
  lines.push(`      const result = await workos.${serviceProp}.${method}(${optionsArg ?? pathArgs});`);
  lines.push('');
  lines.push(`      expect(fetchMethod()).toBe('${op.httpMethod.toUpperCase()}');`);
  // Fix #12: Full URL path assertion instead of toContain()
  const expectedPathGet = buildExpectedPath(op);
  lines.push(`      expect(new URL(String(fetchURL())).pathname).toBe(${tsStringLiteral(expectedPathGet)});`);
  if (isArrayResponse) {
    lines.push('      expect(Array.isArray(result)).toBe(true);');
  }

  const returnDataProperty = ctx ? operationOverrideFor(ctx, op)?.returnDataProperty : undefined;
  if (returnDataProperty) {
    const responseModel = modelMap.get(responseModelName);
    const returnedField = responseModel?.fields.find((field) => fieldName(field.name) === returnDataProperty);
    if (returnedField?.type.kind === 'array') {
      lines.push('      expect(Array.isArray(result)).toBe(true);');
    } else {
      lines.push('      expect(result).toBeDefined();');
    }
    lines.push('    });');
    return;
  }

  // Use entity helper if available, otherwise inline assertions
  const helperName = ctx ? `expect${resolveInterfaceName(responseModelName, ctx)}` : null;
  if (helperName && entityHelpers?.has(helperName)) {
    lines.push(`      ${helperName}(${accessor});`);
  } else {
    const responseModel = modelMap.get(responseModelName);
    if (responseModel) {
      const assertions = buildFieldAssertions(responseModel, accessor, ctx, modelMap);
      if (assertions.length > 0) {
        for (const assertion of assertions) {
          lines.push(`      ${assertion}`);
        }
      } else {
        lines.push('      expect(result).toBeDefined();');
      }
    } else {
      lines.push('      expect(result).toBeDefined();');
    }
  }

  lines.push('    });');
}

function renderVoidTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  baselineMethod?: BaselineMethod,
): void {
  const pathArgs = buildTestPathArgs(op);
  // Build realistic payload for body-bearing void operations
  const payload = plan.hasBody ? buildTestPayload(op, modelMap, ctx) : null;
  const bodyArg = plan.hasBody ? (payload ? payload.camelCaseObj : fallbackBodyArg(op, modelMap)) : '';
  const optionsArg = buildOptionsObjectTestArg(op, plan, baselineMethod, modelMap, ctx);
  const args = optionsArg ?? (plan.hasBody ? (pathArgs ? `${pathArgs}, ${bodyArg}` : bodyArg) : pathArgs);

  lines.push("    it('sends the request', async () => {");
  lines.push('      fetchOnce({});');
  lines.push('');
  lines.push(`      await workos.${serviceProp}.${method}(${args});`);
  lines.push('');
  lines.push(`      expect(fetchMethod()).toBe('${op.httpMethod.toUpperCase()}');`);
  // Fix #12: Full URL path assertion instead of toContain()
  const expectedPathVoid = buildExpectedPath(op);
  lines.push(`      expect(new URL(String(fetchURL())).pathname).toBe(${tsStringLiteral(expectedPathVoid)});`);
  if (plan.hasBody && payload) {
    lines.push(`      expect(fetchBody()).toEqual(expect.objectContaining(${payload.snakeCaseObj}));`);
  }
  lines.push('    });');
}

/** Reconstruct the argument expression used to invoke a method in tests.
 *  Mirrors the per-kind arg logic in the happy-path renderers (paginated /
 *  delete / body / get / void) so the error-path test calls the method
 *  identically. The five renderers all reduce to the same precedence:
 *  an options object wins; otherwise a body-bearing op passes
 *  `[pathArgs, ]body` and everything else passes just the path args. */
function buildCallArgs(
  op: Operation,
  plan: any,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  baselineMethod?: BaselineMethod,
): string {
  const optionsArg = buildOptionsObjectTestArg(op, plan, baselineMethod, modelMap, ctx);
  if (optionsArg) return optionsArg;

  const pathArgs = buildTestPathArgs(op);
  if (plan.hasBody) {
    const payload = buildTestPayload(op, modelMap, ctx);
    const bodyArg = payload ? payload.camelCaseObj : fallbackBodyArg(op, modelMap);
    return pathArgs ? `${pathArgs}, ${bodyArg}` : bodyArg;
  }
  return pathArgs;
}

/** Emit idempotency-key coverage for POSTs that inject an `Idempotency-Key`.
 *  The happy-path test asserts the body and URL but never inspects request
 *  headers, so a regression that stopped forwarding `requestOptions.idempotencyKey`
 *  — or stopped auto-generating one — would pass unnoticed. When the SDK
 *  auto-generates keys, a 5xx retry that lost its key silently duplicates a
 *  write, so both the caller-supplied and auto-generated paths are guarded. */
function renderIdempotencyTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  baselineMethod?: BaselineMethod,
): void {
  if (!plan.isIdempotentPost) return;

  const baseArgs = buildCallArgs(op, plan, modelMap, ctx, baselineMethod);
  const withReqOpts = (reqOpts: string) => (baseArgs ? `${baseArgs}, ${reqOpts}` : reqOpts);
  const fixtureExpr = plan.responseModelName
    ? plan.isArrayResponse
      ? `[${toCamelCase(plan.responseModelName)}Fixture]`
      : `${toCamelCase(plan.responseModelName)}Fixture`
    : '{}';
  const headerExpr = "(fetchHeaders() as Record<string, string>)['Idempotency-Key']";

  // A caller-supplied key is forwarded verbatim as the Idempotency-Key header.
  lines.push('');
  lines.push("    it('forwards a caller-supplied idempotency key', async () => {");
  lines.push(`      fetchOnce(${fixtureExpr});`);
  lines.push('');
  lines.push(
    `      await workos.${serviceProp}.${method}(${withReqOpts("{ idempotencyKey: 'test-idempotency-key' }")});`,
  );
  lines.push('');
  lines.push(`      expect(${headerExpr}).toBe('test-idempotency-key');`);
  lines.push('    });');

  // With no caller key, the transport supplies a single key so
  // retries reuse a stable key instead of duplicating the write.
  if (ctx?.spec.sdk?.idempotency?.autoGenerateForPost) {
    lines.push('');
    lines.push("    it('auto-generates an idempotency key when none is supplied', async () => {");
    lines.push(`      fetchOnce(${fixtureExpr});`);
    lines.push('');
    lines.push(`      await workos.${serviceProp}.${method}(${baseArgs});`);
    lines.push('');
    lines.push(`      expect(${headerExpr}).toEqual(expect.stringMatching(/^retry-/));`);
    lines.push('    });');
  }
}

/** Emit a server-error test for every method. The WorkOS client throws on any
 *  non-2xx response, so an error fixture + `rejects.toThrow()` is valid for every
 *  operation regardless of shape — and it restores the error-path coverage that
 *  a single generated happy-path test otherwise drops (e.g. the inactive
 *  branches of a discriminated-union response are never reached on a throw).
 *
 *  Uses a 400 rather than a 500: retryable paths (`/vault/`, `/audit_logs`)
 *  retry the 5xx/408 codes, so a single mocked 500 would be retried and the
 *  retry would fall through to the default mock and resolve — a `void` method
 *  would then never reject. A 400 is never retried, so the client throws on the
 *  first response for every method and path (and the test stays fast, with no
 *  retry backoff). */
function renderErrorPathTest(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  baselineMethod?: BaselineMethod,
): void {
  const args = buildCallArgs(op, plan, modelMap, ctx, baselineMethod);
  lines.push('');
  lines.push("    it('throws when the API responds with an error', async () => {");
  lines.push("      fetchOnce({ message: 'Bad Request' }, { status: 400 });");
  lines.push('');
  lines.push(`      await expect(workos.${serviceProp}.${method}(${args})).rejects.toThrow();`);
  lines.push('    });');
}

/** Emit one test per non-happy-path branch of a discriminated-union response.
 *  The generated happy-path test already exercises the first variant; this adds
 *  the remaining arms (e.g. the `active: false` failure branches of the token
 *  response) so a regression in the branch's deserializer is caught instead of
 *  going undetected. Scoped to inline unions returned directly (not paginated /
 *  array), with the per-branch fixture and discriminator value supplied by the
 *  model pass via `getDiscriminatedTestBranches`. */
function renderUnionBranchTests(
  lines: string[],
  op: Operation,
  plan: any,
  method: string,
  serviceProp: string,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
  baselineMethod?: BaselineMethod,
): void {
  if (!ctx || !plan.responseModelName) return;
  if (plan.isPaginated || plan.isArrayResponse) return;
  const branches = getDiscriminatedTestBranches().get(plan.responseModelName);
  if (!branches || branches.length < 2) return;
  const model = modelMap.get(plan.responseModelName);
  if (!model) return;

  const enumMap = new Map<string, Enum>(ctx.spec.enums.map((e) => [e.name, e]));
  const args = buildCallArgs(op, plan, modelMap, ctx, baselineMethod);

  // branches[0] is the variant the generated happy-path test already covers.
  for (const branch of branches.slice(1)) {
    const fixture = buildBranchFixture(model, branch, modelMap, enumMap);
    const valueLiteral =
      typeof branch.discriminatorValue === 'string'
        ? tsStringLiteral(branch.discriminatorValue)
        : String(branch.discriminatorValue);
    lines.push('');
    lines.push(
      `    it(${tsStringLiteral(`returns the ${branch.discriminatorDomain}=${branch.discriminatorValue} response variant`)}, async () => {`,
    );
    lines.push(`      fetchOnce(${JSON.stringify(fixture)});`);
    lines.push('');
    lines.push(`      const result = await workos.${serviceProp}.${method}(${args});`);
    lines.push('');
    lines.push(`      expect(result.${branch.discriminatorDomain}).toBe(${valueLiteral});`);
    lines.push('    });');
  }
}

function buildOptionsObjectTestArg(
  op: Operation,
  plan: any,
  baselineMethod: BaselineMethod | undefined,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
): string | null {
  const optionParam = optionsObjectParam(baselineMethod);
  if (!optionParam) return null;

  const entries: string[] = [];
  const pathFieldMap = ctx ? operationOverrideFor(ctx, op)?.pathFieldMap : undefined;
  for (const param of op.pathParams) {
    const localName = fieldName(param.name);
    const optionField = resolveOptionsObjectField(localName, optionParam.type, ctx, pathFieldMap);
    entries.push(`${optionField}: ${JSON.stringify(pathParamTestValue(param, localName))}`);
  }

  if (plan.isPaginated && op.queryParams.some((p) => p.name === 'order')) {
    entries.push("order: 'desc'");
  }
  const queryParams = (
    plan.isPaginated
      ? op.queryParams.filter((param) => !['limit', 'before', 'after', 'order'].includes(param.name))
      : op.queryParams
  ).filter((param) => !param.deprecated);
  for (const param of queryParams) {
    const localName = fieldName(param.name);
    const optionFieldType = ctx?.apiSurface?.interfaces?.[optionParam.type]?.fields?.[localName]?.type;
    const value = queryParamTestValue(param, modelMap, ctx, optionFieldType);
    entries.push(`${localName}: ${value}`);
  }

  if (plan.hasBody) {
    const payload = buildTestPayload(op, modelMap, ctx);
    if (payload) {
      const bodyFieldMap = ctx ? operationOverrideFor(ctx, op)?.bodyFieldMap : undefined;
      entries.push(...mapBodyOptionEntries(objectLiteralEntries(payload.camelCaseObj), bodyFieldMap));
    } else if (entries.length === 0) {
      return '({} as any)';
    }
  }

  return `{ ${entries.join(', ')} }`;
}

function mapBodyOptionEntries(entries: string[], bodyFieldMap: Record<string, string> | undefined): string[] {
  const reverseMap = new Map(Object.entries(bodyFieldMap ?? {}).map(([source, target]) => [target, source]));
  if (reverseMap.size === 0) return entries;

  return entries.map((entry) => {
    const match = entry.match(/^([A-Za-z_$][\w$]*)\s*:/);
    if (!match) return entry;
    const source = reverseMap.get(match[1]);
    return source ? entry.replace(match[1], source) : entry;
  });
}

function objectLiteralEntries(literal: string): string[] {
  const trimmed = literal.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];
  const body = trimmed.slice(1, -1).trim();
  return body ? body.split(',').map((entry) => entry.trim()) : [];
}

function resolveOptionsObjectField(
  localName: string,
  optionType: string,
  ctx?: EmitterContext,
  pathFieldMap?: Record<string, string>,
): string {
  // An explicit pathFieldMap wins unconditionally (mirrors resources.ts) so the
  // generated test destructures the same renamed field the resource does.
  const mapped = pathFieldMap?.[localName];
  if (mapped) return mapped;
  const fields = ctx?.apiSurface?.interfaces?.[optionType]?.fields;
  if (!fields) return localName;
  if (fields[localName]) return localName;
  if (localName === 'omId' && fields.organizationMembershipId) return 'organizationMembershipId';
  return localName;
}

/**
 * Generate per-entity assertion helper functions for models used in 2+ tests.
 * Returns lines like: function expectConnection(result: any) { expect(...) }
 */
/**
 * Generate per-entity assertion helper functions for models used in 2+ tests.
 * Returns { lines, helpers } where helpers is a Set of helper function names.
 */
/** Describe-scope names (i.e. method names) that have an `@oagen-ignore` block
 *  nested inside them in the existing test file. Such a `describe` must keep
 *  being emitted even when the method is hand-owned — otherwise the engine has
 *  no `describe` to re-nest the preserved block under and orphans it to the top
 *  of the file (out of `beforeEach` scope), which hangs at runtime. Mirrors the
 *  engine's `findContainingDescribeScope`. */
function methodsWithPreservedTestBlocks(ctx: EmitterContext, relPath: string): Set<string> {
  const scopes = new Set<string>();
  const root = ctx.outputDir ?? ctx.targetDir;
  if (!root) return scopes;
  let content: string;
  try {
    content = fs.readFileSync(path.join(root, relPath), 'utf8');
  } catch {
    return scopes;
  }
  const lines = content.split('\n');
  const indentOf = (l: string) => l.length - l.trimStart().length;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('@oagen-ignore-start')) continue;
    if (/^\S/.test(lines[i])) continue; // top-level block — no enclosing describe
    const markerIndent = indentOf(lines[i]);
    for (let j = i - 1; j >= 0; j--) {
      if (indentOf(lines[j]) >= markerIndent) continue;
      const m = lines[j].match(/^\s*describe\((['"`])(.+?)\1\s*,/);
      if (m) {
        scopes.add(m[2]);
        break;
      }
      if (/^\s*(?:export\s+)?class\s+\w+/.test(lines[j])) break;
    }
  }
  return scopes;
}

/** Concatenated text of the existing test file's `@oagen-ignore` regions, so
 *  helper generation can see which `expect<Model>()` helpers preserved
 *  hand-written test blocks still reference. */
function existingTestIgnoreText(ctx: EmitterContext, relPath: string): string {
  const root = ctx.outputDir ?? ctx.targetDir;
  if (!root) return '';
  let content: string;
  try {
    content = fs.readFileSync(path.join(root, relPath), 'utf8');
  } catch {
    return '';
  }
  return [...content.matchAll(/@oagen-ignore-start[\s\S]*?@oagen-ignore-end/g)].map((m) => m[0]).join('\n');
}

function generateEntityHelpers(
  service: Service,
  allPlans: { op: Operation; plan: any; method: string }[],
  renderedPlans: { op: Operation; plan: any; method: string }[],
  ignoreRegionText: string,
  modelMap: Map<string, Model>,
  ctx: EmitterContext,
): { lines: string[]; helpers: Set<string> } {
  const responseModelOf = (entry: { op: Operation; plan: any }): string | null => {
    const { op, plan } = entry;
    if (plan.isPaginated && op.pagination?.itemType.kind === 'model') {
      let modelName = op.pagination.itemType.name;
      const rawModel = modelMap.get(modelName);
      if (rawModel) {
        const unwrapped = unwrapListModel(rawModel, modelMap);
        if (unwrapped) modelName = unwrapped.name;
      }
      return modelName;
    }
    return plan.responseModelName ?? null;
  };

  // Count how many tests reference each response model — across ALL plans so a
  // model that a hand-owned method's preserved test block asserts on still
  // clears the 2-use threshold.
  const modelUsage = new Map<string, number>();
  for (const entry of allPlans) {
    const modelName = responseModelOf(entry);
    if (modelName) modelUsage.set(modelName, (modelUsage.get(modelName) ?? 0) + 1);
  }
  // Models an emitted `describe` will actually assert on. A helper only earns
  // its place if an emitted test references it or a preserved `@oagen-ignore`
  // block names it — otherwise it's an unused function.
  const renderedModels = new Set<string>();
  for (const entry of renderedPlans) {
    const modelName = responseModelOf(entry);
    if (!modelName) continue;
    // A paginated test that skips item field assertions (baseline returns a
    // non-paginatable type, or a different item type than the spec) never
    // invokes the per-item entity helper — mirror renderPaginatedTest's
    // `skipFieldAssertions` here so we don't emit a helper no call site
    // references (TS6133). A model also reached by a non-skipped test is still
    // added via that entry, so a genuinely-called helper is never dropped.
    if (entry.plan.isPaginated && entry.op.pagination?.itemType.kind === 'model') {
      const baselineMethod = optionsMethodFor(service, entry.method, entry.op, entry.plan, ctx);
      const baselineItemType = autoPaginatableItemType(baselineMethod?.returnType);
      const generatedItemType = resolveInterfaceName(modelName, ctx);
      const skipFieldAssertions =
        Boolean(baselineMethod?.returnType && !baselineItemType) ||
        Boolean(baselineItemType && generatedItemType && baselineItemType !== generatedItemType);
      if (skipFieldAssertions) continue;
    }
    renderedModels.add(modelName);
  }

  const lines: string[] = [];
  const helpers = new Set<string>();
  for (const [modelName, count] of modelUsage) {
    if (count < 2) continue;
    const model = modelMap.get(modelName);
    if (!model) continue;
    const assertions = buildFieldAssertions(model, 'result', ctx, modelMap);
    if (assertions.length === 0) continue;

    const domainName = resolveInterfaceName(modelName, ctx);
    const helperName = `expect${domainName}`;
    if (helpers.has(helperName)) continue;
    const referenced = renderedModels.has(modelName) || ignoreRegionText.includes(`${helperName}(`);
    if (!referenced) continue;
    helpers.add(helperName);

    lines.push(`function ${helperName}(result: any) {`);
    for (const assertion of assertions) {
      lines.push(`  ${assertion}`);
    }
    lines.push('}');
    lines.push('');
  }
  return { lines, helpers };
}

/**
 * Build field-level assertions for top-level primitive fields of a response model.
 * Returns lines like: expect(result.fieldName).toBe(fixtureValue);
 *
 * When the top level has no assertable primitive fields (e.g. wrapper types
 * whose only required fields are nested models), recurse one level into those
 * nested models so we still get meaningful assertions instead of a bare
 * `toBeDefined()`.
 */
function isDateTimeFieldType(type: TypeRef): boolean {
  if (type.kind === 'primitive') return type.format === 'date-time';
  if (type.kind === 'nullable') return isDateTimeFieldType(type.inner);
  return false;
}

function buildFieldAssertions(
  model: Model,
  accessor: string,
  ctx: EmitterContext | undefined,
  modelMap?: Map<string, Model>,
  held?: Record<string, unknown>,
): string[] {
  const assertions: string[] = [];
  const enumMap = new Map<string, Enum>((ctx?.spec.enums ?? []).map((e) => [e.name, e]));
  // The wire object that the fixture holds for a model-typed field with an
  // example: the fixture of the nested model with the example on top.
  const heldBy = (field: Field): Record<string, unknown> | undefined => {
    if (!modelMap || field.example === undefined) return undefined;
    const value = exampleFixtureValue(field, modelMap, enumMap);
    return isPlainObject(value) ? value : undefined;
  };

  for (const field of model.fields) {
    if (!field.required) continue;
    const domainField = fieldName(field.domainName ?? field.name);
    // `held` is the wire object that the fixture holds for this model, when
    // the model is the value of a parent field with an example. The parent
    // example overrides the examples of this model there, so each expected
    // value comes from `held`. A key that it does not have is not in the fixture.
    const wireKey = wireFieldName(field.name);
    if (held && !(wireKey in held)) continue;
    const example = held ? held[wireKey] : field.example;
    // A remapped enum field deserializes to its DOMAIN value (e.g. wire
    // `linked` → `active`), so the assertion must expect the mapped value.
    const enumRemap = ctx && field.type.kind === 'enum' ? enumValueRemap(ctx, field.type.name) : undefined;
    const toDomain = (wire: string): string => enumRemap?.[wire] ?? wire;
    // `string` + `format: 'date-time'` is deserialized to `Date` by the
    // serializer (see `mapPrimitive` in type-map.ts). Asserting against a
    // string literal would fail Object.is — compare via `.toISOString()`.
    const isDateTime = isDateTimeFieldType(field.type);
    // A big integer deserializes to a `bigint`, unless the field keeps the
    // type of the existing SDK (see `KeepsWireFormat`).
    const kept = keepsWireFormat(ctx, model, field);
    const isBigInteger = isBigIntegerType(field.type) && !kept;
    const optional = field.type.kind === 'nullable' || isDeclaredOptional(ctx, model, field) ? '?' : '';
    const fieldAccessor = isDateTime
      ? `${accessor}.${domainField}${optional}.toISOString()`
      : `${accessor}.${domainField}`;
    // When a field has an example value, use it as the expected assertion value
    if (example !== undefined) {
      // A null example on a nullable field must assert `toBeNull()` on the
      // raw value — calling `.toISOString()` on null throws at runtime, and
      // `.toBe(null)` against any non-null value never matches.
      if (example === null) {
        assertions.push(`expect(${accessor}.${domainField}).toBeNull();`);
        continue;
      }
      if (typeof example === 'object' && modelMap) {
        // A nested model has already been deserialized. Assert its domain
        // fields instead of comparing it to the raw snake_case example. The
        // fixture holds the example on top of the nested model's own fixture,
        // so the nested assertions read their expected values from that object.
        const inner = field.type.kind === 'nullable' ? field.type.inner : field.type;
        const nested = inner.kind === 'model' ? modelMap.get(inner.name) : undefined;
        const nestedHeld = nested ? heldBy(field) : undefined;
        if (nested && nestedHeld) {
          assertions.push(...buildFieldAssertions(nested, fieldAccessor, ctx, undefined, nestedHeld));
          continue;
        }
      }
      if (typeof example === 'object') {
        // Objects and arrays need toEqual with JSON serialization. A value
        // that the deserializer converts needs its domain form instead.
        let literal: string | null = JSON.stringify(example);
        if (needsNullGuard(field.type, ctx)) {
          literal = convertedExampleLiteral(field.type, example, ctx, kept);
          // No assertion is better than a wrong one: the test cannot predict
          // a model inside `held`, or a value whose format does not agree
          // with its example. A top-level example keeps the raw comparison.
          if (literal === null && (held || hasFormatConversion(field.type))) continue;
          literal ??= JSON.stringify(example);
        }
        assertions.push(`expect(${accessor}.${domainField}).toEqual(${literal});`);
      } else {
        // A spec string can hold a quote, a backslash or a newline, so each
        // one goes through `tsStringLiteral`.
        const exampleLiteral =
          isDateTime && typeof example === 'string'
            ? tsStringLiteral(new Date(example).toISOString())
            : typeof example === 'string'
              ? tsStringLiteral(toDomain(example))
              : isBigInteger && typeof example === 'number'
                ? `BigInt(${example})`
                : String(example);
        assertions.push(`expect(${fieldAccessor}).toBe(${exampleLiteral});`);
      }
      continue;
    }
    const value = fixtureValueForType(field.type, field.name, model.name, undefined, false, undefined, kept);
    if (value === null) continue;
    // Remap the wire enum literal (e.g. `'linked'`) to its domain value when
    // the field has no example and falls back to a generated fixture value.
    const first = field.type.kind === 'enum' ? field.type.values?.[0] : undefined;
    const remapped = enumRemap && typeof first === 'string' ? tsStringLiteral(toDomain(first)) : value;
    // `toBe` compares an array by identity, so an array needs `toEqual`.
    const matcher = remapped.startsWith('[') ? 'toEqual' : 'toBe';
    assertions.push(`expect(${fieldAccessor}).${matcher}(${remapped});`);
  }

  // When no primitive assertions were found (e.g. wrapper types like
  // ResetPasswordResponse { user: User }), recurse one level into nested
  // model-type fields to generate assertions on their primitive fields.
  if (assertions.length === 0 && modelMap) {
    for (const field of model.fields) {
      if (!field.required) continue;
      if (field.type.kind === 'model') {
        const nestedModel = modelMap.get(field.type.name);
        // The fixture of a field with an example holds that example. A value
        // that is not an object (`null`) has no nested field to assert.
        const nestedHeld = heldBy(field);
        if (nestedModel && (field.example === undefined || nestedHeld)) {
          const nestedAccessor = `${accessor}.${fieldName(field.name)}`;
          // Recurse without modelMap to limit depth to one level
          const nested = buildFieldAssertions(nestedModel, nestedAccessor, ctx, undefined, nestedHeld);
          assertions.push(...nested);
        }
      }
    }
  }

  assertions.push(...buildCatchAllAssertions(model, accessor, ctx, modelMap));

  return assertions;
}

/**
 * The domain value that the deserializer makes from the wire value `example`,
 * as a JS expression. It covers the values that the serializer converts item
 * by item (see `convertElements` in field-plan.ts): an array or a map of
 * timestamps, big integers or remapped enums.
 *
 * `kept` is true when the field keeps the wire value of a big integer (see
 * `KeepsWireFormat`).
 *
 * Returns null when the test cannot predict the value: a model or a union has
 * its own domain shape, and an example can disagree with its format.
 */
function convertedExampleLiteral(
  type: TypeRef,
  example: unknown,
  ctx: EmitterContext | undefined,
  kept = false,
): string | null {
  switch (type.kind) {
    case 'nullable':
      return example === null ? 'null' : convertedExampleLiteral(type.inner, example, ctx, kept);
    case 'array': {
      if (!Array.isArray(example)) return null;
      const items = example.map((item) => convertedExampleLiteral(type.items, item, ctx, kept));
      return items.some((item) => item === null) ? null : `[${items.join(', ')}]`;
    }
    case 'map': {
      if (!isPlainObject(example)) return null;
      const entries = Object.entries(example).map(([key, value]) => {
        const literal = convertedExampleLiteral(type.valueType, value, ctx, kept);
        return literal === null ? null : `${tsStringLiteral(key)}: ${literal}`;
      });
      if (entries.some((entry) => entry === null)) return null;
      return entries.length > 0 ? `{ ${entries.join(', ')} }` : '{}';
    }
    case 'primitive':
      if (type.format !== 'date-time' && type.format !== 'int64') return JSON.stringify(example);
      if (type.format === 'date-time' && typeof example === 'string' && !Number.isNaN(Date.parse(example))) {
        return `new Date(${tsStringLiteral(new Date(example).toISOString())})`;
      }
      if (type.format === 'int64' && kept) return JSON.stringify(example);
      if (type.format === 'int64' && typeof example === 'number') return `BigInt(${example})`;
      return null;
    case 'enum': {
      const remap = ctx ? enumValueRemap(ctx, type.name) : undefined;
      return JSON.stringify(typeof example === 'string' ? (remap?.[example] ?? example) : example);
    }
    case 'literal':
      return JSON.stringify(example);
    default:
      return null;
  }
}

/**
 * Assertions on the catch-all map of a deserialized model: the sample entry
 * the fixture writes at the top level (`catchAllSample`) is the one entry of
 * the map. The test compares a value it can predict as a whole. For a model
 * value it applies the field assertions of that model, one level deep. They
 * also prove that the entry went through the deserializer of the model.
 */
function buildCatchAllAssertions(
  model: Model,
  accessor: string,
  ctx: EmitterContext | undefined,
  modelMap?: Map<string, Model>,
): string[] {
  const catchAll = catchAllSample(model);
  if (!catchAll) return [];
  const map = `${accessor}.${fieldName(catchAll.field.domainName ?? catchAll.field.name)}`;
  const literal = fixtureValueForType(catchAll.valueType, 'value', model.name);
  if (literal !== null) return [`expect(${map}).toEqual({ ${catchAll.key}: ${literal} });`];

  const assertions = [`expect(Object.keys(${map} ?? {})).toEqual([${tsStringLiteral(catchAll.key)}]);`];
  const valueType = catchAll.valueType.kind === 'nullable' ? catchAll.valueType.inner : catchAll.valueType;
  const valueModel = valueType.kind === 'model' ? modelMap?.get(valueType.name) : undefined;
  // Recurse without modelMap to limit depth to one level
  if (valueModel) assertions.push(...buildFieldAssertions(valueModel, `${map}?.${catchAll.key}`, ctx));
  return assertions;
}

/**
 * The wire keys the named fields of a model claim. A deserializer puts every
 * other key of the wire object into the catch-all map.
 */
function namedWireKeys(model: Model): string[] {
  const catchAll = catchAllSample(model);
  const keys = new Set<string>();
  for (const field of model.fields) {
    if (field !== catchAll?.field) keys.add(wireFieldName(field.name));
  }
  return [...keys];
}

/**
 * Serializer-test assertion for a model with a catch-all map: every top-level
 * key of the fixture that no named field claims is an entry of the map. It
 * reads the keys from the fixture, so it holds for a hand-owned fixture too.
 */
function catchAllFixtureAssertion(model: Model, deserialized: string, fixture: string): string | null {
  const catchAll = catchAllSample(model);
  if (!catchAll) return null;
  const map = `${deserialized}.${fieldName(catchAll.field.domainName ?? catchAll.field.name)}`;
  const named = namedWireKeys(model).map((key) => tsStringLiteral(key));
  const entryKeys =
    named.length > 0
      ? `Object.keys(${fixture}).filter((key) => ![${named.join(', ')}].includes(key))`
      : `Object.keys(${fixture})`;
  return `expect(Object.keys(${map} ?? {})).toEqual(${entryKeys});`;
}

/**
 * Return a JS literal string for the expected fixture value of a field.
 * Returns null for types that cannot be deterministically generated.
 * When a modelMap is provided, recursively builds object literals for nested model types.
 * When wire is true, uses snake_case keys for nested model objects (wire format).
 *
 * A big integer is a `bigint` in the domain and a number on the wire. `kept`
 * is true when the field keeps its wire value in the domain (see
 * `KeepsWireFormat`), and `keeps` gives that decision for the fields of a
 * nested model.
 */
function fixtureValueForType(
  ref: TypeRef,
  name: string,
  modelName: string,
  modelMap?: Map<string, Model>,
  wire?: boolean,
  keeps?: KeepsWireFormat,
  kept = false,
): string | null {
  switch (ref.kind) {
    case 'primitive':
      return fixtureValueForPrimitive(ref.type, ref.format, name, modelName, wire, kept);
    case 'literal':
      return typeof ref.value === 'string' ? tsStringLiteral(ref.value) : String(ref.value);
    case 'enum':
      // Use the first enum value as a realistic fixture value
      if (ref.values?.length) {
        const first = ref.values[0];
        return typeof first === 'string' ? tsStringLiteral(first) : String(first);
      }
      return null;
    case 'array': {
      // For arrays of primitives/enums, generate a single-element array assertion.
      // For arrays of models/complex types, return null to skip the assertion —
      // the fixture will have populated items that we can't predict here.
      const itemValue = fixtureValueForType(ref.items, name, modelName, modelMap, wire, keeps, kept);
      if (itemValue !== null) return `[${itemValue}]`;
      return null;
    }
    case 'model': {
      if (!modelMap) return null;
      const nested = modelMap.get(ref.name);
      if (!nested) return null;
      const requiredFields = nested.fields.filter((f) => f.required);
      const entries: string[] = [];
      for (const field of requiredFields) {
        const fieldKept = keeps?.(nested, field) ?? false;
        const value = fixtureValueForType(field.type, field.name, nested.name, modelMap, wire, keeps, fieldKept);
        if (value === null) return null; // Can't build a complete object
        const key = wire ? wireFieldName(field.name) : fieldName(field.name);
        entries.push(`${key}: ${value}`);
      }
      return `{ ${entries.join(', ')} }`;
    }
    default:
      return null;
  }
}

function fixtureValueForPrimitive(
  type: string,
  format: string | undefined,
  name: string,
  modelName: string,
  wire?: boolean,
  kept = false,
): string | null {
  switch (type) {
    case 'string':
      if (format === 'date-time') return wire ? "'2023-01-01T00:00:00.000Z'" : "new Date('2023-01-01T00:00:00.000Z')";
      if (format === 'date') return "'2023-01-01'";
      if (format === 'uuid') return "'00000000-0000-0000-0000-000000000000'";
      if (name === 'id') {
        const prefix = ID_PREFIXES[modelName] ?? '';
        return tsStringLiteral(`${prefix}01234`);
      }
      if (name.includes('id')) return tsStringLiteral(`${wireFieldName(name)}_01234`);
      if (name.includes('email')) return "'test@example.com'";
      if (name.includes('url') || name.includes('uri')) return "'https://example.com'";
      if (name.includes('name')) return "'Test'";
      return tsStringLiteral(`test_${wireFieldName(name)}`);
    case 'integer':
      return format === 'int64' && !wire && !kept ? 'BigInt(1)' : '1';
    case 'number':
      return '1';
    case 'boolean':
      return 'true';
    default:
      return null;
  }
}

/**
 * Build the expected full URL path for an operation, substituting path params
 * with their test values. Returns a string like '/organizations/test_id'.
 */
function buildExpectedPath(op: Operation): string {
  let path = op.path;
  for (const param of op.pathParams) {
    path = path.replace(`{${param.name}}`, pathParamTestValue(param, fieldName(param.name)));
  }
  return path;
}

/**
 * Build a realistic test payload for a request body model.
 * Returns { camelCaseObj, snakeCaseObj } as inline JS object literal strings,
 * or null if the request body is not a named model.
 *
 * camelCaseObj is what the SDK consumer passes (e.g. { organizationName: 'Test' })
 * snakeCaseObj is the expected wire format (e.g. { organization_name: 'Test' })
 */
function buildTestPayload(
  op: Operation,
  modelMap: Map<string, Model>,
  ctx?: EmitterContext,
): { camelCaseObj: string; snakeCaseObj: string } | null {
  if (!op.requestBody) return null;

  // For discriminated unions, build a payload from the first variant so the
  // generated test produces a value that satisfies the union type.  Without
  // this, emitted tests pass `{} as any` for union bodies — fine for older
  // permissive runtimes, but the dispatch switch now throws on unknown
  // discriminator values, so the tests would fail before hitting fetch.
  let model: Model | undefined;
  if (op.requestBody.kind === 'union') {
    const firstVariant = op.requestBody.variants.find((v) => v.kind === 'model');
    if (!firstVariant || firstVariant.kind !== 'model') return null;
    model = modelMap.get(firstVariant.name);
  } else if (op.requestBody.kind === 'model') {
    model = modelMap.get(op.requestBody.name);
  }
  if (!model && op.requestBody.kind === 'model') {
    const requestName = op.requestBody.name;
    model = ctx?.spec.models.find((m) => m.name === requestName);
  }
  if (!model) return null;

  // A named enum carries its choices on the declaration, while inline
  // enums put them on the reference. Both can supply a required body field.
  // Build a legal request instead of mixing mutually exclusive variants.
  const grouped = new Set<string>();
  const requiredVariant = new Set<string>();
  for (const group of op.parameterGroups ?? []) {
    if (group.kind !== 'body' || !group.variants.length) continue;
    for (const variant of group.variants) for (const param of variant.parameters) grouped.add(param.name);
    if (!group.optional) {
      const first = group.variants[0];
      for (const param of first.parameters)
        if (!first.optionalParameters?.includes(param.name)) requiredVariant.add(param.name);
    }
  }
  const fields = model.fields
    .filter((field) => !grouped.has(field.name) || requiredVariant.has(field.name))
    .map((field) => {
      if (requiredVariant.has(field.name)) field = { ...field, required: true };
      const type = field.type;
      if (type.kind !== 'enum' || type.values?.length) return field;
      const values = ctx?.spec.enums.find((e) => e.name === type.name)?.values.map((v) => v.value);
      return values?.length ? { ...field, type: { ...type, values } } : field;
    });
  const requiredFields = fields.filter((f) => f.required);
  // Only use fields that we can generate deterministic values for (primitives, enums, and nested models)
  const keeps: KeepsWireFormat = (owner, field) => keepsWireFormat(ctx, owner, field);
  const valueOf = (field: Field, wire: boolean): string | null => {
    const kept = keeps(model, field);
    const type = field.type.kind === 'nullable' ? field.type.inner : field.type;
    if (type.kind !== 'map')
      return fixtureValueForType(field.type, field.name, model.name, modelMap, wire, keeps, kept);
    // Match generateFieldValue: choose a non-null sample and one entry at
    // each collection level so the test exercises the conversion at the leaf.
    if (!hasFormatConversion(type)) return null;
    const sample = (ref: TypeRef): string | null => {
      if (ref.kind === 'nullable') return sample(ref.inner);
      if (ref.kind === 'map' || ref.kind === 'array') {
        const value = sample(ref.kind === 'map' ? ref.valueType : ref.items);
        if (value === null) return null;
        return ref.kind === 'map' ? `{ key: ${value} }` : `[${value}]`;
      }
      return fixtureValueForType(ref, 'value', model.name, modelMap, wire, keeps, kept);
    };
    return sample(type);
  };
  const usableRequired = requiredFields.filter((f) => valueOf(f, false) !== null);

  let chosenFields: typeof model.fields;
  if (requiredFields.length > 0) {
    // Only generate a typed payload when ALL required fields have fixture values.
    // A partial payload missing required fields would fail TypeScript type checking.
    if (usableRequired.length < requiredFields.length) return null;
    chosenFields = usableRequired;
  } else {
    // All-optional model (e.g. PATCH `Update<X>` bodies). Pick the first few
    // optional fields with available fixture values so the test asserts the
    // wire format instead of falling back to `expect(fetchBody()).toBeDefined()`.
    const usableOptional = fields.filter((f) => !f.required && valueOf(f, false) !== null);
    if (usableOptional.length === 0) return null;
    chosenFields = usableOptional.slice(0, 2);
  }

  const camelEntries: string[] = [];
  const snakeEntries: string[] = [];

  for (const field of chosenFields) {
    const camelValue = valueOf(field, false)!;
    const wireValue = valueOf(field, true)!;
    const camelKey = fieldName(field.name);
    const snakeKey = wireFieldName(field.name);
    camelEntries.push(`${camelKey}: ${camelValue}`);
    snakeEntries.push(`${snakeKey}: ${wireValue}`);
  }

  return {
    camelCaseObj: `{ ${camelEntries.join(', ')} }`,
    snakeCaseObj: `{ ${snakeEntries.join(', ')} }`,
  };
}

/**
 * Compute a fallback body argument when buildTestPayload returns null.
 * If the request body model has no required fields (all optional), an empty
 * object `{}` is a valid value and doesn't need a type assertion. Otherwise,
 * fall back to `{} as any` to bypass type checking for complex required fields.
 */
function fallbackBodyArg(op: Operation, modelMap: Map<string, Model>): string {
  if (!op.requestBody) return '{} as any';
  let model: Model | undefined;
  if (op.requestBody.kind === 'union') {
    const firstVariant = op.requestBody.variants.find((v) => v.kind === 'model');
    if (firstVariant && firstVariant.kind === 'model') model = modelMap.get(firstVariant.name);
  } else if (op.requestBody.kind === 'model') {
    model = modelMap.get(op.requestBody.name);
  }
  if (!model) return '{} as any';
  const hasRequiredFields = model.fields.some((f) => f.required);
  return hasRequiredFields ? '{} as any' : '{}';
}

/**
 * Determine whether a model should get a round-trip serializer test.
 * Includes all models with at least one field — every model gets both
 * serialize and deserialize functions, so all benefit from round-trip testing.
 */
function modelNeedsRoundTripTest(model: Model): boolean {
  // A variant dispatcher can have no field of its own, and it has a serializer.
  return model.fields.length > 0 || variantDispatchOf(model) !== undefined;
}

/**
 * The test that a variant dispatcher keeps a value whose discriminator the
 * SDK does not know. No line for each other model.
 */
function unknownVariantTestLines(model: Model, domainName: string, fixtureName: string, wireName: string): string[] {
  const dispatch = variantDispatchOf(model);
  if (!dispatch) return [];
  const key = wireFieldName(dispatch.discriminator.property);
  let unknown = 'unknown';
  while (unknown in dispatch.discriminator.mapping) unknown += '_';
  return [
    '',
    `  it(${tsStringLiteral(`keeps a value with an unknown ${key}`)}, () => {`,
    `    const fixture = { ...${fixtureName}, ${tsPropertyName(key)}: ${tsStringLiteral(unknown)} } as unknown as ${wireName};`,
    `    expect(deserialize${domainName}(fixture)).toEqual(fixture);`,
    '  });',
  ];
}

/** True when `relPath` already exists in the target/output dir (prior run's output). */
function outputFileExists(relPath: string, ctx: EmitterContext): boolean {
  const root = ctx.outputDir ?? ctx.targetDir;
  if (!root) return false;
  return fs.existsSync(path.join(root, relPath));
}

/**
 * A field whose value can be reconstructed from (or asserted directly against)
 * the wire fixture without calling a nested `(de)serialize<X>` helper: scalars,
 * enums, literals, and maps. Arrays and nested models are excluded so the
 * strong assertions below never trip over a value that would need a nested
 * helper the test file doesn't import.
 */
function isReconstructableFromWire(ref: TypeRef): boolean {
  if (ref.kind === 'nullable') return isReconstructableFromWire(ref.inner);
  return ref.kind === 'primitive' || ref.kind === 'enum' || ref.kind === 'literal' || ref.kind === 'map';
}

/**
 * Build the camelCase domain value for `field`, read from a wire-fixture
 * variable, inverting the wire→domain conversions the serializer applies
 * (`date-time` ⇒ `new Date(...)`, `int64` ⇒ `BigInt(...)`, snake_case ⇒
 * camelCase, recursively through nested models and arrays). This is what lets a
 * serialize-only test feed the serializer the domain shape it actually expects
 * instead of the snake_case wire object — passing the raw fixture would
 * dereference `undefined` (e.g. `model.occurredAt.toISOString()`) and throw.
 *
 * A field for which `keeps` is true has its wire value in the domain model
 * (see `KeepsWireFormat`), so it passes through.
 */
function domainValueFromWire(
  model: Model,
  field: Field,
  fixtureVar: string,
  keeps: KeepsWireFormat,
  ctx: EmitterContext | undefined,
  modelMap?: Map<string, Model>,
): string {
  const access = `${fixtureVar}.${wireFieldName(field.name)}`;
  const expr = keeps(model, field) ? access : domainValueExpr(field.type, access, modelMap, new Set(), keeps, ctx);
  if (expr === access) return access;
  // An optional field may be absent on the wire; guard so the inversion doesn't
  // run on `undefined` (the nullable case below guards explicit nulls). The
  // interface can declare a field of the spec as optional too.
  const optional = !field.required || isDeclaredOptional(ctx, model, field);
  return optional ? `${access} !== undefined ? ${expr} : undefined` : expr;
}

/** Recursively invert wire→domain conversions for `type`, reading from `access`. */
function domainValueExpr(
  type: TypeRef,
  access: string,
  modelMap: Map<string, Model> | undefined,
  seen: Set<string>,
  keeps: KeepsWireFormat,
  ctx: EmitterContext | undefined,
): string {
  if (type.kind === 'nullable') {
    const inner = domainValueExpr(type.inner, access, modelMap, seen, keeps, ctx);
    return inner === access ? access : `${access} != null ? ${inner} : ${access}`;
  }
  if (type.kind === 'map') {
    // The serializer converts each value of such a map, so the model needs
    // the domain values. A map of another kind passes through.
    if (!ctx || !needsNullGuard(type, ctx)) return access;
    return mapValueDomainExpr(type, access, ctx) ?? access;
  }
  if (type.kind === 'primitive' && type.format === 'date-time') return `new Date(${access} as string)`;
  if (type.kind === 'primitive' && type.format === 'int64') return `BigInt(${access} as string | number)`;
  if (type.kind === 'array') {
    const itemExpr = domainValueExpr(type.items, 'item', modelMap, seen, keeps, ctx);
    // Parenthesize the arrow body so an object-literal item (`{ ... }`) isn't
    // parsed as a block statement.
    return itemExpr === 'item' ? access : `(${access} as any[]).map((item) => (${itemExpr}))`;
  }
  if (type.kind === 'model' && modelMap) {
    const model = modelMap.get(type.name);
    // Bail to passthrough on unknown or self-referential models (a cycle would
    // recurse forever building the object literal).
    if (!model || seen.has(type.name)) return access;
    const next = new Set(seen).add(type.name);
    const base = `(${access} as any)`;
    const seenKeys = new Set<string>();
    const parts: string[] = [];
    for (const f of model.fields) {
      const camel = domainFieldName(f);
      if (seenKeys.has(camel)) continue;
      seenKeys.add(camel);
      const fAccess = `${base}.${wireFieldName(f.name)}`;
      let fExpr = keeps(model, f) ? fAccess : domainValueExpr(f.type, fAccess, modelMap, next, keeps, ctx);
      if (fExpr !== fAccess && !f.required) fExpr = `${fAccess} !== undefined ? ${fExpr} : undefined`;
      parts.push(`${camel}: ${fExpr}`);
    }
    return `{ ${parts.join(', ')} }`;
  }
  return access;
}

/**
 * Whether every field of `type` can be soundly reconstructed from the wire
 * fixture (recursively), so a serialize-only test can assert the exact wire
 * output. Unions can't be reconstructed (variant ambiguity) and remapped enums
 * need a wire→domain mapping the reconstruction doesn't apply, so either makes
 * the round-trip inexact — fall back to a `toBeDefined()` smoke check there.
 *
 * A map makes it inexact too, when the serializer converts each value of the
 * map and the test cannot predict that value (a variant dispatcher): the
 * reconstruction then passes the map through.
 */
function isReconstructableTree(
  ref: TypeRef,
  modelMap: Map<string, Model>,
  ctx: EmitterContext | undefined,
  keeps: KeepsWireFormat,
  seen: Set<string> = new Set(),
): boolean {
  if (ref.kind === 'nullable') return isReconstructableTree(ref.inner, modelMap, ctx, keeps, seen);
  if (ref.kind === 'array') return isReconstructableTree(ref.items, modelMap, ctx, keeps, seen);
  if (ref.kind === 'enum') return !(ctx && enumValueRemap(ctx, ref.name));
  if (ref.kind === 'model') {
    const model = modelMap.get(ref.name);
    if (!model) return false;
    if (seen.has(ref.name)) return true;
    const next = new Set(seen).add(ref.name);
    return model.fields.every((f) => isReconstructableField(model, f, modelMap, ctx, keeps, next));
  }
  if (ref.kind === 'map') {
    return !needsNullGuard(ref, ctx) || (ctx !== undefined && mapValueDomainExpr(ref, 'value', ctx) !== null);
  }
  return ref.kind === 'primitive' || ref.kind === 'literal';
}

/** `isReconstructableTree` for a field. A field that keeps its wire value passes through. */
function isReconstructableField(
  model: Model,
  field: Field,
  modelMap: Map<string, Model>,
  ctx: EmitterContext | undefined,
  keeps: KeepsWireFormat,
  seen: Set<string> = new Set(),
): boolean {
  return keeps(model, field) || isReconstructableTree(field.type, modelMap, ctx, keeps, seen);
}

/**
 * Whether the serializer of `model` keeps the wire value of `field`, with no
 * format conversion. It does so for a big integer that the existing SDK
 * declares with another type (`buildSkipFormatFields`). A generated test must
 * make the same decision, or it passes or expects a value of the wrong type.
 */
type KeepsWireFormat = (model: Model, field: Field) => boolean;

const keptFormatsByContext = new WeakMap<EmitterContext, Map<string, Set<string>>>();

/** The decision of `KeepsWireFormat` for one field. Each model has one computation for each run. */
function keepsWireFormat(ctx: EmitterContext | undefined, model: Model, field: Field): boolean {
  if (!ctx) return false;
  let byModel = keptFormatsByContext.get(ctx);
  if (!byModel) {
    byModel = new Map();
    keptFormatsByContext.set(ctx, byModel);
  }
  let kept = byModel.get(model.name);
  if (!kept) {
    kept = buildSkipFormatFields(model, ctx.apiSurface?.interfaces?.[resolveInterfaceName(model.name, ctx)]);
    byModel.set(model.name, kept);
  }
  return kept.has(field.name);
}

/**
 * Whether the generated interface declares `field` as optional, although the
 * spec requires it. The generator does so when the existing SDK declares the
 * field as optional, and when the existing SDK has the model without the
 * field (models.ts). A test must not read such a field as a value that is
 * always there.
 */
function isDeclaredOptional(ctx: EmitterContext | undefined, model: Model, field: Field): boolean {
  const interfaces = ctx?.apiSurface?.interfaces;
  if (!ctx || !interfaces) return false;
  const domainName = resolveInterfaceName(model.name, ctx);
  const optionalIn = (name: string, key: string): boolean => {
    const fields = interfaces[name]?.fields;
    return fields !== undefined && fields[key]?.optional !== false;
  };
  return (
    optionalIn(domainName, domainFieldName(field)) ||
    optionalIn(wireInterfaceName(domainName), wireFieldName(field.name))
  );
}

/** Whether `type` is a big integer, or a nullable one. */
function isBigIntegerType(type: TypeRef): boolean {
  if (type.kind === 'nullable') return isBigIntegerType(type.inner);
  return type.kind === 'primitive' && type.format === 'int64';
}

/** The domain value of a remapped enum, read from the wire value at `access`. */
function remappedEnumExpr(access: string, remap: Record<string, string>): string {
  // `String(...)` on the comparison subject because the wire field is typed
  // as the mapped domain enum (single domain type), so comparing it directly
  // to a raw wire literal like `'linked'` would trip TS2367 (no overlap).
  return Object.entries(remap).reduceRight(
    (els, [w, d]) => `String(${access}) === ${tsStringLiteral(w)} ? ${tsStringLiteral(d)} : ${els}`,
    access,
  );
}

/**
 * The value that the deserializer makes from the value at `access` in a map,
 * as an expression that the generated test evaluates on its fixture (see
 * `convertElements` in field-plan.ts). A timestamp becomes a `Date`, a big
 * integer becomes a `bigint`, and a remapped enum becomes its domain value.
 *
 * Returns null when the test cannot predict the value: a model that holds a
 * variant dispatcher becomes the variant that its discriminator selects.
 */
function mapValueDomainExpr(type: TypeRef, access: string, ctx: EmitterContext): string | null {
  switch (type.kind) {
    case 'primitive':
      if (type.format === 'date-time') return `new Date(${access})`;
      if (type.format === 'int64') return `BigInt(${access})`;
      return access;
    case 'literal':
      return access;
    case 'enum': {
      const remap = enumValueRemap(ctx, type.name);
      return remap ? `(${remappedEnumExpr(access, remap)})` : access;
    }
    case 'nullable': {
      const inner = mapValueDomainExpr(type.inner, access, ctx);
      return inner === null || inner === access ? inner : `(${access} != null ? ${inner} : null)`;
    }
    case 'array': {
      const item = mapValueDomainExpr(type.items, 'item', ctx);
      if (item === null) return null;
      return item === 'item' ? access : `(${access} as any[]).map((item) => ${item})`;
    }
    case 'map': {
      const value = mapValueDomainExpr(type.valueType, 'value', ctx);
      if (value === null) return null;
      if (value === 'value') return access;
      return `Object.fromEntries(Object.entries(${access}).map(([key, value]) => [key, ${value}] as const))`;
    }
    default:
      return null;
  }
}

/**
 * Assertion that a deserialized domain field equals its wire-fixture source,
 * undoing the wire→domain conversion (`Date` compared via `toISOString()`,
 * `int64` via `BigInt(...)`). Only meaningful for reconstructable fields.
 *
 * `keepsWireFormat` is the decision of the serializer for a big integer (see
 * `KeepsWireFormat`). `declaredOptional` is true when the generated interface
 * declares the field as optional, although the spec requires it. Returns null
 * when the test cannot predict the value of a map that the deserializer
 * converts (see `mapValueDomainExpr`).
 */
function deserializeFieldAssertion(
  field: Field,
  ctx: EmitterContext | undefined,
  keepsWireFormat: boolean,
  declaredOptional: boolean,
): string | null {
  const camel = domainFieldName(field);
  const wire = wireFieldName(field.name);
  // A nullable/optional field can deserialize to null/undefined when the wire
  // value is null, so the conversion (`.toISOString()`, `BigInt(...)`) must be
  // guarded — otherwise the generated assertion throws on a null fixture value.
  // The same guard lets the assertion compile for a field that the interface
  // declares as optional.
  const mayBeAbsent = field.type.kind === 'nullable' || !field.required || declaredOptional;
  let t = field.type;
  if (t.kind === 'nullable') t = t.inner;
  // A remapped enum deserializes wire→domain, so the round-trip must map the
  // fixture's wire value to the expected domain value rather than compare raw.
  const enumRemap = ctx && t.kind === 'enum' ? enumValueRemap(ctx, t.name) : undefined;
  if (enumRemap) {
    const mapped = remappedEnumExpr(`fixture.${wire}`, enumRemap);
    return mayBeAbsent
      ? `    expect(deserialized.${camel} ?? null).toEqual((${mapped}) ?? null);`
      : `    expect(deserialized.${camel}).toEqual(${mapped});`;
  }
  if (t.kind === 'primitive' && t.format === 'date-time') {
    return mayBeAbsent
      ? `    expect(deserialized.${camel}?.toISOString() ?? null).toEqual(fixture.${wire} ?? null);`
      : `    expect(deserialized.${camel}.toISOString()).toEqual(fixture.${wire});`;
  }
  if (t.kind === 'map' && ctx && needsNullGuard(t, ctx) && !keepsWireFormat) {
    // The deserializer converts each value of this map. The expected map has
    // the same conversion, because the fixture holds the wire values.
    const expected = mapValueDomainExpr(t, `fixture.${wire}`, ctx);
    if (expected === null) return null;
    return mayBeAbsent
      ? `    expect(deserialized.${camel} ?? null).toEqual(fixture.${wire} != null ? ${expected} : null);`
      : `    expect(deserialized.${camel}).toEqual(${expected});`;
  }
  if (t.kind === 'primitive' && t.format === 'int64' && !keepsWireFormat) {
    return mayBeAbsent
      ? `    expect(deserialized.${camel} ?? null).toEqual(fixture.${wire} != null ? BigInt(fixture.${wire}) : null);`
      : `    expect(deserialized.${camel}).toEqual(BigInt(fixture.${wire}));`;
  }
  return `    expect(deserialized.${camel}).toEqual(fixture.${wire});`;
}

/**
 * Generate serializer round-trip tests for models that have both serialize and
 * deserialize functions and have nested types requiring non-trivial serialization.
 */
function generateSerializerTests(
  spec: ApiSpec,
  ctx: EmitterContext,
  fixturePaths: ReadonlySet<string>,
): GeneratedFile[] {
  // Fixtures use skipIfExists. Treat a new fixture like the file it will
  // become so the next run produces the same serializer tests.
  const hasFixture = (path: string) => fixturePaths.has(path) || outputFileExists(path, ctx);
  const files: GeneratedFile[] = [];
  const modelMap = new Map(spec.models.map((m) => [m.name, m]));
  const modelToService = assignModelsToServices(spec.models, spec.services, ctx.modelHints);
  const serviceNameMap = new Map<string, string>();
  for (const service of spec.services) {
    serviceNameMap.set(service.name, resolveResourceClassName(service, ctx));
  }
  const resolveDir = (irService: string | undefined) =>
    irService ? resolveServiceDir(serviceNameMap.get(irService) ?? irService) : 'common';

  // Only generate round-trip tests for models with fields that have serializers generated.
  // Skip list metadata and list wrapper models since their serializers are not emitted.
  // Skip models unchanged from baseline (no new fields) since their serializers are not regenerated.
  // Skip models unreachable from non-event services (no model/serializer files generated).
  const nonEventReachable = computeNonEventReachable(spec.services, spec.models);
  const generatedSerializerModels = (ctx as any)._generatedSerializerModels as Set<string> | undefined;

  // Base eligibility: a model that can carry a serializer round-trip test at all.
  const baseEligible = (m: Model) =>
    nonEventReachable.has(m.name) && modelNeedsRoundTripTest(m) && !isListMetadataModel(m) && !isListWrapperModel(m);

  // Regenerated THIS run: owned services + models whose baseline gained fields
  // (and, with no baseline at all, everything — standalone/smoke runs). These
  // are the models whose serializer FILES this run (re)writes, and thus the ones
  // that make a dir's `serializers.spec.ts` get rewritten.
  const isRegenerated = (m: Model) =>
    generatedSerializerModels?.has(m.name) ??
    (modelHasNewFields(m, ctx) || isNodeOwnedService(ctx, modelToService.get(m.name)));

  // Dirs whose `serializers.spec.ts` will be rewritten this run: those with a
  // regenerated, testable model with an available fixture (mirrors the
  // per-model fixture gate below). Dirs with none are never touched, so their
  // on-disk test file is left byte-for-byte intact.
  const activeDirs = new Set<string>();
  for (const m of spec.models) {
    if (!baseEligible(m) || !isRegenerated(m)) continue;
    const dir = resolveDir(modelToService.get(m.name));
    if (!hasFixture(`src/${dir}/fixtures/${fileName(m.name)}.json`)) continue;
    activeDirs.add(dir);
  }

  // A protected declaration can have a suite in the existing file. The spec
  // cannot supply a custom serializer or the type arguments of an SDK generic,
  // so the generator writes no suite for such a type. It keeps the suite that
  // the file has, with the imports that the suite uses.
  const priorFiles = new Map<string, PriorSerializerSuites | undefined>();
  const priorFile = (dir: string): PriorSerializerSuites | undefined => {
    const root = ctx.outputDir ?? ctx.targetDir;
    if (!root) return undefined;
    if (!priorFiles.has(dir)) {
      priorFiles.set(dir, readPriorSerializerSuites(path.join(root, 'src', dir, 'serializers.spec.ts')));
    }
    return priorFiles.get(dir);
  };
  const keptSuite = (m: Model, dir: string): string[] | undefined =>
    isHandOwnedModel(ctx, m.name) ? priorFile(dir)?.suites.get(resolveInterfaceName(m.name, ctx)) : undefined;

  // The serializer keeps the wire value of a big integer that the existing
  // SDK declares with another type. Each test follows the same decision.
  const keeps: KeepsWireFormat = (model, field) => keepsWireFormat(ctx, model, field);

  // Within a rewritten dir, cover EVERY testable model whose serializer file
  // exists on disk after this run — regenerated now, OR unchanged this run but
  // still present on disk. Node's ownership ratchet only skips RE-EMITTING an
  // unchanged model's serializer; it does not remove the file. Overwriting the
  // dir's aggregate spec with just the regenerated subset would silently delete
  // the unchanged models' round-trip coverage on every partial regen — the same
  // scoped-drop fixed in the Ruby/Python emitters. The per-model fixture gate
  // below still applies, so a retained model with no fixture is skipped.
  const eligibleModels = spec.models.filter((m) => {
    if (!baseEligible(m)) return false;
    const dir = resolveDir(modelToService.get(m.name));
    if (!activeDirs.has(dir)) return false;
    // A protected type has the suite that the file holds, or no suite.
    if (isHandOwnedModel(ctx, m.name)) return keptSuite(m, dir) !== undefined;
    if (isRegenerated(m)) return true;
    // Unchanged this run: retain only if its serializer file is still on disk,
    // so the `(de)serialize<X>` import the test emits resolves.
    return outputFileExists(`src/${dir}/serializers/${fileName(m.name)}.serializer.ts`, ctx);
  });

  if (eligibleModels.length === 0) return files;

  // Use the skipped-serialize set computed by the serializer generator.
  // It's stashed on the context during generateSerializers.
  const serializeSkipped: Set<string> = (ctx as any)._skippedSerializeModels ?? new Set<string>();
  // Response-reachable models — anything outside this set is request-only
  // and has no `deserialize<X>` to test. `undefined` means "no usage info,
  // assume deserialize exists" (standalone generation, smoke tests).
  const responseReachableModels: Set<string> | undefined = (ctx as any)._responseReachableModels;

  // Group eligible models by service directory for one test file per service
  const modelsByDir = new Map<string, Model[]>();
  for (const model of eligibleModels) {
    const service = modelToService.get(model.name);
    const dirName = resolveDir(service);
    const fixturePath = `src/${dirName}/fixtures/${fileName(model.name)}.json`;
    // A kept suite has its own imports, and it can have no fixture file.
    if (!keptSuite(model, dirName) && !hasFixture(fixturePath)) continue;
    if (!modelsByDir.has(dirName)) {
      modelsByDir.set(dirName, []);
    }
    modelsByDir.get(dirName)!.push(model);
  }

  for (const [dirName, models] of modelsByDir) {
    const testPath = `src/${dirName}/serializers.spec.ts`;
    const lines: string[] = [];

    // Collect imports. Each model has one entry, so that the imports of a
    // kept suite stay at the position of its model.
    const imports = new Map<string, { serializer: string[]; interface: string[]; fixture: string[] }>();
    const declaredImports = new Set<string>();
    const deserializeOnlyModels = new Set<string>();
    const serializeOnlyModels = new Set<string>();

    for (const model of models) {
      const serializerImports: string[] = [];
      const interfaceImports: string[] = [];
      const fixtureImports: string[] = [];
      imports.set(model.name, { serializer: serializerImports, interface: interfaceImports, fixture: fixtureImports });
      if (keptSuite(model, dirName)) continue;
      const domainName = resolveInterfaceName(model.name, ctx);
      const service = modelToService.get(model.name);
      const modelDir = resolveDir(service);
      const serializerPath = `src/${modelDir}/serializers/${fileName(model.name)}.serializer.ts`;
      const interfacePath = `src/${modelDir}/interfaces/${fileName(model.name)}.interface.ts`;
      const fixturePath = `src/${modelDir}/fixtures/${fileName(model.name)}.json`;
      // Request-only models (e.g. `CreateWebhookEndpoint`) have no
      // `deserialize<X>` emitted, so they can only be tested via serialize.
      // This check has to come first: a hand-owned fixture would otherwise
      // route through the deserialize-only branch, which then imports a
      // function that doesn't exist.
      // A retained serializer can belong to an ignored method. Use its
      // actual exports instead of inferring its direction from this run.
      const isRequestOnly =
        isRegenerated(model) && !serializeSkipped.has(model.name)
          ? responseReachableModels !== undefined && !responseReachableModels.has(model.name)
          : !liveSurfaceHasFunction(`deserialize${domainName}`) && liveSurfaceHasFunction(`serialize${domainName}`);
      const deserializeOnly = !isRequestOnly && (serializeSkipped.has(model.name) || hasFixture(fixturePath));
      const serializeOnly = isRequestOnly;
      if (deserializeOnly) deserializeOnlyModels.add(model.name);
      if (serializeOnly) serializeOnlyModels.add(model.name);

      const serializerFns = [
        ...(serializeOnly ? [] : [`deserialize${domainName}`]),
        ...(deserializeOnly ? [] : [`serialize${domainName}`]),
      ];
      serializerImports.push(
        `import { ${serializerFns.join(', ')} } from '${relativeImport(testPath, serializerPath)}';`,
      );
      const wireName = wireInterfaceName(domainName);
      interfaceImports.push(`import type { ${wireName} } from '${relativeImport(testPath, interfacePath)}';`);
      const camelName = toCamelCase(domainName);
      fixtureImports.push(`import ${camelName}Fixture from '${relativeImport(testPath, fixturePath)}';`);
      for (const name of [...serializerFns, wireName, `${camelName}Fixture`]) declaredImports.add(name);
    }

    // A kept suite brings the imports that it uses from the existing file. A
    // name that a generated import declares has one import only.
    const prior = priorFile(dirName);
    for (const model of models) {
      const suite = keptSuite(model, dirName);
      if (!suite || !prior) continue;
      const entry = imports.get(model.name)!;
      for (const statement of importsForSuite(suite, prior, declaredImports)) {
        const group = statement.source.includes('/interfaces/')
          ? entry.interface
          : statement.source.includes('/fixtures/')
            ? entry.fixture
            : entry.serializer;
        group.push(statement.text);
      }
    }

    if (prior && models.some((model) => keptSuite(model, dirName))) lines.push(...prior.sideEffectImports);
    for (const group of ['serializer', 'interface', 'fixture'] as const) {
      for (const entry of imports.values()) lines.push(...entry[group]);
    }
    lines.push('');

    for (const model of models) {
      const suite = keptSuite(model, dirName);
      if (suite) {
        lines.push(...suite, '');
        continue;
      }
      const domainName = resolveInterfaceName(model.name, ctx);
      const fixtureName = `${toCamelCase(domainName)}Fixture`;
      const wireName = wireInterfaceName(domainName);
      // Only a test that deserializes can read the catch-all map back.
      const catchAllAssertion = catchAllFixtureAssertion(model, 'deserialized', 'fixture');

      if (deserializeOnlyModels.has(model.name)) {
        // Deserialize-only test for hand-owned fixtures or models without a serializer.
        // Assert the wire→domain mapping on every reconstructable required field
        // (snake_case → camelCase, `Date`/`BigInt` conversions) rather than a
        // bare `toBeDefined()`, which passes even when the mapping is wrong.
        const assertions = model.fields
          .filter((f) => f.required && isReconstructableFromWire(f.type))
          .map((f) => deserializeFieldAssertion(f, ctx, keeps(model, f), isDeclaredOptional(ctx, model, f)))
          .filter((assertion) => assertion !== null);
        lines.push(`describe('${domainName}Serializer', () => {`);
        lines.push("  it('deserializes correctly', () => {");
        lines.push(`    const fixture = ${fixtureName} as ${wireName};`);
        lines.push(`    const deserialized = deserialize${domainName}(fixture);`);
        if (assertions.length > 0) {
          lines.push(...assertions);
        } else {
          lines.push('    expect(deserialized).toBeDefined();');
        }
        if (catchAllAssertion) lines.push(`    ${catchAllAssertion}`);
        lines.push('  });');
        lines.push(...unknownVariantTestLines(model, domainName, fixtureName, wireName));
        lines.push('});');
      } else if (serializeOnlyModels.has(model.name)) {
        // Serialize-only test for request-body-only models without a deserializer.
        // Feeding the snake_case wire fixture straight into the serializer is
        // unsound: mismatched keys map to `undefined` (silently passing a bare
        // `toBeDefined()`) and converted fields crash it outright
        // (`model.occurredAt.toISOString()` on an absent `occurredAt`).
        // Reconstruct the camelCase domain model from the fixture instead —
        // recursively, through nested models and arrays — and assert the exact
        // serialized wire output when the shape round-trips losslessly.
        const fullyReconstructable =
          model.fields.length > 0 && model.fields.every((f) => isReconstructableField(model, f, modelMap, ctx, keeps));
        const seen = new Set<string>();
        lines.push(`describe('${domainName}Serializer', () => {`);
        lines.push("  it('serializes correctly', () => {");
        lines.push(`    const fixture = ${fixtureName} as ${wireName};`);
        lines.push('    const model = {');
        for (const field of model.fields) {
          const camel = domainFieldName(field);
          if (seen.has(camel)) continue;
          seen.add(camel);
          lines.push(`      ${camel}: ${domainValueFromWire(model, field, 'fixture', keeps, ctx, modelMap)},`);
        }
        lines.push('    };');
        lines.push(`    const serialized = serialize${domainName}(model as any);`);
        if (fullyReconstructable) {
          lines.push('    expect(serialized).toEqual(expect.objectContaining(fixture));');
        } else {
          lines.push('    expect(serialized).toBeDefined();');
        }
        lines.push('  });');
        lines.push('});');
      } else {
        // Round-trip test
        lines.push(`describe('${domainName}Serializer', () => {`);
        lines.push("  it('round-trips through serialize/deserialize', () => {");
        lines.push(`    const fixture = ${fixtureName} as ${wireName};`);
        lines.push(`    const deserialized = deserialize${domainName}(fixture);`);
        if (catchAllAssertion) lines.push(`    ${catchAllAssertion}`);
        lines.push(`    const reserialized = serialize${domainName}(deserialized);`);
        lines.push('    expect(reserialized).toEqual(expect.objectContaining(fixture));');
        lines.push('  });');
        lines.push(...unknownVariantTestLines(model, domainName, fixtureName, wireName));
        lines.push('});');
      }
      lines.push('');
    }

    files.push({
      path: testPath,
      content: lines.join('\n'),
      overwriteExisting: true,
    });
  }

  return files;
}
