import { describe, it, expect } from 'vitest';
import type { ApiSpec, EmitterContext, Field, Model, Operation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/go/models.js';
import { generateResources } from '../../src/go/resources.js';
import { optionalJsonTag } from '../../src/go/strings.js';

/**
 * An optional slice or map must leave the request when it is nil and stay in
 * it when it is empty: `allowed_auth_methods: []` allows no method, an absent
 * field takes the API defaults. `omitempty` drops both, `omitzero` drops only
 * nil. Every other optional field keeps `omitempty`.
 */

const str: TypeRef = { kind: 'primitive', type: 'string' };
const strList: TypeRef = { kind: 'array', items: str };
const strMap: TypeRef = { kind: 'map', valueType: str };

const fields: Field[] = [
  { name: 'name', type: str, required: true },
  { name: 'tags', type: strList, required: true },
  { name: 'description', type: str, required: false },
  { name: 'allowed_auth_methods', type: strList, required: false },
  { name: 'metadata', type: strMap, required: false },
  { name: 'scopes', type: { kind: 'nullable', inner: strList }, required: false },
  { name: 'owner', type: { kind: 'model', name: 'BlueprintOwner' }, required: false },
];

const models: Model[] = [
  // The request body becomes a params struct in the service file.
  { name: 'CreateBlueprintRequest', fields },
  // A model with the same fields becomes a struct in models.go.
  { name: 'Blueprint', fields },
  { name: 'BlueprintOwner', fields: [{ name: 'id', type: str, required: true }] },
];

const createBlueprint: Operation = {
  name: 'createBlueprint',
  httpMethod: 'post',
  path: '/blueprints',
  pathParams: [],
  queryParams: [],
  headerParams: [],
  requestBody: { kind: 'model', name: 'CreateBlueprintRequest' },
  response: { kind: 'model', name: 'Blueprint' },
  errors: [],
  injectIdempotencyKey: false,
};

const listBlueprints: Operation = {
  name: 'listBlueprints',
  httpMethod: 'get',
  path: '/blueprints',
  pathParams: [],
  queryParams: [{ name: 'statuses', type: strList, required: false }],
  headerParams: [],
  response: { kind: 'model', name: 'Blueprint' },
  errors: [],
  injectIdempotencyKey: false,
};

const services: Service[] = [{ name: 'Blueprints', operations: [createBlueprint, listBlueprints] }];

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services,
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};

const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

/** The declaration of one struct, from `type Name struct {` to its closing brace. */
function structOf(content: string, name: string): string {
  const start = content.indexOf(`type ${name} struct {`);
  expect(start, `struct ${name} is generated`).toBeGreaterThanOrEqual(0);
  return content.slice(start, content.indexOf('\n}', start) + 2);
}

describe('go/optional slices and maps', () => {
  it('picks omitzero for a slice or a map and omitempty for every other type', () => {
    expect(optionalJsonTag('tags', '[]string')).toBe('tags,omitzero');
    expect(optionalJsonTag('tags', '[]*Tag')).toBe('tags,omitzero');
    expect(optionalJsonTag('metadata', 'map[string]string')).toBe('metadata,omitzero');
    expect(optionalJsonTag('name', '*string')).toBe('name,omitempty');
    expect(optionalJsonTag('owner', '*BlueprintOwner')).toBe('owner,omitempty');
    expect(optionalJsonTag('client_id', 'string')).toBe('client_id,omitempty');
  });

  it('tags an optional slice or map of a model with omitzero', () => {
    const struct = structOf(generateModels(models, ctx)[0].content, 'Blueprint');

    expect(struct).toContain('\tAllowedAuthMethods []string `json:"allowed_auth_methods,omitzero"`\n');
    expect(struct).toContain('\tMetadata map[string]string `json:"metadata,omitzero"`\n');
    // A nullable slice is still a slice: nil is absent, empty is `[]`.
    expect(struct).toContain('\tScopes []string `json:"scopes,omitzero"`\n');
    // Every other optional field is a pointer and keeps omitempty.
    expect(struct).toContain('\tDescription *string `json:"description,omitempty"`\n');
    expect(struct).toContain('\tOwner *BlueprintOwner `json:"owner,omitempty"`\n');
    // A required field has no option, whatever its type.
    expect(struct).toContain('\tName string `json:"name"`\n');
    expect(struct).toContain('\tTags []string `json:"tags"`\n');
    expect(struct).not.toMatch(/(\[\]|map\[)[^`\n]*`json:"[^"]*,omitempty"/);
  });

  it('tags an optional slice or map of a request body with omitzero', () => {
    const struct = structOf(generateResources(services, ctx)[0].content, 'BlueprintsCreateParams');

    expect(struct).toContain('\tAllowedAuthMethods []string `json:"allowed_auth_methods,omitzero" url:"-"`\n');
    expect(struct).toContain('\tMetadata map[string]string `json:"metadata,omitzero" url:"-"`\n');
    expect(struct).toContain('\tScopes []string `json:"scopes,omitzero" url:"-"`\n');
    expect(struct).toContain('\tDescription *string `json:"description,omitempty" url:"-"`\n');
    expect(struct).toContain('\tOwner *BlueprintOwner `json:"owner,omitempty" url:"-"`\n');
    expect(struct).toContain('\tName string `json:"name" url:"-"`\n');
    expect(struct).toContain('\tTags []string `json:"tags" url:"-"`\n');
    expect(struct).not.toMatch(/(\[\]|map\[)[^`\n]*`json:"[^"]*,omitempty"/);
  });

  it('tags an optional slice or map of a hidden-params body with omitzero', () => {
    // A default hides a field, so the method marshals a private body struct.
    const hiddenCtx: EmitterContext = {
      ...ctx,
      resolvedOperations: [
        {
          operation: createBlueprint,
          service: services[0],
          methodName: 'create_blueprint',
          mountOn: 'Blueprints',
          defaults: { name: 'default' },
        } as never,
      ],
    };
    const content = generateResources([{ name: 'Blueprints', operations: [createBlueprint] }], hiddenCtx)[0].content;
    const struct = structOf(content, 'createBody');

    expect(struct).toContain('\tAllowedAuthMethods []string `json:"allowed_auth_methods,omitzero"`\n');
    expect(struct).toContain('\tMetadata map[string]string `json:"metadata,omitzero"`\n');
    expect(struct).toContain('\tScopes []string `json:"scopes,omitzero"`\n');
    expect(struct).toContain('\tDescription *string `json:"description,omitempty"`\n');
    expect(struct).toContain('\tTags []string `json:"tags"`\n');
    expect(struct).not.toMatch(/(\[\]|map\[)[^`\n]*`json:"[^"]*,omitempty"/);
    // The caller's slice reaches the body struct as it is: nil stays nil.
    expect(content).toContain('\tbody.AllowedAuthMethods = params.AllowedAuthMethods\n');
  });

  it('tags an optional slice of a wrapper with omitzero', () => {
    const wrapperCtx: EmitterContext = {
      ...ctx,
      resolvedOperations: [
        {
          operation: createBlueprint,
          service: services[0],
          methodName: 'create_blueprint',
          mountOn: 'Blueprints',
          wrappers: [
            {
              name: 'create_blueprint_with_methods',
              targetVariant: 'CreateBlueprintRequest',
              defaults: { name: 'default' },
              inferFromClient: ['client_id'],
              exposedParams: ['tags', 'allowed_auth_methods', 'description'],
              optionalParams: [],
              responseModelName: 'Blueprint',
            },
          ],
        } as never,
      ],
    };
    const content = generateResources([{ name: 'Blueprints', operations: [createBlueprint] }], wrapperCtx)[0].content;

    for (const name of ['BlueprintsCreateBlueprintWithMethodsParams', 'createBlueprintWithMethodsBody']) {
      const struct = structOf(content, name);
      expect(struct).toContain('\tAllowedAuthMethods []string `json:"allowed_auth_methods,omitzero"`\n');
      expect(struct).toContain('\tDescription *string `json:"description,omitempty"`\n');
      expect(struct).toContain('\tTags []string `json:"tags"`\n');
    }
    // A field read from the client is a plain string and keeps omitempty.
    expect(structOf(content, 'createBlueprintWithMethodsBody')).toContain(
      '\tClientID string `json:"client_id,omitempty"`\n',
    );
  });

  it('leaves the query tag of an optional slice as it is', () => {
    // go-querystring skips an empty slice with or without the option, and a
    // query string of repeated keys cannot express an empty list.
    const struct = structOf(generateResources(services, ctx)[0].content, 'BlueprintsListParams');

    expect(struct).toContain('\tStatuses []string `url:"statuses,omitempty" json:"-"`\n');
    expect(struct).not.toContain('omitzero');
  });
});
