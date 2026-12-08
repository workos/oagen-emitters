import type { EmitterContext, ResolvedOperation, ResolvedWrapper } from '@workos/oagen';
import {
  fieldName as csFieldName,
  methodName as csMethodName,
  localName,
  csLiteral,
  inferredFieldValue,
  httpMethodHelperName,
  escapeXml,
  emitXmlDoc,
  humanize,
  appendAsyncSuffix,
  modelClassName,
} from './naming.js';
import { sortPathParamsByTemplateOrder } from './resources.js';
import { resolveWrapperParams, formatWrapperDescription, type ResolvedWrapperParam } from '../shared/wrapper-utils.js';
import { mapTypeRef, isValueTypeRef, isEnumRef, emitJsonPropertyAttributes } from './type-map.js';

/**
 * Generate C# wrapper method lines for union split operations.
 */
export function generateWrapperMethods(
  _serviceType: string,
  resolvedOp: ResolvedOperation,
  ctx: EmitterContext,
): string[] {
  if (!resolvedOp.wrappers || resolvedOp.wrappers.length === 0) return [];

  const lines: string[] = [];

  for (const wrapper of resolvedOp.wrappers) {
    const wrapperParams = resolveWrapperParams(wrapper, ctx);
    lines.push('');
    emitWrapperMethod(lines, resolvedOp, wrapper, wrapperParams, ctx);
  }

  return lines;
}

function emitWrapperMethod(
  lines: string[],
  resolvedOp: ResolvedOperation,
  wrapper: ResolvedWrapper,
  _wrapperParams: ResolvedWrapperParam[],
  _ctx: EmitterContext,
): void {
  const op = resolvedOp.operation;
  const methodStem = csMethodName(wrapper.name);
  const method = appendAsyncSuffix(methodStem);
  const optionsClass = `${methodStem}Options`;
  const responseType = wrapper.responseModelName ? modelClassName(wrapper.responseModelName) : null;

  // XML doc
  lines.push(`        /// <summary>${formatWrapperDescription(wrapper.name)}.</summary>`);
  for (const p of sortPathParamsByTemplateOrder(op)) {
    const paramDesc = p.description ? escapeXml(p.description) : `The ${humanize(p.name)}.`;
    lines.push(`        /// <param name="${localName(p.name)}">${paramDesc}</param>`);
  }
  lines.push(`        /// <param name="options">Request options.</param>`);
  lines.push(`        /// <param name="requestOptions">Per-request configuration overrides.</param>`);
  lines.push(`        /// <param name="cancellationToken">Cancellation token.</param>`);
  if (responseType) {
    lines.push(`        /// <returns>The <see cref="${responseType}"/> result.</returns>`);
  }

  // Signature
  const sigParams: string[] = [];
  const argNames: string[] = [];
  for (const p of sortPathParamsByTemplateOrder(op)) {
    const name = localName(p.name);
    sigParams.push(`string ${name}`);
    argNames.push(name);
  }
  sigParams.push(`${optionsClass} options`);
  argNames.push('options');
  sigParams.push('RequestOptions? requestOptions = null');
  argNames.push('requestOptions');
  sigParams.push('CancellationToken cancellationToken = default');
  argNames.push('cancellationToken');

  const returnType = responseType ? `Task<${responseType}>` : 'Task';
  lines.push(`        public async ${returnType} ${method}(${sigParams.join(', ')})`);
  lines.push('        {');

  // Set defaults on options
  for (const [key, value] of Object.entries(wrapper.defaults)) {
    lines.push(`            options.${csFieldName(key)} = ${csLiteral(value)};`);
  }

  // Set inferred fields from client
  for (const field of wrapper.inferFromClient) {
    lines.push(`            options.${csFieldName(field)} = ${inferredFieldValue(field)};`);
  }

  // Build path
  let pathExpr: string;
  if (op.pathParams.length > 0) {
    let interpolated = op.path;
    for (const p of sortPathParamsByTemplateOrder(op)) {
      interpolated = interpolated.replace(`{${p.name}}`, `{Uri.EscapeDataString(${localName(p.name)})}`);
    }
    pathExpr = `$"${interpolated}"`;
  } else {
    pathExpr = `"${op.path}"`;
  }

  // Use the Service base-class helper so wrappers read as one-liners.
  const helper = httpMethodHelperName(op.httpMethod);
  if (responseType && helper === 'DeleteAsync') {
    // The hand-maintained Service has no generic DeleteAsync<T>, only a
    // DeleteAsync that discards the response. A DELETE wrapper that returns a
    // model builds the request itself, as resources.ts does.
    lines.push('            var request = new WorkOSRequest');
    lines.push('            {');
    lines.push('                Method = HttpMethod.Delete,');
    lines.push(`                Path = ${pathExpr},`);
    lines.push('                Options = options,');
    lines.push('                RequestOptions = requestOptions,');
    lines.push('            };');
    lines.push(`            return await this.Client.MakeAPIRequest<${responseType}>(request, cancellationToken);`);
  } else if (responseType) {
    lines.push(
      `            return await this.${helper}<${responseType}>(${pathExpr}, options, requestOptions, cancellationToken);`,
    );
  } else if (helper === 'DeleteAsync') {
    // A wrapper named DeleteAsync with one path parameter has the shape
    // (string, XOptions, RequestOptions?, CancellationToken), so this call
    // would bind to the wrapper itself instead of Service.DeleteAsync and
    // recurse. Only then may the call say `base.` — StyleCop SA1100 rejects
    // it wherever `this.` already resolves to the helper.
    const receiver = method === 'DeleteAsync' && op.pathParams.length + 1 === 2 ? 'base' : 'this';
    lines.push(`            await ${receiver}.${helper}(${pathExpr}, options, requestOptions, cancellationToken);`);
  } else {
    lines.push(`            await this.${helper}<object>(${pathExpr}, options, requestOptions, cancellationToken);`);
  }

  lines.push('        }');

  lines.push('');
  lines.push(`        /// <summary>Compatibility wrapper for <see cref="${method}"/>.</summary>`);
  lines.push(`        public Task${responseType ? `<${responseType}>` : ''} ${methodStem}(${sigParams.join(', ')})`);
  lines.push('        {');
  lines.push(`            return this.${method}(${argNames.join(', ')});`);
  lines.push('        }');
}

// NOTE: T26 (wrapper DRY) — the AuthenticateWith* wrappers share a small
// SendAuthenticateAsync helper at runtime to avoid 8x copies of the same
// MakeAPIRequest call. The helper itself lives in UserManagementService.cs as
// a hand-maintained method (it can't easily be expressed as a generic because
// the eight options classes don't share an interface). Keeping each generated
// wrapper's body short is the practical part of the DRY win.

/**
 * Generate wrapper options classes. Called from resources.ts options generation.
 */
export function generateWrapperOptionsClasses(resolvedOp: ResolvedOperation, ctx: EmitterContext): string[] {
  if (!resolvedOp.wrappers || resolvedOp.wrappers.length === 0) return [];

  const lines: string[] = [];

  for (const wrapper of resolvedOp.wrappers) {
    const wrapperParams = resolveWrapperParams(wrapper, ctx);
    const optionsClass = `${csMethodName(wrapper.name)}Options`;

    lines.push('');
    lines.push(`    public class ${optionsClass} : BaseOptions`);
    lines.push('    {');

    // Exposed params
    for (const { paramName, field, isOptional } of wrapperParams) {
      const csField = csFieldName(paramName);
      const csType = field ? resolveSimpleCsType(field.type, isOptional) : isOptional ? 'string?' : 'string';
      const needsDefault = !isOptional && !csType.endsWith('?') && !(field && isValueTypeRef(field.type));
      const initializer = needsDefault ? ' = default!;' : '';

      const isRequiredEnum = !isOptional && !!field && isEnumRef(field.type);
      lines.push(...emitXmlDoc(field?.description, '        '));
      lines.push(...emitJsonPropertyAttributes(paramName, { isRequiredEnum, csName: csField }));
      lines.push(`        public ${csType} ${csField} { get; set; }${initializer}`);
      lines.push('');
    }

    // Hidden fields (defaults + inferred)
    for (const key of Object.keys(wrapper.defaults)) {
      const csField = csFieldName(key);
      lines.push(...emitJsonPropertyAttributes(key, { csName: csField }));
      lines.push(`        internal string ${csField} { get; set; } = default!;`);
      lines.push('');
    }
    for (const key of wrapper.inferFromClient) {
      const csField = csFieldName(key);
      // Skip if already added as a default
      if (Object.keys(wrapper.defaults).includes(key)) continue;
      lines.push(...emitJsonPropertyAttributes(key, { csName: csField }));
      lines.push(`        internal string ${csField} { get; set; } = default!;`);
      lines.push('');
    }

    lines.push('    }');
  }

  return lines;
}

function resolveSimpleCsType(ref: any, isOptional: boolean): string {
  const base = mapTypeRef(ref);
  if (isOptional && !base.endsWith('?')) return `${base}?`;
  return base;
}
