import type { Model, Field, TypeRef, EmitterContext, GeneratedFile } from '@workos/oagen';
import {
  typeName,
  fileName,
  propertyName,
  escapeReserved,
  moduleName,
  primeReservedTypeNames,
  toCamelCase,
} from './naming.js';
import { fieldSwiftType, mapTypeRef } from './type-map.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import { baselineConstructorParams, preserveConstructorOrder } from '../shared/baseline-constructor.js';
import { dedupedCatchAllField } from '../shared/model-utils.js';

/**
 * Generate one Swift `Codable` struct file per IR model.
 *
 * Each struct gets: a doc comment, `public let` properties (camelCase), a
 * `public init` (required params first, optionals defaulted to `nil`), and a
 * `CodingKeys` enum mapping Swift properties to wire keys. A struct that the
 * api-surface baseline states the initializer of keeps that initializer's
 * parameter order (see `initializerParams`).
 *
 * A model with a catch-all `additionalProperties` map also gets a hand-rolled
 * `init(from:)` and `encode(to:)`: the map has no wire key of its own, so the
 * synthesized conformance cannot read or write it (see `renderCatchAllCoding`).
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

  // The catch-all `additionalProperties` map (oagen pushes it last) is no wire
  // key: it holds every entry no named field claims. It stays a stored
  // property and an initializer parameter, but it has no `CodingKeys` case.
  const catchAllIr = dedupedCatchAllField(model, (f) => propertyName(f.domainName ?? f.name));
  const catchAll = fields.find((f) => f.field === catchAllIr);
  const named = fields.filter((f) => f !== catchAll);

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

  // CodingKeys mapping Swift property -> wire key. A model that is only a
  // catch-all map has no named key to declare.
  if (named.length > 0) {
    lines.push('');
    lines.push('    private enum CodingKeys: String, CodingKey {');
    for (const f of named) {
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
  }

  if (catchAll) lines.push(...renderCatchAllCoding(named, catchAll));

  lines.push('}');
  return lines.join('\n');
}

/** The `CodingKeys` case of a named field, escaped when it is a reserved word. */
function codingKeyCase(f: RenderedField): string {
  return escapeReserved(toCamelCase(f.field.domainName ?? f.field.name));
}

/**
 * The `init(from:)` and `encode(to:)` of a model with a catch-all map.
 *
 * The named fields decode and encode through `CodingKeys` as the synthesized
 * conformance does: `decode`/`encode` for a required field,
 * `decodeIfPresent`/`encodeIfPresent` for an optional one. The catch-all then
 * takes every key that `CodingKeys` does not declare, each value decoded as the
 * map's value type, through the runtime's `DynamicCodingKey`
 * (`Internal/RequestBody.swift`). `encode(to:)` writes the entries into the
 * same top-level object as the named fields.
 *
 * An entry never takes a key that `CodingKeys` declares, in either direction.
 * On the way out the order of the writes cannot give that: `encodeIfPresent`
 * writes nothing for a named value of `nil`, so an entry under the key of that
 * field would stay, and the next decode would read it as the named field. So
 * `encode(to:)` skips such an entry.
 *
 * Property reads use `self.` and the local names are fixed, so a property named
 * `container` or `entries` cannot shadow them.
 */
function renderCatchAllCoding(named: RenderedField[], catchAll: RenderedField): string[] {
  const valueType = mapTypeRef((catchAll.field.type as { valueType: TypeRef }).valueType);
  const docName = toCamelCase(catchAll.field.domainName ?? catchAll.field.name);
  const hasNamed = named.length > 0;
  const unclaimed = hasNamed ? ' where CodingKeys(stringValue: key.stringValue) == nil' : '';
  const unclaimedEntry = hasNamed ? ' where CodingKeys(stringValue: key) == nil' : '';
  const lines: string[] = [];

  lines.push('');
  if (hasNamed) {
    lines.push('    /// Decodes the named fields, then every other key as an entry of');
    lines.push(`    /// \`${docName}\`.`);
  } else {
    lines.push(`    /// Decodes every key as an entry of \`${docName}\`.`);
  }
  lines.push('    public init(from decoder: Decoder) throws {');
  if (hasNamed) {
    lines.push('        let container = try decoder.container(keyedBy: CodingKeys.self)');
    for (const f of named) {
      const key = `.${codingKeyCase(f)}`;
      lines.push(
        f.optional
          ? `        self.${f.prop} = try container.decodeIfPresent(${f.type.slice(0, -1)}.self, forKey: ${key})`
          : `        self.${f.prop} = try container.decode(${f.type}.self, forKey: ${key})`,
      );
    }
  }
  lines.push('        let entryContainer = try decoder.container(keyedBy: DynamicCodingKey.self)');
  lines.push(`        var entries: [String: ${valueType}] = [:]`);
  lines.push(`        for key in entryContainer.allKeys${unclaimed} {`);
  lines.push(`            entries[key.stringValue] = try entryContainer.decode(${valueType}.self, forKey: key)`);
  lines.push('        }');
  lines.push(`        self.${catchAll.prop} = entries`);
  lines.push('    }');

  lines.push('');
  if (hasNamed) {
    lines.push(`    /// Encodes the entries of \`${docName}\` at the top level, then the`);
    lines.push('    /// named fields. An entry never takes the key of a named field.');
  } else {
    lines.push(`    /// Encodes the entries of \`${docName}\` at the top level.`);
  }
  lines.push('    public func encode(to encoder: Encoder) throws {');
  lines.push('        var entryContainer = encoder.container(keyedBy: DynamicCodingKey.self)');
  lines.push(
    `        for (key, value) in self.${catchAll.prop}${catchAll.optional ? ' ?? [:]' : ''}${unclaimedEntry} {`,
  );
  lines.push('            try entryContainer.encode(value, forKey: DynamicCodingKey(stringValue: key))');
  lines.push('        }');
  if (hasNamed) {
    lines.push('        var container = encoder.container(keyedBy: CodingKeys.self)');
    for (const f of named) {
      const method = f.optional ? 'encodeIfPresent' : 'encode';
      lines.push(`        try container.${method}(self.${f.prop}, forKey: .${codingKeyCase(f)})`);
    }
  }
  lines.push('    }');
  return lines;
}
