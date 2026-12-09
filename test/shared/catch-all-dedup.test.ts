import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, GeneratedFile, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { CATCH_ALL_FIELD_DESCRIPTION, catchAllHashMark } from '../../src/shared/model-utils.js';
import { generateModels as generateGoModels } from '../../src/go/models.js';
import { generateModels as generateKotlinModels } from '../../src/kotlin/models.js';
import { generateModels as generateDotnetModels } from '../../src/dotnet/models.js';
import { generateModels as generateNodeModels } from '../../src/node/models.js';
import { generateModels as generatePythonModels } from '../../src/python/models.js';
import { generateModels as generateRubyModels } from '../../src/ruby/models.js';

/**
 * Six emitters give one type to models of the same shape: the same field
 * names, types and `required` values. A property that the document names
 * `additionalProperties` and the catch-all field of the `additionalProperties`
 * keyword are equal in these three, and their wire shapes are different:
 *
 *   VaultLabels  {"id": "...", "additionalProperties": {"a": "b"}}
 *   VaultKeys    {"id": "...", "a": "b"}
 *
 * With one type for the two, one model reads and writes the wire shape of the
 * other. Each of the two thus keeps its own type.
 */

const str: TypeRef = { kind: 'primitive', type: 'string' };
const id: Model['fields'][number] = { name: 'id', type: str, required: true };
const declaredMap: Model['fields'][number] = {
  name: 'additionalProperties',
  type: { kind: 'map', valueType: str },
  required: false,
  description: 'The labels of the vault.',
};
const catchAll: Model['fields'][number] = {
  name: 'additionalProperties',
  type: { kind: 'map', valueType: str },
  required: false,
  description: CATCH_ALL_FIELD_DESCRIPTION,
};

// A property with the name `additionalProperties`.
const labels: Model = { name: 'VaultLabels', fields: [id, declaredMap] };
// The `additionalProperties` keyword.
const keys: Model = { name: 'VaultKeys', fields: [id, catchAll] };
// The keyword again, in a second schema with the same properties.
const secrets: Model = { name: 'VaultSecrets', fields: [id, { ...catchAll }] };

function contextFor(models: Model[]): EmitterContext {
  const services: Service[] = [
    {
      name: 'Vault',
      operations: models.map((model) => ({
        name: `get${model.name}`,
        httpMethod: 'get' as const,
        path: `/vault/${model.name.toLowerCase()}`,
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model' as const, name: model.name },
        errors: [],
        injectIdempotencyKey: false,
      })),
    },
  ];
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec };
}

interface Emitter {
  generate: (models: Model[], ctx: EmitterContext) => GeneratedFile[];
  /** The text that starts the definition of the type `name`, not an alias of it. */
  definition: (name: string) => RegExp;
}

const emitters: Record<string, Emitter> = {
  go: { generate: generateGoModels, definition: (name) => new RegExp(`^type ${name} struct \\{$`, 'm') },
  kotlin: { generate: generateKotlinModels, definition: (name) => new RegExp(`^data class ${name}\\($`, 'm') },
  dotnet: { generate: generateDotnetModels, definition: (name) => new RegExp(`^ *public class ${name}$`, 'm') },
  node: { generate: generateNodeModels, definition: (name) => new RegExp(`^export interface ${name} \\{$`, 'm') },
  python: { generate: generatePythonModels, definition: (name) => new RegExp(`^class ${name}:$`, 'm') },
  ruby: { generate: generateRubyModels, definition: (name) => new RegExp(`^ *class ${name} < `, 'm') },
};

/** The names of `models` that the generated files define as a type of their own. */
function definedTypes(emitter: Emitter, models: Model[]): string[] {
  const source = emitter
    .generate(models, contextFor(models))
    .map((file) => file.content)
    .join('\n');
  return models.map((model) => model.name).filter((name) => emitter.definition(name).test(source));
}

describe.each(Object.keys(emitters))('%s: a map property and a catch-all with the same fields', (language) => {
  const emitter = emitters[language];

  it('gives each model its own type, with the property first', () => {
    expect(definedTypes(emitter, [labels, keys])).toEqual(['VaultLabels', 'VaultKeys']);
  });

  it('gives each model its own type, with the catch-all first', () => {
    expect(definedTypes(emitter, [keys, labels])).toEqual(['VaultKeys', 'VaultLabels']);
  });

  it('still gives one type to two models that have the catch-all', () => {
    expect(definedTypes(emitter, [keys, secrets])).toHaveLength(1);
  });

  it('still gives one type to two models that have the property', () => {
    const moreLabels: Model = { name: 'VaultTags', fields: [id, { ...declaredMap }] };
    expect(definedTypes(emitter, [labels, moreLabels])).toHaveLength(1);
  });
});

describe('catchAllHashMark', () => {
  it('marks the catch-all field only', () => {
    const mark = catchAllHashMark(keys);
    expect(keys.fields.map(mark)).toEqual(['', ':catch-all']);
  });

  it('does not mark a property with the name additionalProperties', () => {
    const mark = catchAllHashMark(labels);
    expect(labels.fields.map(mark)).toEqual(['', '']);
  });

  it('marks the catch-all and not the property in a model that has the two', () => {
    const both: Model = { name: 'VaultBoth', fields: [id, declaredMap, catchAll] };
    expect(both.fields.map(catchAllHashMark(both))).toEqual(['', '', ':catch-all']);
  });
});
