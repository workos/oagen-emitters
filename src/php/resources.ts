import { phpStringLiteral } from './strings.js';
import { resolveRequestBodyModel } from '../shared/request-body.js';
import { baselineMethodParams, preserveParameterOrder } from '../shared/baseline-params.js';
import { baselineConstructorParams, preserveConstructorOrder } from '../shared/baseline-constructor.js';
import type { ApiParam } from '@workos/oagen/compat';
import type {
  Service,
  Operation,
  Model,
  EmitterContext,
  GeneratedFile,
  ResolvedOperation,
  Parameter,
  ParameterGroupVariant,
} from '@workos/oagen';
import { planOperation } from '@workos/oagen';
import { mapTypeRef, mapTypeRefForPHPDoc, nullableTypeHint } from './type-map.js';
import {
  className,
  fieldName,
  guardEnumCaseName,
  resolveMethodName,
  buildExportedClassNameSet,
  resolveServiceTarget,
  toCamelCase,
  toPascalCase,
} from './naming.js';
import { isListWrapperModel } from './models.js';
import {
  scopedMountGroups,
  buildResolvedLookup,
  lookupResolved,
  getOpDefaults,
  getOpInferFromClient,
  collectGroupedParamNames,
  collectBodyFieldTypes,
  groupTypeBaseName,
} from '../shared/resolved-ops.js';
import { generateWrapperMethods } from './wrappers.js';
import { phpDocComment } from './utils.js';
import { dateTimeWireExpr } from './runtime.js';
import { buildPhpPathExpression } from './path-expression.js';
import { operationDoc } from '../shared/operation-doc.js';
import { isDeleteWithoutResponse } from '../shared/delete-response.js';
import { unionResponse, unionResponseReturn, unionResponseType } from './union-response.js';

/**
 * Resolve the resource class name for a service (used by client.ts).
 */
export function resolveResourceClassName(service: Service, ctx: EmitterContext): string {
  for (const r of ctx.resolvedOperations ?? []) {
    if (r.service.name === service.name) return r.mountOn;
  }
  return className(service.name);
}

/**
 * Generate PHP resource class files from IR services.
 * Uses mount-based grouping: one resource file per mount target.
 */
export function generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
  if (services.length === 0) return [];

  const files: GeneratedFile[] = [];
  const modelMap = new Map(ctx.spec.models.map((m) => [m.name, m]));

  // Group operations by mount target. In a scoped (`--services`) run this
  // returns only the selected post-mount services so we emit per-service
  // resource files for those alone.
  const mountGroups = scopedMountGroups(ctx);
  const entries: Array<{ name: string; operations: Operation[] }> =
    mountGroups.size > 0 || ctx.scopedServices?.size
      ? [...mountGroups].map(([name, group]) => ({ name, operations: group.operations }))
      : services.map((s) => ({ name: className(s.name), operations: s.operations }));

  const exportedClasses = buildExportedClassNameSet(ctx);
  for (const { name: mountName, operations } of entries) {
    if (operations.length === 0) continue;
    const resourceName = className(resolveServiceTarget(mountName, exportedClasses));
    const mergedService: Service = { name: mountName, operations };
    const lines: string[] = [];

    // No <?php here — the file header from fileHeader() provides it
    lines.push(`namespace ${ctx.namespacePascal}\\Service;`);
    lines.push('');

    // Build resolved lookup early — used by both imports and method generation
    const resolvedLookup = buildResolvedLookup(ctx);

    // Collect imports
    const imports = collectImports(mergedService, ctx, resolvedLookup);
    for (const imp of imports) {
      lines.push(`use ${imp};`);
    }
    if (imports.length > 0) lines.push('');

    lines.push(`class ${resourceName}`);
    lines.push('{');
    lines.push('    public function __construct(');
    lines.push(`        private readonly \\${ctx.namespacePascal}\\HttpClient $client,`);
    lines.push('    ) {');
    lines.push('    }');

    // Track emitted method names to avoid duplicates
    const emittedMethods = new Set<string>();
    for (const op of operations) {
      const method = resolveMethodName(op, mergedService, ctx);
      if (emittedMethods.has(method)) continue;
      emittedMethods.add(method);
      const resolved = lookupResolved(op, resolvedLookup);

      // When wrappers exist, skip the base method and only emit wrappers
      if (resolved?.wrappers && resolved.wrappers.length > 0) {
        lines.push(...generateWrapperMethods(resolved, ctx));
      } else {
        lines.push('');
        generateMethod(lines, op, mergedService, ctx, modelMap, resolved ?? undefined);
      }
    }

    lines.push('}');

    files.push({
      path: `lib/Service/${resourceName}.php`,
      content: lines.join('\n'),
      overwriteExisting: true,
    });

    // Generate variant class files for operations with parameter groups
    for (const op of operations) {
      if ((op.parameterGroups?.length ?? 0) > 0) {
        files.push(...generateParameterGroupFiles(op, ctx, modelMap));
      }
    }
  }

  return files;
}

/**
 * Check if an operation is a redirect endpoint that should construct a URL
 * instead of making an HTTP request.
 *
 * Detection: GET endpoints with no response body (primitive unknown) and query
 * params are redirect endpoints (e.g., SSO/OAuth authorize and logout flows).
 * Also respects an explicit urlBuilder flag on the resolved operation and
 * catches endpoints with 302 success responses.
 */
export function isRedirectEndpoint(op: Operation, resolvedOp?: ResolvedOperation): boolean {
  if ((resolvedOp as any)?.urlBuilder) return true;
  if ((op as any).successResponses?.some((r: any) => r.statusCode >= 300 && r.statusCode < 400)) return true;
  if (
    op.httpMethod === 'get' &&
    op.response.kind === 'primitive' &&
    (op.response as any).type === 'unknown' &&
    op.queryParams.length > 0
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Mutually-exclusive parameter group support
// ---------------------------------------------------------------------------

/** PHP class name for a parameter group variant (e.g. ParentResourceById). */
function groupVariantClassName(groupName: string, variantName: string): string {
  return `${className(groupName)}${className(variantName)}`;
}

/**
 * Derive a short PHP property name for a parameter within a variant class.
 * Strips the group name prefix when present to avoid stuttering
 * (e.g. parent_resource_id in group parent_resource -> id -> camelCase).
 */
export function deriveVariantFieldName(paramName: string, groupName: string): string {
  const prefix = groupName + '_';
  const stripped = paramName.startsWith(prefix) ? paramName.slice(prefix.length) : paramName;
  return fieldName(stripped);
}

/**
 * Split a variant's parameters into declaration order: required members first,
 * then the ones named in `optionalParameters`. PHP deprecates a required
 * parameter after an optional (defaulted) one, so the optional members must
 * trail. With no `optionalParameters` this is the variant's original order.
 */
function orderVariantParameters(variant: ParameterGroupVariant): {
  ordered: ParameterGroupVariant['parameters'];
  optionalNames: Set<string>;
} {
  const optionalNames = new Set(variant.optionalParameters ?? []);
  return {
    ordered: [
      ...variant.parameters.filter((p) => !optionalNames.has(p.name)),
      ...variant.parameters.filter((p) => optionalNames.has(p.name)),
    ],
    optionalNames,
  };
}

/**
 * Generate PHP variant class files for all parameter groups on an operation.
 * Each variant becomes a simple PHP class with readonly constructor properties.
 */
function generateParameterGroupFiles(
  op: Operation,
  ctx: EmitterContext,
  modelMap: Map<string, Model>,
): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const bodyFieldTypes = collectBodyFieldTypes(op, [...modelMap.values()]);

  for (const group of op.parameterGroups ?? []) {
    for (const variant of group.variants) {
      const variantClass = groupVariantClassName(groupTypeBaseName(group), variant.name);
      const lines: string[] = [];

      lines.push(`namespace ${ctx.namespacePascal}\\Service;`);
      lines.push('');
      lines.push(`class ${variantClass}`);
      lines.push('{');
      lines.push('    public function __construct(');
      const { ordered, optionalNames } = orderVariantParameters(variant);
      // As for a model: the members that the shipped constructor has keep
      // their order, and each newer member comes after them (see
      // `generateModels`).
      const constructor = preserveConstructorOrder(
        ordered,
        baselineConstructorParams(ctx, variantClass, { fieldsAreParameters: true }),
        {
          name: (p) => deriveVariantFieldName(p.name, group.name),
          hasDefault: (p) => optionalNames.has(p.name),
          defaultsLast: true,
        },
      );
      for (const param of constructor.fields) {
        const effectiveType = bodyFieldTypes.get(param.name) ?? param.type;
        const phpType = mapTypeRef(effectiveType, { qualified: true });
        const phpName = deriveVariantFieldName(param.name, group.name);
        const comma = ',';
        if (optionalNames.has(param.name)) {
          const defaultValue = constructor.withoutDefault.has(param) ? '' : ' = null';
          lines.push(`        public readonly ${nullableTypeHint(phpType)} $${phpName}${defaultValue}${comma}`);
        } else {
          lines.push(`        public readonly ${phpType} $${phpName}${comma}`);
        }
      }
      lines.push('    ) {');
      lines.push('    }');
      lines.push('}');

      files.push({
        path: `lib/Service/${variantClass}.php`,
        content: lines.join('\n'),
        overwriteExisting: true,
      });
    }
  }

  return files;
}

/**
 * Generate instanceof dispatch lines to serialize a grouped parameter
 * into a target array ($query or $body) using each variant's wire names.
 */
function generateGroupDispatch(op: Operation, indent: string, target: '$query' | '$body' = '$query'): string[] {
  const lines: string[] = [];

  for (const group of op.parameterGroups ?? []) {
    const phpParamName = fieldName(group.name);

    for (let vi = 0; vi < group.variants.length; vi++) {
      const variant = group.variants[vi];
      const variantClass = groupVariantClassName(groupTypeBaseName(group), variant.name);
      const keyword = vi === 0 ? 'if' : 'elseif';

      lines.push(`${indent}${keyword} ($${phpParamName} instanceof ${variantClass}) {`);

      const optionalNames = new Set(variant.optionalParameters ?? []);
      for (const param of variant.parameters) {
        const phpField = deriveVariantFieldName(param.name, group.name);
        const accessor = `$${phpParamName}->${phpField}`;
        if (optionalNames.has(param.name)) {
          // Optional members stay off the wire when unset rather than being sent as null.
          lines.push(`${indent}    if (${accessor} !== null) {`);
          lines.push(`${indent}        ${target}[${phpStringLiteral(param.name)}] = ${accessor};`);
          lines.push(`${indent}    }`);
        } else {
          lines.push(`${indent}    ${target}[${phpStringLiteral(param.name)}] = ${accessor};`);
        }
      }

      lines.push(`${indent}}`);
    }
  }

  return lines;
}

function generateMethod(
  lines: string[],
  op: Operation,
  service: Service,
  ctx: EmitterContext,
  modelMap: Map<string, Model>,
  resolvedOp?: ResolvedOperation,
): void {
  const plan = planOperation(op);
  const method = resolveMethodName(op, service, ctx);

  // Build the set of params hidden from the method signature
  // (injected from client config or as constant defaults)
  const hiddenParams = new Set<string>([
    ...Object.keys(getOpDefaults(resolvedOp)),
    ...getOpInferFromClient(resolvedOp),
  ]);

  const isRedirect = isRedirectEndpoint(op, resolvedOp);
  const materializeQueryDefaults = !isRedirect;
  const bodyModel = plan.hasBody ? resolveRequestBodyModel(op, [...modelMap.values()], 'PHP') : null;
  const resourceName = className(resolveServiceTarget(service.name, buildExportedClassNameSet(ctx)));
  const baseline = baselineMethodParams(ctx, resourceName, method);
  const params = preserveMethodParameters(
    buildMethodParams(op, bodyModel, ctx, hiddenParams, { materializeQueryDefaults }),
    baseline,
    `${resourceName}.${method}`,
  );
  const returnType = isRedirect ? 'string' : getReturnType(plan, ctx);

  // PHPDoc block
  const docParts: string[] = [];
  const doc = operationDoc(op);
  if (doc) docParts.push(doc);
  const seenDocParams = new Set<string>();

  // @param for path params
  for (const p of op.pathParams) {
    const docType = mapTypeRefForPHPDoc(p.type);
    const phpName = fieldName(p.name);
    seenDocParams.add(phpName);
    const prefix = p.deprecated ? '(deprecated) ' : '';
    let desc = p.description ? ` ${prefix}${p.description}` : p.deprecated ? ' (deprecated)' : '';
    if (p.default != null) desc += ` Defaults to ${JSON.stringify(p.default)}.`;
    docParts.push(`@param ${docType} $${phpName}${desc}`);
  }

  // @param for body fields
  const groupedParamNames = collectGroupedParamNames(op);
  if (bodyModel) {
    const bodyParamMap = buildBodyParamMap(op, bodyModel, hiddenParams);
    for (const field of bodyModel.fields) {
      if (hiddenParams.has(field.name)) continue;
      if (groupedParamNames.has(field.name)) continue;
      const docType = mapTypeRefForPHPDoc(field.type);
      const phpName = bodyParamMap.get(field.name) ?? fieldName(field.name);
      if (seenDocParams.has(phpName)) continue;
      seenDocParams.add(phpName);
      const nullSuffix = !field.required && !docType.endsWith('|null') ? '|null' : '';
      const prefix = field.deprecated ? '(deprecated) ' : '';
      const desc = field.description ? ` ${prefix}${field.description}` : field.deprecated ? ' (deprecated)' : '';
      docParts.push(`@param ${docType}${nullSuffix} $${phpName}${desc}`);
    }
  }

  // @param for parameter groups (union-typed)
  for (const group of op.parameterGroups ?? []) {
    const phpName = fieldName(group.name);
    if (seenDocParams.has(phpName)) continue;
    seenDocParams.add(phpName);
    const variantTypes = group.variants.map((v) => groupVariantClassName(groupTypeBaseName(group), v.name));
    const unionDocType = variantTypes.join('|');
    const nullPrefix = group.optional ? 'null|' : '';
    docParts.push(`@param ${nullPrefix}${unionDocType} $${phpName}`);
  }

  // @param for query params (skip grouped params — they appear as group union params)
  const queryParamMap = buildParamNames(op, bodyModel, hiddenParams).query;
  for (const q of op.queryParams) {
    const phpName = queryParamMap.get(q.name);
    if (!phpName) continue;
    const docType = mapTypeRefForPHPDoc(q.type);
    if (seenDocParams.has(phpName)) continue;
    seenDocParams.add(phpName);
    // Spec-defaulted enum params on HTTP calls are non-nullable because the
    // signature default is the enum case. URL builders keep them nullable so
    // omitted optional query params stay omitted from the generated URL.
    const hasEnumDefault = shouldMaterializeQueryDefault(q, materializeQueryDefaults);
    const nullSuffix = !q.required && !hasEnumDefault && !docType.endsWith('|null') ? '|null' : '';
    const prefix = q.deprecated ? '(deprecated) ' : '';
    let desc = q.description ? ` ${prefix}${q.description}` : q.deprecated ? ' (deprecated)' : '';
    if (q.default != null) desc += ` Defaults to ${JSON.stringify(q.default)}.`;
    docParts.push(`@param ${docType}${nullSuffix} $${phpName}${desc}`);
  }

  // @return -- use generic annotation for paginated responses
  if (plan.isPaginated && op.pagination?.itemType.kind === 'model') {
    const itemType = op.pagination.itemType;
    const itemModel = ctx.spec.models.find((m) => m.name === itemType.name);
    let resolvedName = itemType.name;
    if (itemModel && isListWrapperModel(itemModel)) {
      const dataField = itemModel.fields.find((f) => f.name === 'data');
      if (dataField?.type.kind === 'array' && dataField.type.items.kind === 'model') {
        resolvedName = dataField.type.items.name;
      }
    }
    const itemClass = className(resolvedName);
    docParts.push(
      `@return \\${ctx.namespacePascal}\\PaginatedResponse<\\${ctx.namespacePascal}\\Resource\\${itemClass}>`,
    );
  } else {
    docParts.push(`@return ${returnType}`);
  }

  // @throws — scope to what the method actually calls
  if (!isRedirect) {
    // HTTP methods can throw any WorkOSException (config, transport, API response)
    docParts.push(`@throws \\${ctx.namespacePascal}\\Exception\\WorkOSException`);
  } else if (getOpInferFromClient(resolvedOp).length > 0) {
    // Redirect endpoints that inject client fields can throw ConfigurationException
    docParts.push(`@throws \\${ctx.namespacePascal}\\Exception\\ConfigurationException`);
  }
  // Redirect endpoints with no inferFromClient: buildUrl() is pure, no @throws

  if (op.deprecated) docParts.push('@deprecated');
  lines.push(...phpDocComment(docParts.join('\n'), 4));

  // Method signature
  lines.push(`    public function ${method}(`);
  for (let i = 0; i < params.length; i++) {
    const comma = i < params.length - 1 ? ',' : ',';
    lines.push(`        ${params[i]}${comma}`);
  }
  lines.push(`    ): ${returnType} {`);

  // Method body
  const httpMethod = op.httpMethod.toUpperCase();
  const path = buildPathString(op);

  if (isRedirect) {
    // Redirect endpoint: construct URL client-side instead of making HTTP request
    const query = buildQueryArray(op, hiddenParams, {
      materializeQueryDefaults,
      namespace: ctx.namespacePascal,
    });
    const hasDefaults = Object.keys(getOpDefaults(resolvedOp)).length > 0;
    const hasInferred = getOpInferFromClient(resolvedOp).length > 0;
    const hasGroups = (op.parameterGroups?.length ?? 0) > 0;
    const needsQuery = query.lines.length > 0 || hasDefaults || hasInferred || hasGroups;

    if (needsQuery) {
      lines.push(queryArrayOpen(query.nullable));
      for (const q of query.lines) {
        lines.push(`            ${q}`);
      }
      // Inject constant defaults
      for (const [key, value] of Object.entries(getOpDefaults(resolvedOp))) {
        lines.push(`            ${phpStringLiteral(key)} => ${phpLiteral(value)},`);
      }
      lines.push(queryArrayClose(query.nullable));
      // Inject fields from client config
      for (const clientField of getOpInferFromClient(resolvedOp)) {
        lines.push(`        $query[${phpStringLiteral(clientField)}] = ${clientFieldExpression(clientField)};`);
      }
      // Inject parameter group dispatch (instanceof checks)
      lines.push(...generateGroupDispatch(op, '        '));
      lines.push(`        return $this->client->buildUrl(path: ${path}, query: $query, options: $options);`);
    } else {
      lines.push(`        return $this->client->buildUrl(path: ${path}, query: [], options: $options);`);
    }
  } else if (plan.isPaginated) {
    const query = buildQueryArray(op, undefined, { namespace: ctx.namespacePascal });
    const hasGroups = (op.parameterGroups?.length ?? 0) > 0;
    const needsQuery = query.lines.length > 0 || hasGroups;
    if (needsQuery) {
      if (query.lines.length > 0) {
        lines.push(queryArrayOpen(query.nullable));
        for (const q of query.lines) {
          lines.push(`            ${q}`);
        }
        lines.push(queryArrayClose(query.nullable));
      } else {
        lines.push('        $query = [];');
      }
      // Inject parameter group dispatch (instanceof checks)
      lines.push(...generateGroupDispatch(op, '        '));
    }
    lines.push('        return $this->client->requestPage(');
    lines.push(`            method: '${httpMethod}',`);
    lines.push(`            path: ${path},`);
    if (needsQuery) {
      lines.push('            query: $query,');
    }
    const itemType = op.pagination?.itemType;
    if (itemType?.kind === 'model') {
      // Unwrap list wrapper models to the inner item type
      const itemModel = ctx.spec.models.find((m) => m.name === itemType.name);
      let resolvedName = itemType.name;
      if (itemModel && isListWrapperModel(itemModel)) {
        const dataField = itemModel.fields.find((f) => f.name === 'data');
        if (dataField?.type.kind === 'array' && dataField.type.items.kind === 'model') {
          resolvedName = dataField.type.items.name;
        }
      }
      const itemClass = className(resolvedName);
      lines.push(`            modelClass: ${itemClass}::class,`);
    }
    lines.push('            options: $options,');
    lines.push('        );');
  } else if (isDeleteWithoutResponse(plan)) {
    // A DELETE operation that declares a response body is not written here:
    // the branches below write it, and they return the model as they do for
    // a GET or a POST.
    // Build body if the operation has a request body (e.g., DELETE with criteria)
    if (plan.hasBody) {
      const bodyParamMap = buildBodyParamMap(op, bodyModel ?? null, hiddenParams);
      const deleteGroupedParams = collectGroupedParamNames(op);
      const visibleFields =
        bodyModel?.fields.filter((f) => !hiddenParams.has(f.name) && !deleteGroupedParams.has(f.name)) ?? [];
      const hasOptionalFields = visibleFields.some((f) => !f.required);
      if (hasOptionalFields) {
        lines.push('        $body = array_filter([');
      } else {
        lines.push('        $body = [');
      }
      for (const field of visibleFields) {
        const phpName = bodyParamMap.get(field.name) ?? fieldName(field.name);
        const nullsafe = field.required ? '' : '?';
        const valueExpr = isEnumType(field.type)
          ? `$${phpName}${nullsafe}->value`
          : isDateTimeType(field.type)
            ? dateTimeWireExpr(ctx.namespacePascal, `$${phpName}`)
            : `$${phpName}`;
        lines.push(`            ${phpStringLiteral(field.name)} => ${valueExpr},`);
      }
      // Inject constant defaults
      for (const [key, value] of Object.entries(getOpDefaults(resolvedOp))) {
        lines.push(`            ${phpStringLiteral(key)} => ${phpLiteral(value)},`);
      }
      if (hasOptionalFields) {
        lines.push('        ], fn ($v) => $v !== null);');
      } else {
        lines.push('        ];');
      }
      // Inject fields from client config
      for (const clientField of getOpInferFromClient(resolvedOp)) {
        lines.push(`        $body[${phpStringLiteral(clientField)}] = ${clientFieldExpression(clientField)};`);
      }
      // Inject parameter group dispatch into body
      if ((op.parameterGroups?.length ?? 0) > 0) {
        lines.push(...generateGroupDispatch(op, '        ', '$body'));
      }
    }
    // Build query params if present
    const deleteQuery = buildQueryArray(op, undefined, { bodyModel, namespace: ctx.namespacePascal });
    const deleteQueryLines = deleteQuery.lines;
    if (deleteQueryLines.length > 0) {
      lines.push(queryArrayOpen(deleteQuery.nullable));
      for (const q of deleteQueryLines) {
        lines.push(`            ${q}`);
      }
      lines.push(queryArrayClose(deleteQuery.nullable));
    }

    lines.push('        $this->client->request(');
    lines.push(`            method: '${httpMethod}',`);
    lines.push(`            path: ${path},`);
    if (plan.hasBody) {
      lines.push('            body: $body,');
    }
    if (deleteQueryLines.length > 0) {
      lines.push('            query: $query,');
    }
    lines.push('            options: $options,');
    lines.push('        );');
  } else if (plan.hasBody) {
    const bodyParamMap = buildBodyParamMap(op, bodyModel ?? null, hiddenParams);
    const bodyGroupedParams = collectGroupedParamNames(op);
    const visibleFields =
      bodyModel?.fields.filter((f) => !hiddenParams.has(f.name) && !bodyGroupedParams.has(f.name)) ?? [];
    const hasOptionalFields = visibleFields.some((f) => !f.required);
    if (hasOptionalFields) {
      lines.push('        $body = array_filter([');
    } else {
      lines.push('        $body = [');
    }
    for (const field of visibleFields) {
      const phpName = bodyParamMap.get(field.name) ?? fieldName(field.name);
      const nullsafe = field.required ? '' : '?';
      const valueExpr = isEnumType(field.type)
        ? `$${phpName}${nullsafe}->value`
        : isDateTimeType(field.type)
          ? dateTimeWireExpr(ctx.namespacePascal, `$${phpName}`)
          : `$${phpName}`;
      lines.push(`            ${phpStringLiteral(field.name)} => ${valueExpr},`);
    }
    // Inject constant defaults
    for (const [key, value] of Object.entries(getOpDefaults(resolvedOp))) {
      lines.push(`            ${phpStringLiteral(key)} => ${phpLiteral(value)},`);
    }
    if (hasOptionalFields) {
      lines.push('        ], fn ($v) => $v !== null);');
    } else {
      lines.push('        ];');
    }
    // Inject fields from client config
    for (const clientField of getOpInferFromClient(resolvedOp)) {
      lines.push(`        $body[${phpStringLiteral(clientField)}] = ${clientFieldExpression(clientField)};`);
    }
    // Inject parameter group dispatch into body so sensitive fields
    // (passwords, role slugs) never leak into the URL query string.
    if ((op.parameterGroups?.length ?? 0) > 0) {
      lines.push(...generateGroupDispatch(op, '        ', '$body'));
    }
    const query = buildQueryArray(op, hiddenParams, { bodyModel, namespace: ctx.namespacePascal });
    const queryLines = query.lines;
    if (queryLines.length > 0) {
      lines.push(queryArrayOpen(query.nullable));
      for (const q of queryLines) lines.push(`            ${q}`);
      lines.push(queryArrayClose(query.nullable));
    }
    lines.push('        $response = $this->client->request(');
    lines.push(`            method: '${httpMethod}',`);
    lines.push(`            path: ${path},`);
    lines.push('            body: $body,');
    if (queryLines.length > 0) lines.push('            query: $query,');
    lines.push('            options: $options,');
    lines.push('        );');

    emitResponseReturn(lines, op, plan);
  } else {
    const query = buildQueryArray(op, hiddenParams, { namespace: ctx.namespacePascal });
    const hasDefaults = Object.keys(getOpDefaults(resolvedOp)).length > 0;
    const hasInferred = getOpInferFromClient(resolvedOp).length > 0;
    const hasGroups = (op.parameterGroups?.length ?? 0) > 0;
    const needsQuery = query.lines.length > 0 || hasDefaults || hasInferred || hasGroups;

    if (needsQuery) {
      lines.push(queryArrayOpen(query.nullable));
      for (const q of query.lines) {
        lines.push(`            ${q}`);
      }
      // Inject constant defaults
      for (const [key, value] of Object.entries(getOpDefaults(resolvedOp))) {
        lines.push(`            ${phpStringLiteral(key)} => ${phpLiteral(value)},`);
      }
      lines.push(queryArrayClose(query.nullable));
      // Inject fields from client config
      for (const clientField of getOpInferFromClient(resolvedOp)) {
        lines.push(`        $query[${phpStringLiteral(clientField)}] = ${clientFieldExpression(clientField)};`);
      }
      // Inject parameter group dispatch (instanceof checks)
      lines.push(...generateGroupDispatch(op, '        '));
    }
    lines.push('        $response = $this->client->request(');
    lines.push(`            method: '${httpMethod}',`);
    lines.push(`            path: ${path},`);
    if (needsQuery) {
      lines.push('            query: $query,');
    }
    lines.push('            options: $options,');
    lines.push('        );');

    emitResponseReturn(lines, op, plan);
  }

  lines.push('    }');
}

/**
 * Keep the baseline's parameter names and positions and append new optional
 * parameters after them (see `preserveParameterOrder`). PHP deprecates a
 * required parameter after an optional one, so a method whose baseline the
 * current contract can no longer honor is emitted from the schema instead.
 */
function preserveMethodParameters(params: string[], baseline: ApiParam[] | undefined, method: string): string[] {
  const declared = params.map((decl) => ({ name: decl.match(/\$(\w+)/)![1], optional: decl.includes(' = '), decl }));
  return preserveParameterOrder(declared, baseline, {
    language: 'php',
    label: method,
    displayName: (name) => `$${name}`,
    // Keep previously-required arguments required: a new default must not move their slots.
    makeRequired: (param) => ({ ...param, optional: false, decl: param.decl.replace(/ = .*$/, '') }),
    allowRequiredAfterOptional: false,
  }).params.map((param) => param.decl);
}

function buildMethodParams(
  op: Operation,
  bodyModel: Model | null,
  ctx: EmitterContext,
  hiddenParams?: Set<string>,
  opts?: { materializeQueryDefaults?: boolean },
): string[] {
  // Collect all params into required/optional buckets to avoid
  // PHP's "required after optional" deprecation.
  const required: string[] = [];
  const optional: string[] = [];
  const usedNames = new Set<string>();
  const hidden = hiddenParams ?? new Set();
  const names = buildParamNames(op, bodyModel, hidden);
  // Path params (always required)
  for (const p of op.pathParams) {
    const phpType = mapTypeRef(p.type, { qualified: true });
    let phpName = fieldName(p.name);
    if (usedNames.has(phpName)) phpName = `path${phpName.charAt(0).toUpperCase()}${phpName.slice(1)}`;
    usedNames.add(phpName);
    required.push(`${phpType} $${phpName}`);
  }

  // Body fields
  if (bodyModel) {
    for (const field of bodyModel.fields) {
      const phpName = names.body.get(field.name);
      if (!phpName) continue;
      const phpType = mapTypeRef(field.type, { qualified: true });
      usedNames.add(phpName);
      if (field.required) {
        required.push(`${phpType} $${phpName}`);
      } else {
        optional.push(`${nullableTypeHint(phpType)} $${phpName} = null`);
      }
    }
  }

  // Parameter group union-typed params (before individual query params)
  for (const group of op.parameterGroups ?? []) {
    const phpName = fieldName(group.name);
    if (usedNames.has(phpName)) continue;
    usedNames.add(phpName);
    // PHP 8.0+ union syntax: VariantA|VariantB $paramName
    const variantTypes = group.variants.map((v) => groupVariantClassName(groupTypeBaseName(group), v.name));
    const unionType = variantTypes.join('|');
    if (group.optional) {
      optional.push(`null|${unionType} $${phpName} = null`);
    } else {
      required.push(`${unionType} $${phpName}`);
    }
  }

  // Query params (skip grouped params — they are serialized via group dispatch)
  for (const q of op.queryParams) {
    const phpName = names.query.get(q.name);
    if (!phpName) continue;
    const phpType = mapTypeRef(q.type, { qualified: true });
    if (q.required) {
      required.push(`${phpType} $${phpName}`);
    } else if (shouldMaterializeQueryDefault(q, opts?.materializeQueryDefaults ?? true)) {
      // Spec-provided default for an enum-typed param: emit a non-nullable
      // typed default (e.g. PaginationOrder $order = PaginationOrder::Desc).
      // Only enums are safe to default this way — primitives stay nullable so
      // callers can distinguish "unset" from "explicit value".
      const enumType = mapTypeRef(q.type, { qualified: true });
      const caseName = guardEnumCaseName(toPascalCase(String(q.default)));
      optional.push(`${enumType} $${phpName} = ${enumType}::${caseName}`);
    } else {
      const nullableType = phpType.startsWith('?') ? phpType : `?${phpType}`;
      optional.push(`${nullableType} $${phpName} = null`);
    }
  }

  // RequestOptions (always last, always optional)
  optional.push(`?\\${ctx.namespacePascal}\\RequestOptions $options = null`);

  return [...required, ...optional];
}

/**
 * Write the statement that returns the decoded `$response`: the variant that
 * the discriminator selects for a dispatched union, the model for a model
 * response, and the raw body for each other response.
 */
function emitResponseReturn(lines: string[], op: Operation, plan: ReturnType<typeof planOperation>): void {
  const union = unionResponse(op);
  if (union) {
    lines.push(unionResponseReturn(union));
  } else if (plan.responseModelName) {
    const responseClass = className(plan.responseModelName);
    if (op.response.kind === 'array') {
      lines.push(`        return array_map(fn ($item) => ${responseClass}::fromArray($item), $response);`);
    } else {
      lines.push(`        return ${responseClass}::fromArray($response);`);
    }
  } else {
    lines.push('        return $response;');
  }
}

function getReturnType(plan: ReturnType<typeof planOperation>, ctx: EmitterContext): string {
  if (isDeleteWithoutResponse(plan)) return 'void';
  if (plan.isPaginated) return `\\${ctx.namespacePascal}\\PaginatedResponse`;
  const union = unionResponse(plan.operation);
  if (union) return unionResponseType(union, ctx.namespacePascal);
  if (plan.responseModelName) {
    if (plan.operation.response.kind === 'array') {
      return 'array';
    }
    return `\\${ctx.namespacePascal}\\Resource\\${className(plan.responseModelName)}`;
  }
  return 'mixed';
}

/** Body field wire name -> PHP argument name (see buildParamNames). */
function buildBodyParamMap(op: Operation, bodyModel: Model | null, hidden?: Set<string>): Map<string, string> {
  return buildParamNames(op, bodyModel, hidden ?? new Set()).body;
}

function buildPathString(op: Operation): string {
  const valueAccessor = new Set<string>();
  for (const p of op.pathParams) {
    if (p.type.kind === 'enum' || p.type.kind === 'model') valueAccessor.add(p.name);
  }
  return buildPhpPathExpression(op.path, { valueAccessorParams: valueAccessor });
}

function isEnumType(ref: import('@workos/oagen').TypeRef): boolean {
  if (ref.kind === 'enum') return true;
  if (ref.kind === 'nullable') return isEnumType(ref.inner);
  return false;
}

function isDateTimeType(ref: import('@workos/oagen').TypeRef): boolean {
  if (ref.kind === 'primitive' && ref.format === 'date-time') return true;
  if (ref.kind === 'nullable') return isDateTimeType(ref.inner);
  return false;
}

/**
 * Allocate PHP argument names for visible body fields and query params, in
 * signature order (path, body, groups, query). Colliding body fields get a
 * `body` prefix and colliding query params a `query` prefix; anything still
 * colliding is omitted. Shared by signatures, PHPDoc, payloads, and tests.
 */
export function buildParamNames(
  op: Operation,
  bodyModel: Model | null,
  hidden: Set<string>,
): { body: Map<string, string>; query: Map<string, string> } {
  const groupedParams = collectGroupedParamNames(op);
  const usedNames = new Set<string>();
  const allocate = (name: string, prefix: string): string | undefined => {
    let phpName = fieldName(name);
    if (usedNames.has(phpName)) phpName = `${prefix}${phpName.charAt(0).toUpperCase()}${phpName.slice(1)}`;
    if (usedNames.has(phpName)) return undefined;
    usedNames.add(phpName);
    return phpName;
  };
  for (const p of op.pathParams) allocate(p.name, 'path');
  const body = new Map<string, string>();
  for (const field of bodyModel?.fields ?? []) {
    if (hidden.has(field.name) || groupedParams.has(field.name)) continue;
    const phpName = allocate(field.name, 'body');
    if (phpName) body.set(field.name, phpName);
  }
  for (const group of op.parameterGroups ?? []) usedNames.add(fieldName(group.name));
  const query = new Map<string, string>();
  for (const q of op.queryParams) {
    if (hidden.has(q.name) || groupedParams.has(q.name)) continue;
    const phpName = allocate(q.name, 'query');
    if (phpName) query.set(q.name, phpName);
  }
  return { body, query };
}

/** The entries of a `$query` literal, and whether any of them can hold `null`. */
interface QueryArray {
  lines: string[];
  /**
   * True when at least one entry's value can be `null`, so the literal needs
   * the `!== null` filter to drop the keys the caller left unset. When every
   * value is non-nullable the filter is dead code, and PHPStan rejects the
   * comparison as always true.
   */
  nullable: boolean;
}

function buildQueryArray(
  op: Operation,
  hiddenParams?: Set<string>,
  opts?: { materializeQueryDefaults?: boolean; bodyModel?: Model | null; namespace?: string },
): QueryArray {
  const queryParamMap = buildParamNames(op, opts?.bodyModel ?? null, hiddenParams ?? new Set()).query;
  const materializeDefaults = opts?.materializeQueryDefaults ?? true;
  const visible = op.queryParams.filter((q) => queryParamMap.has(q.name));
  const lines = visible.map((q) => {
    const phpName = queryParamMap.get(q.name)!;
    if (isEnumType(q.type)) {
      // Mirrors the signature: only materialized enum defaults are
      // non-nullable, so other optional enum params use the nullsafe op.
      const hasEnumDefault = shouldMaterializeQueryDefault(q, materializeDefaults);
      const nullsafe = q.required || hasEnumDefault ? '' : '?';
      return `${phpStringLiteral(q.name)} => $${phpName}${nullsafe}->value,`;
    }
    if (isDateTimeType(q.type)) {
      // The helper passes `null` through; `array_filter` then drops the key.
      return `${phpStringLiteral(q.name)} => ${dateTimeWireExpr(opts?.namespace ?? 'WorkOS', `$${phpName}`)},`;
    }
    return `${phpStringLiteral(q.name)} => $${phpName},`;
  });
  return { lines, nullable: visible.some((q) => queryParamMayBeNull(q, materializeDefaults)) };
}

/**
 * Whether the argument a query param is passed as can be `null`. Mirrors the
 * signature `buildMethodParams` writes: a required param and an enum param
 * with a materialized default are typed non-nullable; every other optional
 * param is `?T $x = null`, and a nullable type is `?T` wherever it sits.
 */
function queryParamMayBeNull(param: Parameter, materializeDefaults: boolean): boolean {
  if (param.type.kind === 'nullable') return true;
  return !param.required && !shouldMaterializeQueryDefault(param, materializeDefaults);
}

/** Opens a `$query` literal: filtered when an entry can be `null`, plain otherwise. */
function queryArrayOpen(nullable: boolean): string {
  return nullable ? '        $query = array_filter([' : '        $query = [';
}

/** Closes what `queryArrayOpen` opened. */
function queryArrayClose(nullable: boolean): string {
  return nullable ? '        ], fn ($v) => $v !== null);' : '        ];';
}

function shouldMaterializeQueryDefault(param: Parameter, enabled: boolean): boolean {
  return enabled && param.default != null && param.type.kind === 'enum';
}

function phpLiteral(value: unknown): string {
  if (typeof value === 'string') return phpStringLiteral(value);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return 'null';
}

function clientFieldExpression(field: string): string {
  switch (field) {
    case 'client_id':
      return '$this->client->requireClientId()';
    case 'client_secret':
      return '$this->client->requireApiKey()';
    default:
      return `$this->client->${toCamelCase(field)}`;
  }
}

function collectImports(
  service: Service,
  ctx: EmitterContext,
  resolvedLookup?: Map<string, ResolvedOperation>,
): string[] {
  const imports = new Set<string>();
  const ns = ctx.namespacePascal;

  for (const op of service.operations) {
    const plan = planOperation(op);
    const resolved = resolvedLookup ? lookupResolved(op, resolvedLookup) : undefined;
    // The method decodes its response in these cases only (see `emitResponseReturn`).
    if (!plan.isPaginated && !isRedirectEndpoint(op, resolved) && !isDeleteWithoutResponse(plan)) {
      // The `match` of a dispatched union names the class of each variant.
      // Read the union first: `plan.responseModelName` is the first variant of
      // a union, and it is not set for an array whose items are a union.
      const union = unionResponse(op);
      const names = union?.modelNames ?? (plan.responseModelName ? [plan.responseModelName] : []);
      for (const name of names) {
        imports.add(`${ns}\\Resource\\${className(name)}`);
      }
    }
    if (op.pagination?.itemType.kind === 'model') {
      // Unwrap list wrapper models to import the inner item type
      const itemModel = ctx.spec.models.find((m) => m.name === (op.pagination!.itemType as { name: string }).name);
      let resolvedName = (op.pagination!.itemType as { name: string }).name;
      if (itemModel && isListWrapperModel(itemModel)) {
        const dataField = itemModel.fields.find((f) => f.name === 'data');
        if (dataField?.type.kind === 'array' && dataField.type.items.kind === 'model') {
          resolvedName = dataField.type.items.name;
        }
      }
      imports.add(`${ns}\\Resource\\${className(resolvedName)}`);
    }
  }

  return [...imports].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}
