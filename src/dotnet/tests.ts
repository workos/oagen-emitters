import type { ApiSpec, Model, Service, Operation, EmitterContext, GeneratedFile, TypeRef } from '@workos/oagen';
import { planOperation } from '@workos/oagen';
import {
  fixtureFileName,
  fieldName as csFieldName,
  domainFieldName as csDomainFieldName,
  methodName as csMethodName,
  appendAsyncSuffix,
  modelClassName,
  resolveMethodName,
  resolveMethodStem,
  serviceTypeName,
} from './naming.js';
import { isModelAlias, isValueTypeRef, resolveModelName } from './type-map.js';
import { catchAllValueType, discriminatedModelNames, dotnetCatchAllField } from './catch-all.js';
import { catchAllField, catchAllFixtureKey, enrichModelsFromSpec } from '../shared/model-utils.js';
import type { DiscriminatedBaseUnion, LossyDiscriminatedBases } from '../shared/discriminated-base.js';
import {
  resolveResourceClassName,
  sortPathParamsByTemplateOrder,
  optionsClassName,
  resolveGroupClassNames,
} from './resources.js';
import type { GroupClassNames } from './resources.js';
import { generateFixtures, generateModelFixture } from './fixtures.js';
import { isListWrapperModel, modelPropertyName } from './models.js';
import {
  isModelInScope,
  scopedMountGroups,
  buildResolvedLookup,
  lookupResolved,
  buildHiddenParams,
  collectGroupedParamNames,
  groupTypeBaseName,
} from '../shared/resolved-ops.js';
import { bearerOverrideScheme } from '../shared/security.js';
import { isDeleteWithoutResponse } from '../shared/delete-response.js';

/** What `generateTests` must know about the bases that decode to a variant. */
export interface VariantTestOptions {
  /**
   * The discriminated bases that the SDK decodes to the class of a variant
   * (`DotnetModels.variantBases`). The default is none.
   */
  variantBases?: LossyDiscriminatedBases;
  /**
   * Tells if a test can name the class and the fixture of a variant model:
   * the two files are on disk after the run. The default is `true`.
   */
  variantIsTestable?: (modelName: string) => boolean;
}

/**
 * Generate C# test files and JSON fixtures.
 */
export function generateTests(spec: ApiSpec, ctx: EmitterContext, options: VariantTestOptions = {}): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const variantBases: LossyDiscriminatedBases = options.variantBases ?? new Map();

  // Generate fixture JSON files. Fixtures are fully generated artifacts, so
  // overwrite rather than let the writer deep-merge into the on-disk JSON — a
  // merge preserves stale entries (e.g. an old `metadata: { "key": {} }` map
  // placeholder survives after the example became `{ "timezone": ... }`, leaving
  // an object value a `Dictionary<string,string>` model can't deserialize).
  const fixtures = generateFixtures(spec, ctx, variantBases);
  for (const fixture of fixtures) {
    files.push({
      path: fixture.path,
      content: fixture.content,
      headerPlacement: 'skip',
      overwriteExisting: true,
    });
  }

  // Generate per-mount-target test files
  const mountGroups = scopedMountGroups(ctx);
  const testEntries: Array<{ name: string; operations: Operation[] }> =
    mountGroups.size > 0 || ctx.scopedServices?.size
      ? [...mountGroups].map(([name, group]) => ({ name, operations: group.operations }))
      : spec.services.map((s) => ({
          name: resolveResourceClassName(s, ctx),
          operations: s.operations,
        }));

  for (const { name: mountName, operations } of testEntries) {
    if (operations.length === 0) continue;
    const mergedService: Service = { name: mountName, operations };
    const testFile = generateServiceTest(mergedService, spec, ctx, variantBases);
    if (testFile) files.push(testFile);
  }

  files.push(...generateVariantTests(spec, ctx, variantBases, options.variantIsTestable ?? (() => true)));

  return files;
}

function generateServiceTest(
  service: Service,
  spec: ApiSpec,
  ctx: EmitterContext,
  variantBases: LossyDiscriminatedBases,
): GeneratedFile | null {
  if (service.operations.length === 0) return null;

  const resolvedName = resolveResourceClassName(service, ctx);
  const svcType = serviceTypeName(resolvedName);
  const testClassName = `${svcType}Test`;
  const testFile = `Tests/${testClassName}.cs`;

  const lines: string[] = [];
  lines.push(`namespace ${ctx.namespacePascal}Tests`);
  lines.push('{');
  lines.push('    using System.Collections.Generic;');
  lines.push('    using System.Net;');
  lines.push('    using System.Net.Http;');
  lines.push('    using System.Threading.Tasks;');
  lines.push(`    using ${ctx.namespacePascal};`);
  lines.push('    using Xunit;');
  lines.push('');
  lines.push(`    public class ${testClassName}`);
  lines.push('    {');
  lines.push('        private readonly HttpMock httpMock;');
  lines.push(`        private readonly ${svcType} service;`);
  lines.push('');
  lines.push(`        public ${testClassName}()`);
  lines.push('        {');
  lines.push('            this.httpMock = new HttpMock();');
  lines.push(`            var client = new WorkOSClient(new WorkOSOptions`);
  lines.push('            {');
  lines.push('                ApiKey = "sk_test",');
  lines.push('                ClientId = "client_test",');
  lines.push('                HttpClient = this.httpMock.HttpClient,');
  lines.push('            });');
  lines.push(`            this.service = new ${svcType}(client);`);
  lines.push('        }');

  const emittedTestMethods = new Set<string>();
  const resolvedLookupForTests = buildResolvedLookup(ctx);

  for (const op of service.operations) {
    const plan = planOperation(op);
    const method = resolveCsMethodName(op, resolvedName, ctx);
    const isPaginated = plan.isPaginated;
    // A DELETE operation that declares a response body gets the test of a
    // model response: it serves the fixture and asserts the result.
    const deleteWithoutResponse = isDeleteWithoutResponse(plan);
    const resolvedOp = lookupResolved(op, resolvedLookupForTests);
    const isUrlBuilder = resolvedOp?.urlBuilder ?? false;
    const isUnionSplit = (resolvedOp?.wrappers?.length ?? 0) > 0;

    // Union-split operations (e.g. POST /user_management/authenticate) don't
    // expose the base method or options class — only the typed wrappers —
    // so skip the generic base test; the wrapper loop below emits tests for
    // each AuthenticateWith* / CreateOAuthApplication variant instead.
    if (isUnionSplit) continue;

    if (emittedTestMethods.has(method)) continue;
    emittedTestMethods.add(method);

    const testName = `Test${method}`;
    const expectedPath = buildExpectedPath(op);
    if (isUrlBuilder) {
      // URL-builder operations return a string synchronously without issuing
      // an HTTP request. Assert the URL structure instead of mocking HTTP.
      const callArgs = buildMethodCallArgs(op, plan, ctx, resolvedName);
      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public void ${testName}()`);
      lines.push('        {');
      lines.push(`            var url = this.service.${method}(${callArgs});`);
      lines.push('            Assert.NotNull(url);');
      lines.push(`            Assert.Contains("${expectedPath}", url);`);
      lines.push('            Assert.Empty(this.httpMock.CapturedRequests);');
      lines.push('        }');
      continue;
    }
    if (isPaginated && op.pagination) {
      // Paginated test
      let fixturePath: string | null = null;
      // The class of the variant that the first item of the page holds, when
      // the item is a base that decodes to a variant.
      let itemVariantClass: string | null = null;
      const paginationItemType = op.pagination.itemType;
      if (paginationItemType.kind === 'model') {
        const itemModel = spec.models.find((m) => m.name === paginationItemType.name);
        if (itemModel) {
          let resolved = itemModel;
          if (isListWrapperModel(itemModel)) {
            const dataField = itemModel.fields.find((f) => f.name === 'data');
            if (dataField && dataField.type.kind === 'array' && dataField.type.items.kind === 'model') {
              const inner = spec.models.find((m) => m.name === (dataField.type as any).items.name);
              if (inner) resolved = inner;
            }
          }
          fixturePath = `testdata/list_${fixtureFileName(resolved.name)}.json`;
          itemVariantClass = variantClassOfSample(resolved, spec, variantBases);
        }
      }

      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${testName}()`);
      lines.push('        {');
      if (fixturePath) {
        lines.push(`            var fixture = System.IO.File.ReadAllText("${fixturePath}");`);
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.Get, "${expectedPath}", HttpStatusCode.OK, fixture);`,
        );
      } else {
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.Get, "${expectedPath}", HttpStatusCode.OK, "{\\"data\\":[],\\"list_metadata\\":{\\"before\\":null,\\"after\\":null}}");`,
        );
      }
      const callArgs = buildMethodCallArgs(op, plan, ctx, resolvedName);
      lines.push(`            var result = await this.service.${method}(${callArgs});`);
      lines.push('            Assert.NotNull(result);');
      if (fixturePath) {
        lines.push('            Assert.NotEmpty(result.Data);');
        if (itemVariantClass) {
          lines.push(`            Assert.IsType<${itemVariantClass}>(result.Data[0]);`);
        }
      }
      lines.push(`            this.httpMock.AssertRequestWasMade(HttpMethod.Get, "${expectedPath}");`);
      lines.push('        }');

      // Empty list test
      const emptyTestName = `Test${method}Empty`;
      if (!emittedTestMethods.has(emptyTestName)) {
        emittedTestMethods.add(emptyTestName);
        const callArgsEmpty = buildMethodCallArgs(op, plan, ctx, resolvedName);
        lines.push('');
        lines.push('        [Fact]');
        lines.push(`        public async Task ${emptyTestName}()`);
        lines.push('        {');
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.Get, "${expectedPath}", HttpStatusCode.OK, "{\\"data\\":[],\\"list_metadata\\":{\\"before\\":null,\\"after\\":null}}");`,
        );
        lines.push(`            var result = await this.service.${method}(${callArgsEmpty});`);
        lines.push('            Assert.NotNull(result);');
        lines.push('            Assert.Empty(result.Data);');
        lines.push('        }');
      }
    } else if (deleteWithoutResponse) {
      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${testName}()`);
      lines.push('        {');
      lines.push(
        `            this.httpMock.MockResponse(HttpMethod.Delete, "${expectedPath}", HttpStatusCode.NoContent, "");`,
      );
      const callArgs = buildMethodCallArgs(op, plan, ctx, resolvedName);
      lines.push(`            await this.service.${method}(${callArgs});`);
      lines.push(`            this.httpMock.AssertRequestWasMade(HttpMethod.Delete, "${expectedPath}");`);
      lines.push('        }');
    } else if (plan.responseModelName) {
      const respModel = resolveModelName(plan.responseModelName);
      const fixturePath = `testdata/${fixtureFileName(respModel)}.json`;
      const httpMethodCs = op.httpMethod.charAt(0).toUpperCase() + op.httpMethod.slice(1).toLowerCase();

      const isArrayResp = !isPaginated && op.response?.kind === 'array';
      const shapeSeed = buildRequestShapeSeed(op, plan, ctx, resolvedName);

      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${testName}()`);
      lines.push('        {');
      lines.push(`            var fixture = System.IO.File.ReadAllText("${fixturePath}");`);
      if (isArrayResp) {
        // Wrap single-object fixture in array for List<T> deserialization
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.${httpMethodCs}, "${expectedPath}", HttpStatusCode.OK, "[" + fixture + "]");`,
        );
      } else {
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.${httpMethodCs}, "${expectedPath}", HttpStatusCode.OK, fixture);`,
        );
      }
      const callArgs = shapeSeed.seededCallArgs ?? buildMethodCallArgs(op, plan, ctx, resolvedName);
      for (const setupLine of shapeSeed.setupLines) {
        lines.push(`            ${setupLine}`);
      }
      lines.push(`            var result = await this.service.${method}(${callArgs});`);
      lines.push('            Assert.NotNull(result);');
      if (!isArrayResp) {
        const respModelDef = spec.models.find((m) => m.name === respModel);
        if (respModelDef) {
          const assertions = buildFixtureAssertions(respModelDef, spec, variantBases);
          for (const assertion of assertions) {
            lines.push(`            ${assertion}`);
          }
          for (const assertion of buildCatchAllAssertions(respModelDef, spec)) {
            lines.push(`            ${assertion}`);
          }
          for (const assertion of buildVariantAssertions(respModelDef, spec, variantBases)) {
            lines.push(`            ${assertion}`);
          }
        }
      }

      lines.push(`            this.httpMock.AssertRequestWasMade(HttpMethod.${httpMethodCs}, "${expectedPath}");`);
      for (const assertLine of shapeSeed.assertLines) {
        lines.push(`            ${assertLine}`);
      }
      lines.push('        }');
    } else {
      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${testName}()`);
      lines.push('        {');
      const httpMethodCs = op.httpMethod.charAt(0).toUpperCase() + op.httpMethod.slice(1).toLowerCase();
      lines.push(
        `            this.httpMock.MockResponse(HttpMethod.${httpMethodCs}, "${expectedPath}", HttpStatusCode.OK, "");`,
      );
      const callArgs = buildMethodCallArgs(op, plan, ctx, resolvedName);
      lines.push(`            await this.service.${method}(${callArgs});`);
      lines.push(`            this.httpMock.AssertRequestWasMade(HttpMethod.${httpMethodCs}, "${expectedPath}");`);
      lines.push('        }');
    }
  }

  // Auto-paging tests (P0-5)
  const resolvedLookupForPaging = buildResolvedLookup(ctx);
  const groupNames = resolveGroupClassNames(resolvedName, service.operations, ctx);
  for (const op of service.operations) {
    const plan = planOperation(op);
    if (!plan.isPaginated || !op.pagination) continue;

    const methodStem = resolveCsMethodStem(op, resolvedName, ctx);
    const autoPagingMethod = `${methodStem}AutoPagingAsync`;
    const autoPagingTestName = `Test${autoPagingMethod}`;
    if (emittedTestMethods.has(autoPagingTestName)) continue;
    emittedTestMethods.add(autoPagingTestName);

    const expectedPath = buildExpectedPath(op);
    const paginationItemType = op.pagination.itemType;
    let itemTypeName: string | null = null;
    let fixtureName: string | null = null;

    if (paginationItemType.kind === 'model') {
      const itemModel = spec.models.find((m) => m.name === paginationItemType.name);
      if (itemModel) {
        let resolved = itemModel;
        if (isListWrapperModel(itemModel)) {
          const dataField = itemModel.fields.find((f) => f.name === 'data');
          if (dataField && dataField.type.kind === 'array' && dataField.type.items.kind === 'model') {
            const inner = spec.models.find((m) => m.name === (dataField.type as any).items.name);
            if (inner) resolved = inner;
          }
        }
        itemTypeName = modelClassName(resolveModelName(resolved.name));
        fixtureName = fixtureFileName(resolveModelName(resolved.name));
      }
    }

    if (!itemTypeName || !fixtureName) continue;

    const callArgs = buildMethodCallArgs(op, plan, ctx, resolvedName);
    // Remove the trailing options arg since auto-paging uses the same options
    const autoPagingArgs = callArgs;

    // Test with two pages
    lines.push('');
    lines.push('        [Fact]');
    lines.push(`        public async Task ${autoPagingTestName}()`);
    lines.push('        {');
    lines.push(`            var fixture = System.IO.File.ReadAllText("testdata/${fixtureName}.json");`);
    lines.push(
      `            var page1 = "{\\"data\\":[" + fixture + "],\\"list_metadata\\":{\\"before\\":null,\\"after\\":\\"cursor_123\\"}}";`,
    );
    lines.push(
      `            var page2 = "{\\"data\\":[" + fixture + "],\\"list_metadata\\":{\\"before\\":null,\\"after\\":null}}";`,
    );
    lines.push(
      `            this.httpMock.MockSequentialResponses(HttpMethod.Get, "${expectedPath}", HttpStatusCode.OK, new[] { page1, page2 });`,
    );
    lines.push('');
    lines.push(`            var items = new List<${itemTypeName}>();`);
    lines.push(`            await foreach (var item in this.service.${autoPagingMethod}(${autoPagingArgs}))`);
    lines.push('            {');
    lines.push('                items.Add(item);');
    lines.push('            }');
    lines.push('');
    lines.push('            Assert.Equal(2, items.Count);');
    lines.push('        }');

    // Test with empty first page
    const emptyTestName = `Test${autoPagingMethod}Empty`;
    if (!emittedTestMethods.has(emptyTestName)) {
      emittedTestMethods.add(emptyTestName);
      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${emptyTestName}()`);
      lines.push('        {');
      lines.push(`            var empty = "{\\"data\\":[],\\"list_metadata\\":{\\"before\\":null,\\"after\\":null}}";`);
      lines.push(
        `            this.httpMock.MockSequentialResponses(HttpMethod.Get, "${expectedPath}", HttpStatusCode.OK, new[] { empty });`,
      );
      lines.push('');
      lines.push(`            var items = new List<${itemTypeName}>();`);
      lines.push(`            await foreach (var item in this.service.${autoPagingMethod}(${autoPagingArgs}))`);
      lines.push('            {');
      lines.push('                items.Add(item);');
      lines.push('            }');
      lines.push('');
      lines.push('            Assert.Empty(items);');
      lines.push('        }');
    }

    // Grouped (mutually exclusive) query params are JsonIgnore'd on the
    // options class and only reach the wire through the per-variant dispatch
    // the service emits. Pin that the pager runs that dispatch and that the
    // client carries the params to every page it fetches (VULN-1274).
    const groupedTestName = `Test${autoPagingMethod}PreservesGroupedQueryParams`;
    const groupedSeed = buildGroupedQuerySeed(op, ctx, resolvedName, groupNames);
    if (groupedSeed && !emittedTestMethods.has(groupedTestName)) {
      emittedTestMethods.add(groupedTestName);
      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${groupedTestName}()`);
      lines.push('        {');
      lines.push(`            var fixture = System.IO.File.ReadAllText("testdata/${fixtureName}.json");`);
      lines.push(
        `            var page1 = "{\\"data\\":[" + fixture + "],\\"list_metadata\\":{\\"before\\":null,\\"after\\":\\"cursor_123\\"}}";`,
      );
      lines.push(
        `            var page2 = "{\\"data\\":[" + fixture + "],\\"list_metadata\\":{\\"before\\":null,\\"after\\":null}}";`,
      );
      lines.push(
        `            this.httpMock.MockSequentialResponses(HttpMethod.Get, "${expectedPath}", HttpStatusCode.OK, new[] { page1, page2 });`,
      );
      lines.push('');
      for (const setup of groupedSeed.setupLines) {
        lines.push(`            ${setup}`);
      }
      lines.push('');
      lines.push(`            var items = new List<${itemTypeName}>();`);
      lines.push(`            await foreach (var item in this.service.${autoPagingMethod}(${groupedSeed.callArgs}))`);
      lines.push('            {');
      lines.push('                items.Add(item);');
      lines.push('            }');
      lines.push('');
      lines.push('            Assert.Equal(2, items.Count);');
      lines.push('            Assert.Equal(2, this.httpMock.CapturedRequests.Count);');
      lines.push('            foreach (var request in this.httpMock.CapturedRequests)');
      lines.push('            {');
      lines.push('                var query = System.Web.HttpUtility.ParseQueryString(request.RequestUri.Query);');
      for (const expected of groupedSeed.expectedQuery) {
        lines.push(
          `                Assert.Equal(${csStringLiteral(expected.value)}, query[${csStringLiteral(expected.wire)}]);`,
        );
      }
      lines.push('            }');
      lines.push('        }');
    }
  }

  // Wrapper/convenience method tests (P0-6)
  for (const op of service.operations) {
    const resolvedOp = lookupResolved(op, resolvedLookupForPaging);
    if (!resolvedOp?.wrappers || resolvedOp.wrappers.length === 0) continue;

    for (const wrapper of resolvedOp.wrappers) {
      const wrapperMethodStem = csMethodName(wrapper.name);
      const wrapperMethod = appendAsyncSuffix(wrapperMethodStem);
      const wrapperTestName = `Test${wrapperMethod}`;
      if (emittedTestMethods.has(wrapperTestName)) continue;
      emittedTestMethods.add(wrapperTestName);

      const expectedPath = buildExpectedPath(op);
      const httpMethodCs = op.httpMethod.charAt(0).toUpperCase() + op.httpMethod.slice(1).toLowerCase();
      const responseType = wrapper.responseModelName;

      lines.push('');
      lines.push('        [Fact]');
      lines.push(`        public async Task ${wrapperTestName}()`);
      lines.push('        {');

      if (responseType) {
        const fixturePath = `testdata/${fixtureFileName(resolveModelName(responseType))}.json`;
        lines.push(`            var fixture = System.IO.File.ReadAllText("${fixturePath}");`);
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.${httpMethodCs}, "${expectedPath}", HttpStatusCode.OK, fixture);`,
        );
      } else {
        lines.push(
          `            this.httpMock.MockResponse(HttpMethod.${httpMethodCs}, "${expectedPath}", HttpStatusCode.OK, "");`,
        );
      }

      // Build wrapper call args
      const wrapperArgs: string[] = [];
      for (const p of sortPathParamsByTemplateOrder(op)) {
        wrapperArgs.push(`"test_${p.name}"`);
      }
      wrapperArgs.push(`new ${wrapperMethodStem}Options()`);

      if (responseType) {
        lines.push(`            var result = await this.service.${wrapperMethod}(${wrapperArgs.join(', ')});`);
        lines.push('            Assert.NotNull(result);');
      } else {
        lines.push(`            await this.service.${wrapperMethod}(${wrapperArgs.join(', ')});`);
      }

      lines.push(`            this.httpMock.AssertRequestWasMade(HttpMethod.${httpMethodCs}, "${expectedPath}");`);
      lines.push('        }');
    }
  }

  // Error tests — pick the first non-URL-builder operation so the error
  // assertions run against a real HTTP call.
  const sampleOp = service.operations.find((o) => !(lookupResolved(o, resolvedLookupForTests)?.urlBuilder ?? false));
  if (sampleOp) {
    const plan = planOperation(sampleOp);
    const method = resolveCsMethodName(sampleOp, resolvedName, ctx);
    const callArgs = buildMethodCallArgs(sampleOp, plan, ctx, resolvedName);

    // 401
    lines.push('');
    lines.push('        [Fact]');
    lines.push(`        public async Task TestError401()`);
    lines.push('        {');
    lines.push(
      `            this.httpMock.MockResponseForAnyRequest(HttpStatusCode.Unauthorized, "{\\"code\\":\\"unauthorized\\",\\"message\\":\\"Unauthorized\\"}");`,
    );
    lines.push(
      `            await Assert.ThrowsAsync<AuthenticationException>(() => this.service.${method}(${callArgs}));`,
    );
    lines.push('        }');

    // 404
    lines.push('');
    lines.push('        [Fact]');
    lines.push(`        public async Task TestError404()`);
    lines.push('        {');
    lines.push(
      `            this.httpMock.MockResponseForAnyRequest(HttpStatusCode.NotFound, "{\\"code\\":\\"not_found\\",\\"message\\":\\"Not Found\\"}");`,
    );
    lines.push(`            await Assert.ThrowsAsync<NotFoundException>(() => this.service.${method}(${callArgs}));`);
    lines.push('        }');

    // 422
    lines.push('');
    lines.push('        [Fact]');
    lines.push(`        public async Task TestError422()`);
    lines.push('        {');
    lines.push(
      `            this.httpMock.MockResponseForAnyRequest((HttpStatusCode)422, "{\\"code\\":\\"unprocessable_entity\\",\\"message\\":\\"Unprocessable\\"}");`,
    );
    lines.push(
      `            await Assert.ThrowsAsync<UnprocessableEntityException>(() => this.service.${method}(${callArgs}));`,
    );
    lines.push('        }');

    // 429
    lines.push('');
    lines.push('        [Fact]');
    lines.push(`        public async Task TestError429()`);
    lines.push('        {');
    lines.push(
      `            this.httpMock.MockResponseForAnyRequest((HttpStatusCode)429, "{\\"code\\":\\"too_many_requests\\",\\"message\\":\\"Too Many Requests\\"}");`,
    );
    lines.push(
      `            await Assert.ThrowsAsync<RateLimitExceededException>(() => this.service.${method}(${callArgs}));`,
    );
    lines.push('        }');

    // 500
    lines.push('');
    lines.push('        [Fact]');
    lines.push(`        public async Task TestError500()`);
    lines.push('        {');
    lines.push(
      `            this.httpMock.MockResponseForAnyRequest(HttpStatusCode.InternalServerError, "{\\"code\\":\\"server_error\\",\\"message\\":\\"Server Error\\"}");`,
    );
    lines.push(`            await Assert.ThrowsAsync<ServerException>(() => this.service.${method}(${callArgs}));`);
    lines.push('        }');
  }

  lines.push('    }');
  lines.push('}');

  return {
    path: testFile,
    content: lines.join('\n'),
    overwriteExisting: true,
  };
}

function resolveCsMethodName(op: Operation, mountName: string, ctx: EmitterContext): string {
  return resolveMethodName(op, { name: mountName, operations: [op] }, ctx);
}

function resolveCsMethodStem(op: Operation, mountName: string, ctx: EmitterContext): string {
  return resolveMethodStem(op, { name: mountName, operations: [op] }, ctx);
}

function buildMethodCallArgs(op: Operation, plan: any, ctx: EmitterContext, mountName: string): string {
  const args = leadingCallArgs(op);

  // Options struct if needed
  const resolvedLookup = buildResolvedLookup(ctx);
  const resolvedOp = lookupResolved(op, resolvedLookup);
  const hidden = buildHiddenParams(resolvedOp);
  const groupedParams = collectGroupedParamNames(op);
  const hasVisibleQueryParams =
    op.queryParams.filter((qp) => !hidden.has(qp.name) && !groupedParams.has(qp.name)).length > 0 ||
    (op.parameterGroups?.length ?? 0) > 0;
  const hasBody = plan.hasBody && op.requestBody;
  let hasVisibleBodyFields = false;
  if (hasBody && op.requestBody?.kind === 'model') {
    const bodyModel = ctx.spec.models.find((m) => op.requestBody?.kind === 'model' && m.name === op.requestBody.name);
    if (bodyModel) hasVisibleBodyFields = bodyModel.fields.some((f) => !hidden.has(f.name));
  } else if (hasBody) {
    hasVisibleBodyFields = true;
  }

  if (hasVisibleBodyFields || hasVisibleQueryParams) {
    const methodStem = resolveCsMethodStem(op, mountName, ctx);
    const optName = optionsClassName(mountName, methodStem);
    args.push(`new ${optName}()`);
  }

  return args.join(', ');
}

/**
 * Seed required request fields on the generated options expression and
 * produce matching body/query assertions. Catches snake_case mapping
 * regressions and missing-required-field bugs without requiring
 * hand-written tests.
 */
interface RequestShapeSeed {
  setupLines: string[];
  seededCallArgs: string | null;
  assertLines: string[];
}

function buildRequestShapeSeed(op: Operation, plan: any, ctx: EmitterContext, mountName: string): RequestShapeSeed {
  const resolvedLookup = buildResolvedLookup(ctx);
  const resolvedOp = lookupResolved(op, resolvedLookup);
  const hidden = buildHiddenParams(resolvedOp);

  // Collect required simple fields that we can seed with a string literal.
  const bodySeeds: Array<{ wire: string; prop: string; value: string }> = [];
  const querySeeds: Array<{ wire: string; prop: string; value: string }> = [];

  // The .NET client sends the options of a DELETE in the query string and
  // sends no content, so a DELETE has no request body to assert on.
  const hasBody = plan.hasBody && op.requestBody && !plan.isDelete;
  if (hasBody && op.requestBody?.kind === 'model') {
    const bodyModel = ctx.spec.models.find((m) => op.requestBody?.kind === 'model' && m.name === op.requestBody.name);
    if (bodyModel) {
      for (const field of bodyModel.fields) {
        if (hidden.has(field.name)) continue;
        if (!field.required) continue;
        if (!isSeedableStringRef(field.type)) continue;
        bodySeeds.push({
          wire: field.name,
          prop: csFieldName(field.name),
          value: `test_${field.name}`,
        });
        if (bodySeeds.length >= 2) break;
      }
    }
  }

  // Wire names already covered by body seeds. For operations that duplicate a
  // body field as a query param (e.g. POST /sso/token lists `code` in both),
  // the generated options class only exposes the field once and the service
  // call sends it via the body — so skip the query assertion to avoid a
  // false-failing `AssertQueryParam`.
  const bodyWireNames = new Set(bodySeeds.map((s) => s.wire));
  const groupedParamNames = collectGroupedParamNames(op);
  for (const param of op.queryParams) {
    if (hidden.has(param.name)) continue;
    if (groupedParamNames.has(param.name)) continue;
    if (!param.required) continue;
    if (!isSeedableStringRef(param.type)) continue;
    // Skip pagination fields — they're set by the caller or the autopaging loop
    if (['before', 'after', 'limit', 'order'].includes(param.name)) continue;
    if (bodyWireNames.has(param.name)) continue;
    querySeeds.push({
      wire: param.name,
      prop: csFieldName(param.name),
      value: `test_${param.name}`,
    });
    if (querySeeds.length >= 2) break;
  }

  if (bodySeeds.length === 0 && querySeeds.length === 0) {
    return { setupLines: [], seededCallArgs: null, assertLines: [] };
  }

  const methodStem = resolveCsMethodStem(op, mountName, ctx);
  const optName = optionsClassName(mountName, methodStem);

  // Rebuild call args with a seeded options variable named `options`.
  const args = leadingCallArgs(op);
  args.push('options');

  const setupLines: string[] = [`var options = new ${optName}();`];
  for (const s of [...bodySeeds, ...querySeeds]) {
    setupLines.push(`options.${s.prop} = "${s.value}";`);
  }

  const assertLines: string[] = [];
  for (const s of bodySeeds) {
    assertLines.push(`await this.httpMock.AssertRequestBodyContainsAsync("${s.wire}", "${s.value}");`);
  }
  for (const s of querySeeds) {
    assertLines.push(`this.httpMock.AssertQueryParam("${s.wire}", "${s.value}");`);
  }

  return { setupLines, seededCallArgs: args.join(', '), assertLines };
}

/**
 * Positional arguments every call to the generated method needs ahead of the
 * options argument: path params in template order, then the bearer-override
 * token param (e.g. SSO GetProfile takes `access_token`).
 */
function leadingCallArgs(op: Operation): string[] {
  const args: string[] = [];
  for (const p of sortPathParamsByTemplateOrder(op)) {
    args.push(`"test_${p.name}"`);
  }
  const bearerParamName = bearerOverrideScheme(op);
  if (bearerParamName !== null) {
    args.push(`"test_${bearerParamName}"`);
  }
  return args;
}

/**
 * Seed one variant of every mutually exclusive parameter group on an
 * operation and describe the query params that variant's dispatch must put on
 * the wire. Group members are JsonIgnore'd on the options class, so this is
 * the only path that exercises them in a generated test.
 */
interface GroupedQuerySeed {
  setupLines: string[];
  callArgs: string;
  expectedQuery: Array<{ wire: string; value: string }>;
}

/**
 * Returns null when the operation has no parameter groups, or when some group
 * has no variant whose required members are all plain strings (enum, numeric
 * and array members need typed values this seeder does not produce).
 */
function buildGroupedQuerySeed(
  op: Operation,
  ctx: EmitterContext,
  mountName: string,
  groupNames: Map<string, GroupClassNames>,
): GroupedQuerySeed | null {
  const groups = op.parameterGroups ?? [];
  if (groups.length === 0) return null;

  const methodStem = resolveCsMethodStem(op, mountName, ctx);
  const setupLines: string[] = [`var options = new ${optionsClassName(mountName, methodStem)}();`];
  const expectedQuery: Array<{ wire: string; value: string }> = [];

  for (const group of groups) {
    const names = groupNames.get(groupTypeBaseName(group));
    if (!names) return null;

    // Optional members stay unset, so only the required ones must be seedable.
    const variant = group.variants.find((v) => {
      const optional = new Set(v.optionalParameters ?? []);
      return v.parameters.every((p) => optional.has(p.name) || isSeedableStringRef(p.type));
    });
    if (!variant) return null;

    const optional = new Set(variant.optionalParameters ?? []);
    const seeded = variant.parameters.filter((p) => !optional.has(p.name));
    if (seeded.length === 0) return null;

    const variantClass = names.variants.get(variant.name)!;
    const inits = seeded.map((p) => `${csFieldName(p.name)} = ${csStringLiteral(`test_${p.name}`)}`);
    setupLines.push(`options.${csFieldName(group.name)} = new ${variantClass} { ${inits.join(', ')} };`);
    for (const p of seeded) {
      expectedQuery.push({ wire: p.name, value: `test_${p.name}` });
    }
  }

  const args = leadingCallArgs(op);
  args.push('options');
  return { setupLines, callArgs: args.join(', '), expectedQuery };
}

/**
 * A TypeRef is seedable as a string literal in a generated test when it maps
 * to C# `string` (plain strings, formats like email/uuid, dates-as-strings).
 * Enums and numeric types need dedicated representations and are skipped here.
 */
function isSeedableStringRef(ref: TypeRef): boolean {
  if (ref.kind !== 'primitive') return false;
  if (ref.type !== 'string') return false;
  // `binary` maps to byte[], not a string literal
  if (ref.format === 'binary') return false;
  // `date-time` maps to DateTimeOffset (a value type); a string-literal seed
  // would not compile against the generated property.
  if (ref.format === 'date-time') return false;
  return true;
}

function buildExpectedPath(op: Operation): string {
  let expected = op.path;
  for (const p of sortPathParamsByTemplateOrder(op)) {
    expected = expected.replace(`{${p.name}}`, `test_${p.name}`);
  }
  return expected;
}

/**
 * The exact fixture payload the generator emits for `model`, or an empty
 * object if the fixture builder throws.
 */
function responseFixture(model: Model, spec: ApiSpec, variantBases: LossyDiscriminatedBases): Record<string, unknown> {
  const modelMap = new Map(spec.models.map((m) => [m.name, m]));
  const enumMap = new Map(spec.enums.map((e) => [e.name, e]));
  try {
    return generateModelFixture(model, modelMap, enumMap, variantBases);
  } catch {
    return {};
  }
}

function buildFixtureAssertions(model: Model, spec: ApiSpec, variantBases: LossyDiscriminatedBases): string[] {
  const assertions: string[] = [];

  // Compute the exact fixture payload the generator emits for this model so
  // we can assert against those values verbatim. Mapping regressions
  // (snake_case drift, nested field loss) fail deterministically instead of
  // silently passing NotEmpty checks. An empty object (the fixture builder
  // threw) gives shape-only assertions.
  const fixture = responseFixture(model, spec, variantBases);

  const idField = model.fields.find((f) => f.required && f.name === 'id');
  if (idField) {
    const idVal = fixture['id'];
    if (typeof idVal === 'string' && idVal.length > 0) {
      assertions.push(`Assert.Equal(${csStringLiteral(idVal)}, result.Id);`);
    } else {
      assertions.push(`Assert.NotEmpty(result.Id);`);
    }
  }

  // Assert up to 2 additional required simple fields using the exact fixture
  // value so snake_case mapping is verified. Skip date-time, binary, and
  // anything that doesn't come out of the fixture as a non-empty string.
  let extraCount = 0;
  for (const field of model.fields) {
    if (extraCount >= 2) break;
    if (field.name === 'id') continue;
    if (!field.required) continue;
    if (field.type.kind !== 'primitive' || field.type.type !== 'string') continue;
    if (field.type.format === 'date-time' || field.type.format === 'date') continue;
    if (field.type.format === 'binary') continue;
    // DOMAIN identifier: the C# property accessed on the deserialized model
    // (honors a `domainName` override). The fixture lookup below uses the wire
    // key (`field.name`).
    const csField = csDomainFieldName(field);
    const val = fixture[field.name];
    if (typeof val === 'string' && val.length > 0) {
      assertions.push(`Assert.Equal(${csStringLiteral(val)}, result.${csField});`);
    } else {
      assertions.push(`Assert.NotEmpty(result.${csField});`);
    }
    extraCount++;
  }

  return assertions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The variant model that the sample of a base holds: the model that the
 * mapping of `union` gives for the discriminator value of `sample`.
 */
function fixtureVariant(sample: unknown, union: DiscriminatedBaseUnion): string | undefined {
  if (!isRecord(sample)) return undefined;
  const value = sample[union.discriminator.property];
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return undefined;
  const { mapping } = union.discriminator;
  return Object.prototype.hasOwnProperty.call(mapping, String(value)) ? mapping[String(value)] : undefined;
}

/**
 * The class of the variant that the sample of `model` holds, when `model` is a
 * base of `variantBases`. If not, `null`.
 */
function variantClassOfSample(model: Model, spec: ApiSpec, variantBases: LossyDiscriminatedBases): string | null {
  const union = variantBases.get(model.name);
  const variant = union && fixtureVariant(responseFixture(model, spec, variantBases), union);
  return variant && !isModelAlias(variant) ? modelClassName(variant) : null;
}

/**
 * Assertions for a response model that refers to a base of `variantBases`, or
 * that is one. The reference is a property, an item of a list property or a
 * value of a dictionary property. The fixture holds one variant of the base.
 * The client decodes it to the class of that variant, and the class is the
 * same after a round trip through the serializer of the client.
 */
function buildVariantAssertions(model: Model, spec: ApiSpec, variantBases: LossyDiscriminatedBases): string[] {
  if (variantBases.size === 0) return [];

  const fixture = responseFixture(model, spec, variantBases);
  const cls = modelClassName(model.name);
  /** `access` is the path from the response to the value: empty, `.Property`, `.Property[0]` or `.Property["key"]`. */
  const checks: Array<{ access: string; variantClass: string }> = [];
  const add = (access: string, sample: unknown, type: TypeRef): void => {
    const target = type.kind === 'nullable' ? type.inner : type;
    const union = target.kind === 'model' ? variantBases.get(target.name) : undefined;
    const variant = union && fixtureVariant(sample, union);
    if (variant && !isModelAlias(variant)) checks.push({ access, variantClass: modelClassName(variant) });
  };

  add('', fixture, { kind: 'model', name: model.name });
  const seen = new Set<string>();
  for (const field of model.fields) {
    const property = modelPropertyName(field, cls);
    if (seen.has(property)) continue;
    seen.add(property);
    // A test that reads a deprecated property does not compile without a warning.
    if (field.deprecated) continue;
    const type = field.type.kind === 'nullable' ? field.type.inner : field.type;
    const sample = fixture[field.name];
    if (type.kind === 'array') {
      if (Array.isArray(sample) && sample.length > 0) add(`.${property}[0]`, sample[0], type.items);
    } else if (type.kind === 'map') {
      const key = isRecord(sample) ? Object.keys(sample)[0] : undefined;
      if (key !== undefined)
        add(`.${property}[${csStringLiteral(key)}]`, (sample as Record<string, unknown>)[key], type.valueType);
    } else {
      add(`.${property}`, sample, type);
    }
  }
  if (checks.length === 0) return [];

  const lines = checks.map((c) => `Assert.IsType<${c.variantClass}>(result${c.access});`);
  lines.push(`var roundTrip = RequestUtilities.FromJson<${cls}>(RequestUtilities.ToJsonString(result));`);
  for (const c of checks) lines.push(`Assert.IsType<${c.variantClass}>(roundTrip${c.access});`);
  return lines;
}

/**
 * One test class for each base of `variantBases`. For each variant, the test
 * reads the fixture of the variant model through the base class. The result
 * must be the class of the variant, and the serializer of the client must
 * write each key of the fixture. A discriminator value that the SDK does not
 * know must give the base class.
 *
 * The service tests read one variant for each reference to a base. These
 * tests read each variant, at each level: a base that only a variant of a
 * second base refers to gets its own class.
 */
function generateVariantTests(
  spec: ApiSpec,
  ctx: EmitterContext,
  variantBases: LossyDiscriminatedBases,
  variantIsTestable: (modelName: string) => boolean,
): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const modelsByName = new Map(spec.models.map((m) => [m.name, m]));

  for (const [baseName, union] of variantBases) {
    // The test class goes with the class of the base: an out-of-scope base
    // keeps the files that it has on disk.
    if (!isModelInScope(baseName, ctx)) continue;

    const baseClass = modelClassName(baseName);
    const testClass = `${baseClass}VariantsTest`;
    const property = csStringLiteral(union.discriminator.property);
    const { mapping } = union.discriminator;

    const variantClasses: Array<{ cls: string; fixture: string }> = [];
    for (const variantName of new Set(Object.values(mapping))) {
      const variant = modelsByName.get(variantName);
      // The class of a variant with a catch-all map keeps the map as a named
      // property (see dotnetCatchAllField), so it does not write the sample
      // entry of the fixture.
      if (!variant || isModelAlias(variantName) || catchAllField(variant)) continue;
      if (!variantIsTestable(variantName)) continue;
      variantClasses.push({ cls: modelClassName(variantName), fixture: fixtureFileName(variantName) });
    }

    let unknownValue = 'oagen_unknown_variant';
    while (Object.prototype.hasOwnProperty.call(mapping, unknownValue)) unknownValue += '_';
    const unknownJson = JSON.stringify({ [union.discriminator.property]: unknownValue });

    const lines: string[] = [];
    lines.push(`namespace ${ctx.namespacePascal}Tests`);
    lines.push('{');
    // Only the helper of the variant tests reads a JSON object.
    if (variantClasses.length > 0) lines.push('    using Newtonsoft.Json.Linq;');
    lines.push(`    using ${ctx.namespacePascal};`);
    lines.push('    using Xunit;');
    lines.push('');
    lines.push(`    public class ${testClass}`);
    lines.push('    {');
    for (const variant of variantClasses) {
      lines.push('        [Fact]');
      lines.push(`        public void TestDecodes${variant.cls}()`);
      lines.push('        {');
      lines.push(`            AssertVariant<${variant.cls}>("testdata/${variant.fixture}.json");`);
      lines.push('        }');
      lines.push('');
    }
    lines.push('        [Fact]');
    lines.push('        public void TestUnknownDiscriminator()');
    lines.push('        {');
    lines.push(`            var decoded = RequestUtilities.FromJson<${baseClass}>(${csStringLiteral(unknownJson)});`);
    lines.push(`            Assert.IsType<${baseClass}>(decoded);`);
    lines.push('        }');
    if (variantClasses.length > 0) {
      lines.push('');
      lines.push('        private static void AssertVariant<TVariant>(string fixturePath)');
      lines.push('        {');
      lines.push('            var json = System.IO.File.ReadAllText(fixturePath);');
      lines.push(`            var decoded = RequestUtilities.FromJson<${baseClass}>(json);`);
      lines.push('            Assert.IsType<TVariant>(decoded);');
      lines.push('');
      lines.push('            var serialized = RequestUtilities.ToJsonString(decoded);');
      lines.push('            var fixture = JObject.Parse(json);');
      lines.push('            var wire = JObject.Parse(serialized);');
      lines.push(`            Assert.Equal(fixture.Value<string>(${property}), wire.Value<string>(${property}));`);
      lines.push('            foreach (var key in fixture.Properties())');
      lines.push('            {');
      lines.push('                if (key.Value.Type != JTokenType.Null)');
      lines.push('                {');
      lines.push('                    Assert.NotNull(wire[key.Name]);');
      lines.push('                }');
      lines.push('            }');
      lines.push('');
      lines.push(`            Assert.IsType<TVariant>(RequestUtilities.FromJson<${baseClass}>(serialized));`);
      lines.push('        }');
    }
    lines.push('    }');
    lines.push('}');

    files.push({
      path: `Tests/${testClass}.cs`,
      content: lines.join('\n'),
      overwriteExisting: true,
    });
  }

  return files;
}

/**
 * Assertions for a response model that has a catch-all map, for the two
 * serializers the SDK supports. The fixture's sample entry, and no named
 * property, is in the map. The model writes the entry at the top level of
 * the object, with no key for the map itself. With Newtonsoft.Json, the
 * serializer of the client, the whole object survives a round trip.
 */
function buildCatchAllAssertions(model: Model, spec: ApiSpec): string[] {
  const catchAll = dotnetCatchAllField(model, discriminatedModelNames(enrichModelsFromSpec(spec.models)));
  if (!catchAll) return [];

  const cls = modelClassName(model.name);
  const prop = csDomainFieldName(catchAll);
  const key = csStringLiteral(catchAllFixtureKey(model)!);
  // A value type has no null: only a reference value is asserted to be there.
  const valueIsValueType = isValueTypeRef(catchAllValueType(catchAll));
  // The keys the map would take as a named property: by the naming policy, or pinned.
  const mapKeys = [...new Set(['additional_properties', catchAll.name])].filter(
    (name) => !model.fields.some((f) => f !== catchAll && f.name === name),
  );
  const jObject = 'Newtonsoft.Json.Linq.JObject';

  const lines: string[] = [];
  const assertEntry = (target: string): void => {
    lines.push(`Assert.Single(${target}.${prop});`);
    lines.push(`Assert.True(${target}.${prop}.ContainsKey(${key}));`);
    if (!valueIsValueType) lines.push(`Assert.NotNull(${target}.${prop}[${key}]);`);
  };
  const assertWire = (wire: string): void => {
    lines.push(`Assert.NotNull(${wire}[${key}]);`);
    for (const name of mapKeys) lines.push(`Assert.Null(${wire}[${csStringLiteral(name)}]);`);
  };

  assertEntry('result');
  lines.push(`var wire = ${jObject}.Parse(RequestUtilities.ToJsonString(result));`);
  assertWire('wire');
  lines.push(`var decoded = RequestUtilities.FromJson<${cls}>(wire.ToString());`);
  lines.push(
    `Assert.True(Newtonsoft.Json.Linq.JToken.DeepEquals(wire, ${jObject}.Parse(RequestUtilities.ToJsonString(decoded))));`,
  );
  lines.push('var stjOptions = new System.Text.Json.JsonSerializerOptions');
  lines.push('{');
  lines.push('    PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.SnakeCaseLower,');
  lines.push('    DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,');
  lines.push('    Converters = { new OneOfJsonConverterFactory(), new WorkOSStringEnumConverterFactory() },');
  lines.push('};');
  lines.push(`var stjModel = System.Text.Json.JsonSerializer.Deserialize<${cls}>(fixture, stjOptions);`);
  assertEntry('stjModel');
  lines.push(`var stjWire = ${jObject}.Parse(System.Text.Json.JsonSerializer.Serialize(stjModel, stjOptions));`);
  assertWire('stjWire');
  return lines;
}

/** Escape a JS string for use as a C# verbatim-friendly string literal. */
function csStringLiteral(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}
