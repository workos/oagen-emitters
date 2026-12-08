import type { Model, Field, EmitterContext, GeneratedFile } from '@workos/oagen';
import {
  typeName,
  fileName,
  propertyName,
  escapeReserved,
  moduleName,
  primeReservedTypeNames,
  toCamelCase,
} from './naming.js';
import { fieldSwiftType } from './type-map.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import { baselineConstructorParams, preserveConstructorOrder } from '../shared/baseline-constructor.js';

/**
 * Generate one Swift `Codable` struct file per IR model.
 *
 * Each struct gets: a doc comment, `public let` properties (camelCase), a
 * `public init` (required params first, optionals defaulted to `nil`), and a
 * `CodingKeys` enum mapping Swift properties to wire keys. A struct that the
 * api-surface baseline states the initializer of keeps that initializer's
 * parameter order (see `initializerParams`).
 *
 * Scoped (`--services`) runs leave out-of-scope model files untouched on disk.
 * Resources and tests are already scoped, so refreshing every model here would
 * hand a non-selected service's untouched test fixtures a model shape they
 * were never regenerated against.
 */
export function generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
  primeReservedTypeNames(ctx.spec);
  const module = moduleName(ctx);
  return models
    .filter((model) => isModelInScope(model.name, ctx))
    .map((model) => ({
      path: `Sources/${module}/Models/${fileName(model.name)}.swift`,
      content: renderModel(model, ctx),
    }));
}

/** Render a doc comment block from a description (each line prefixed `/// `). */
function docComment(description: string | undefined, indent: string): string {
  if (!description) return '';
  return description
    .trim()
    .split('\n')
    .map((line) => (line.trim() ? `${indent}/// ${line.trim()}` : `${indent}///`))
    .join('\n');
}

interface RenderedField {
  prop: string;
  type: string;
  optional: boolean;
  field: Field;
}

function renderedField(field: Field): RenderedField {
  const prop = propertyName(field.domainName ?? field.name);
  const type = fieldSwiftType(field.type, field.required);
  return { prop, type, optional: type.endsWith('?'), field };
}

/**
 * The fields of a model as Swift properties. Deduplicate by Swift property
 * name: flattening discriminated-union variants can repeat a field (same
 * property from multiple variants), which would emit duplicate
 * stored-property declarations and CodingKeys cases.
 */
function renderedFields(model: Model): RenderedField[] {
  const seenProps = new Set<string>();
  return model.fields.map(renderedField).filter((f) => {
    if (seenProps.has(f.prop)) return false;
    seenProps.add(f.prop);
    return true;
  });
}

/**
 * The parameters of the `public init` of a struct, in order: required first,
 * then optionals (`= nil`).
 *
 * Swift takes the labels of a call in declaration order. When the
 * api-surface baseline states the initializer of the struct, the parameters
 * that it has keep their order, and each newer parameter comes after them. A
 * call that compiles against the shipped struct then still compiles when the
 * schema moves a property or relaxes a required one. Swift accepts a
 * parameter without a default after a parameter with one.
 */
function initializerParams(fields: RenderedField[], structName: string, ctx: EmitterContext): RenderedField[] {
  const schemaOrder = [...fields].sort((a, b) => Number(a.optional) - Number(b.optional));
  return preserveConstructorOrder(schemaOrder, baselineConstructorParams(ctx, structName), {
    name: (f) => f.prop.replace(/`/g, ''),
    hasDefault: (f) => f.optional,
    defaultsLast: false,
  }).fields;
}

/**
 * The fields of a model in the order of the parameters of its `public init`.
 * A generated call passes its labels in this order.
 */
export function initializerFieldOrder(model: Model, ctx: EmitterContext): Field[] {
  return initializerParams(renderedFields(model), typeName(model.name), ctx).map((f) => f.field);
}

function renderModel(model: Model, ctx: EmitterContext): string {
  const name = typeName(model.name);
  const lines: string[] = [];
  lines.push('import Foundation');
  lines.push('');

  const doc = docComment(model.description, '');
  if (doc) lines.push(doc);

  const fields = renderedFields(model);

  if (fields.length === 0) {
    lines.push(`public struct ${name}: Codable, Sendable, Equatable {`);
    lines.push('    public init() {}');
    lines.push('}');
    return lines.join('\n');
  }

  lines.push(`public struct ${name}: Codable, Sendable, Equatable {`);

  // Properties (in spec order for deterministic, readable output).
  for (const f of fields) {
    const fdoc = docComment(f.field.description, '    ');
    if (fdoc) lines.push(fdoc);
    if (f.field.deprecated) {
      lines.push('    @available(*, deprecated)');
    }
    lines.push(`    public let ${f.prop}: ${f.type}`);
  }
  lines.push('');

  // Public memberwise initializer (see `initializerParams` for its order).
  const initParams = initializerParams(fields, name, ctx);
  lines.push('    public init(');
  const paramLines = initParams.map((f) => `        ${f.prop}: ${f.type}${f.optional ? ' = nil' : ''}`);
  lines.push(paramLines.join(',\n'));
  lines.push('    ) {');
  for (const f of fields) {
    lines.push(`        self.${f.prop} = ${f.prop}`);
  }
  lines.push('    }');

  // CodingKeys mapping Swift property -> wire key.
  lines.push('');
  lines.push('    private enum CodingKeys: String, CodingKey {');
  for (const f of fields) {
    const wire = f.field.name;
    const plain = toCamelCase(f.field.domainName ?? f.field.name);
    const caseId = escapeReserved(plain);
    if (plain === wire) {
      lines.push(`        case ${caseId}`);
    } else {
      lines.push(`        case ${caseId} = "${wire}"`);
    }
  }
  lines.push('    }');

  lines.push('}');
  return lines.join('\n');
}
