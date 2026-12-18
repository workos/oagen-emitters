import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ApiSpec, EmitterContext, Field, Model, Operation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels, generateSerializers } from '../../src/node/models.js';
import { buildLiveSurface, emptyLiveSurface, setActiveLiveSurface } from '../../src/node/live-surface.js';
import { generateModelFixture } from '../../src/node/fixtures.js';
import { generateTests } from '../../src/node/tests.js';

// oagen's `extractModel` pushes the `additionalProperties` map last: alone for
// a component that declares no properties, beside them otherwise. It names no
// wire key: on the wire its entries are every key no named field claims.
const catchAll = (valueType: TypeRef): Field => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: 'Additional properties not captured by named fields',
});
const str: TypeRef = { kind: 'primitive', type: 'string' };

const vaultKey: Model = {
  name: 'VaultKey',
  fields: [
    { name: 'id', type: str, required: true },
    {
      name: 'created_at',
      type: { kind: 'primitive', type: 'string', format: 'date-time' },
      required: true,
      example: '2024-06-15T10:30:00.000Z',
    },
  ],
};
const keyMap: Model = {
  name: 'VaultKeyMetadataResponse',
  description: 'The keys found for the key context, keyed by key ID.',
  fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
};
const mixed: Model = {
  name: 'VaultLabels',
  fields: [
    { name: 'name', type: str, required: true },
    { name: 'display_label', type: str, required: false },
    catchAll(str),
  ],
};
// A named field claims `key`, and the map's values are nullable models.
const claimed: Model = {
  name: 'VaultKeysByName',
  fields: [
    { name: 'key', type: str, required: true },
    catchAll({ kind: 'nullable', inner: { kind: 'model', name: 'VaultKey' } }),
  ],
};
const tags: Model = { name: 'VaultTags', fields: [catchAll(str)] };
const models = [vaultKey, keyMap, mixed, claimed, tags];

const op = (name: string, opPath: string, model: string, overrides: Partial<Operation> = {}): Operation => ({
  name,
  httpMethod: 'post',
  path: opPath,
  pathParams: [],
  queryParams: [],
  headerParams: [],
  requestBody: { kind: 'model', name: model },
  response: { kind: 'model', name: model },
  errors: [],
  injectIdempotencyKey: false,
  ...overrides,
});
const services: Service[] = [
  {
    name: 'Vault',
    operations: [
      op('createKey', '/vault/v1/keys', 'VaultKey'),
      // A response-only model: it gets no `serialize` half.
      op('keyMetadata', '/vault/v1/keys/metadata', 'VaultKeyMetadataResponse', {
        httpMethod: 'put',
        requestBody: undefined,
      }),
      op('updateLabels', '/vault/v1/labels', 'VaultLabels'),
      op('keysByName', '/vault/v1/keys_by_name', 'VaultKeysByName'),
      op('updateTags', '/vault/v1/tags', 'VaultTags'),
    ],
  },
];
const spec: ApiSpec = {
  name: 'WorkOS',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services,
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

const fileContent = (files: { path: string; content: string }[], filePath: string): string => {
  const file = files.find((f) => f.path === filePath);
  if (!file) throw new Error(`missing generated file: ${filePath}`);
  return file.content;
};

describe('node/models: catch-all map field', () => {
  const interfaces = generateModels(models, ctx);
  const interfaceFile = (name: string) => fileContent(interfaces, `src/vault/interfaces/${name}.interface.ts`);

  it('keeps the domain member and types a map-only wire interface by its entries', () => {
    const ts = interfaceFile('vault-key-metadata-response');
    expect(ts).toContain(
      [
        'export interface VaultKeyMetadataResponse {',
        '  /** Additional properties not captured by named fields */',
        '  additionalProperties?: Record<string, VaultKey>;',
        '}',
      ].join('\n'),
    );
    expect(ts).toContain(
      ['export interface VaultKeyMetadataResponseWire {', '  [key: string]: VaultKeyResponse;', '}'].join('\n'),
    );
    // The catch-all is no wire key.
    expect(ts).not.toContain('additional_properties');
  });

  it('gives a wire interface with named fields an open index signature beside them', () => {
    const ts = interfaceFile('vault-labels');
    expect(ts).toContain('  additionalProperties?: Record<string, string>;\n');
    expect(ts).toContain(
      [
        'export interface VaultLabelsResponse {',
        '  name: string;',
        '  display_label?: string;',
        '  [key: string]: unknown;',
        '}',
      ].join('\n'),
    );
    expect(ts).not.toContain('additional_properties');
  });

  it('imports only the nested names the interfaces still use', () => {
    // The wire interface of `VaultKeysByName` no longer names `VaultKeyResponse`.
    const ts = interfaceFile('vault-keys-by-name');
    expect(ts).toContain("import type { VaultKey } from './vault-key.interface';");
    expect(ts).toContain('  additionalProperties?: Record<string, VaultKey | null>;\n');
    expect(ts).toContain('  [key: string]: unknown;\n');
  });
});

describe('node/serializers: catch-all map field', () => {
  const serializers = generateSerializers(models, ctx);
  const serializerFile = (name: string) => fileContent(serializers, `src/vault/serializers/${name}.serializer.ts`);

  it('deserializes every key of a map-only model into the map, each value through its deserializer', () => {
    const ts = serializerFile('vault-key-metadata-response');
    expect(ts).toContain("import { deserializeVaultKey } from './vault-key.serializer';");
    expect(ts).toContain(
      [
        '): VaultKeyMetadataResponse => ({',
        '  additionalProperties: Object.fromEntries(Object.entries(response).map(([key, value]) => [key, deserializeVaultKey(value)] as const)),',
        '});',
      ].join('\n'),
    );
    // A response-only model has no serialize half, and no wire key stands for the map.
    expect(ts).not.toContain('export const serializeVaultKeyMetadataResponse');
    expect(ts).not.toContain('additional_properties');
  });

  it('keeps the named fields out of the map and spreads the entries ahead of them', () => {
    const ts = serializerFile('vault-labels');
    expect(ts).toContain("const vaultLabelsNamedKeys = new Set<string>(['name', 'display_label']);");
    expect(ts).toContain(
      [
        '): VaultLabels => ({',
        '  name: response.name,',
        '  displayLabel: response.display_label,',
        '  additionalProperties: Object.fromEntries((Object.entries(response) as [string, any][]).filter(([key]) => !vaultLabelsNamedKeys.has(key))),',
        '});',
      ].join('\n'),
    );
    // The entries come first, so a named field written after them wins its own key.
    expect(ts).toContain(
      [
        '): VaultLabelsResponse => ({',
        '  ...model.additionalProperties,',
        '  name: model.name,',
        '  display_label: model.displayLabel,',
        '});',
      ].join('\n'),
    );
    expect(ts).not.toContain('additional_properties');
  });

  it('converts nullable model values both ways beside a named field', () => {
    const ts = serializerFile('vault-keys-by-name');
    expect(ts).toContain("import { deserializeVaultKey, serializeVaultKey } from './vault-key.serializer';");
    expect(ts).toContain("const vaultKeysByNameNamedKeys = new Set<string>(['key']);");
    expect(ts).toContain(
      '  additionalProperties: Object.fromEntries((Object.entries(response) as [string, any][]).filter(([key]) => !vaultKeysByNameNamedKeys.has(key)).map(([key, value]) => [key, value != null ? deserializeVaultKey(value) : null] as const)),',
    );
    expect(ts).toContain(
      '  ...Object.fromEntries(Object.entries(model.additionalProperties ?? {}).map(([key, value]) => [key, value != null ? serializeVaultKey(value) : null] as const)),\n  key: model.key,',
    );
  });

  it('copies the entries of a map-only model whose values need no conversion', () => {
    const ts = serializerFile('vault-tags');
    expect(ts).toContain('): VaultTags => ({\n  additionalProperties: { ...response },\n});');
    expect(ts).toContain('): VaultTagsResponse => ({\n  ...model.additionalProperties,\n});');
    expect(ts).not.toContain('NamedKeys');
  });

  it('keeps a real property of the same name as a wire key and drops the catch-all it shadows', () => {
    // A spec can declare a property named `additional_properties` beside the keyword.
    const shadowed: Model = {
      name: 'Shadowed',
      fields: [{ name: 'additional_properties', type: { kind: 'map', valueType: str }, required: true }, catchAll(str)],
    };
    const shadowedSpec: ApiSpec = {
      ...spec,
      models: [shadowed],
      services: [{ name: 'Vault', operations: [op('shadow', '/vault/v1/shadow', 'Shadowed')] }],
    };
    const shadowedCtx: EmitterContext = { ...ctx, spec: shadowedSpec };
    const iface = fileContent(generateModels([shadowed], shadowedCtx), 'src/vault/interfaces/shadowed.interface.ts');
    expect(iface).toContain('  additional_properties: Record<string, string>;\n');
    expect(iface).not.toContain('[key: string]');
    const ts = fileContent(
      generateSerializers([shadowed], shadowedCtx),
      'src/vault/serializers/shadowed.serializer.ts',
    );
    expect(ts).toContain('  additionalProperties: response.additional_properties,\n');
    expect(ts).toContain('  additional_properties: model.additionalProperties,\n');
    expect(ts).not.toContain('Object.fromEntries');
    expect(ts).not.toContain('NamedKeys');
    expect(generateModelFixture(shadowed, new Map([['Shadowed', shadowed]]), new Map())).toEqual({
      additional_properties: { key: 'test_value' },
    });
  });

  it('leaves a model with no catch-all as it was', () => {
    const ts = serializerFile('vault-key');
    expect(ts).not.toContain('Object.fromEntries');
    expect(ts).not.toContain('NamedKeys');
  });
});

describe('node/fixtures: catch-all map field', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const enumMap = new Map();

  it('writes the sample entry of a map-only model at the top level, never under additional_properties', () => {
    const fixture = generateModelFixture(keyMap, modelMap, enumMap);
    expect(Object.keys(fixture)).toEqual(['key']);
    expect(fixture.key).toEqual(generateModelFixture(vaultKey, modelMap, enumMap));
  });

  it('spreads the entry beside the named fields, under a key no named wire key claims', () => {
    expect(generateModelFixture(mixed, modelMap, enumMap)).toEqual({
      name: 'Test',
      display_label: 'test_display_label',
      key: 'test_value',
    });
    expect(Object.keys(generateModelFixture(claimed, modelMap, enumMap))).toEqual(['key', 'extra_key']);

    // The wire key of a camelCase field is its snake_case form.
    const camel: Model = {
      name: 'Camel',
      fields: [
        { name: 'key', type: str, required: true },
        { name: 'extraKey', type: str, required: true },
        catchAll(str),
      ],
    };
    expect(Object.keys(generateModelFixture(camel, new Map([['Camel', camel]]), enumMap))).toEqual([
      'key',
      'extra_key',
      'extra_key_2',
    ]);
  });
});

describe('node/tests: catch-all map field', () => {
  it('asserts the fixture entry is the one entry of the map of the returned model', () => {
    const files = generateTests(spec, ctx);
    expect(JSON.parse(fileContent(files, 'src/vault/fixtures/vault-key-metadata-response.json'))).toEqual({
      key: { id: '01234', created_at: '2024-06-15T10:30:00.000Z' },
    });

    const suite = fileContent(files, 'src/vault/vault.spec.ts');
    // Model values: the entry is there, and it went through `deserializeVaultKey`.
    expect(suite).toContain(
      [
        "      expect(Object.keys(result.additionalProperties ?? {})).toEqual(['key']);",
        "      expect(result.additionalProperties?.key.id).toBe('01234');",
        "      expect(result.additionalProperties?.key.createdAt.toISOString()).toBe('2024-06-15T10:30:00.000Z');",
      ].join('\n'),
    );
    // Scalar values: the map is compared whole, beside the named fields.
    expect(suite).toContain(
      [
        "      expect(result.name).toBe('Test');",
        "      expect(result.additionalProperties).toEqual({ key: 'test_value' });",
      ].join('\n'),
    );
    // A named field claims `key`, so the entry sits under `extra_key`.
    expect(suite).toContain("      expect(Object.keys(result.additionalProperties ?? {})).toEqual(['extra_key']);");
    expect(suite).toContain("      expect(result.additionalProperties?.extra_key.id).toBe('01234');");
  });

  it('checks the map against the keys of the fixture in the serializer tests', () => {
    // The serializer tests cover a model whose fixture is already on disk.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-catch-all-'));
    try {
      const fixtures = path.join(root, 'src', 'vault', 'fixtures');
      fs.mkdirSync(fixtures, { recursive: true });
      for (const name of ['vault-key-metadata-response', 'vault-labels']) {
        fs.writeFileSync(path.join(fixtures, `${name}.json`), '{}');
      }
      const suite = fileContent(generateTests(spec, { ...ctx, outputDir: root }), 'src/vault/serializers.spec.ts');
      expect(suite).toContain(
        [
          '    const deserialized = deserializeVaultKeyMetadataResponse(fixture);',
          '    expect(deserialized).toBeDefined();',
          '    expect(Object.keys(deserialized.additionalProperties ?? {})).toEqual(Object.keys(fixture));',
        ].join('\n'),
      );
      expect(suite).toContain(
        [
          '    const deserialized = deserializeVaultLabels(fixture);',
          '    expect(deserialized.name).toEqual(fixture.name);',
          "    expect(Object.keys(deserialized.additionalProperties ?? {})).toEqual(Object.keys(fixture).filter((key) => !['name', 'display_label'].includes(key)));",
        ].join('\n'),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('node/serializers: catch-all values whose legacy serializer file this run replaces', () => {
  // workos-node shipped a hand-written `vault/serializers/vault-key.serializer.ts`
  // (data-key helpers) at the path the generated `deserializeVaultKey` goes to.
  // See `nested-deserializer-legacy-file.test.ts` for the rule itself.
  it('converts the entries through the deserializer the regenerated file exports', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-catch-all-legacy-'));
    try {
      const dir = path.join(root, 'src', 'vault', 'serializers');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'workos.ts'), '// @oagen-ignore-file\nexport class WorkOS {}\n');
      fs.writeFileSync(path.join(dir, 'vault-key.serializer.ts'), 'export const legacyDataKeyHelper = 1;\n');
      setActiveLiveSurface(buildLiveSurface(root));
      const files = generateSerializers(models, {
        ...ctx,
        outputDir: root,
        emitterOptions: { ownedServices: ['Vault'] },
      } as EmitterContext);
      const ts = fileContent(files, 'src/vault/serializers/vault-key-metadata-response.serializer.ts');
      expect(ts).toContain("import { deserializeVaultKey } from './vault-key.serializer';");
      expect(ts).toContain('[key, deserializeVaultKey(value)] as const');
      expect(ts).not.toContain('additionalProperties: { ...response }');
    } finally {
      setActiveLiveSurface(emptyLiveSurface());
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('node/serializers: an entry never reaches the wire under the key of a named field', () => {
  // These tests run the generated serializers. They are the proof that the
  // object literal needs no filter: each named field is an explicit key after
  // the spread of the entries, also when its value is `undefined`, so it hides
  // an entry of the same key, and `JSON.stringify` then leaves the key out.
  type Serializers = Record<string, (value: any) => any>;

  async function loadSerializers(name: string): Promise<{ module: Serializers; cleanup: () => void }> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-catch-all-run-'));
    for (const file of generateSerializers(models, ctx)) {
      const target = path.join(root, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content);
    }
    const module = (await import(
      path.join(root, 'src', 'vault', 'serializers', `${name}.serializer.ts`)
    )) as Serializers;
    return { module, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  // What the HTTP client sends: `JSON.stringify` of the serialized object.
  const onTheWire = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value));

  it('keeps the entry out when the named value is set and when it is absent', async () => {
    const { module, cleanup } = await loadSerializers('vault-labels');
    try {
      const { serializeVaultLabels, deserializeVaultLabels } = module;

      // The named value is set: it holds its key.
      const set = { name: 'n', displayLabel: 'd', additionalProperties: { display_label: 'entry', name: 'entry' } };
      expect(onTheWire(serializeVaultLabels(set))).toEqual({ name: 'n', display_label: 'd' });

      // The named value is absent: the key is not written at all.
      const absent = { name: 'n', additionalProperties: { display_label: 'entry', team: 'core' } };
      const wire = onTheWire(serializeVaultLabels(absent));
      expect(wire).toEqual({ name: 'n', team: 'core' });

      // So the entry cannot read back into the named member.
      const back = deserializeVaultLabels(wire);
      expect(back.displayLabel).toBeUndefined();
      expect(back.additionalProperties).toEqual({ team: 'core' });
    } finally {
      cleanup();
    }
  });

  it('still writes a normal entry, and the round trip gives back an equal value', async () => {
    const { module, cleanup } = await loadSerializers('vault-labels');
    try {
      const { serializeVaultLabels, deserializeVaultLabels } = module;
      const value = { name: 'n', displayLabel: 'd', additionalProperties: { team: 'core', env: 'prod' } };
      const wire = onTheWire(serializeVaultLabels(value));
      expect(wire).toEqual({ name: 'n', display_label: 'd', team: 'core', env: 'prod' });
      expect(deserializeVaultLabels(wire)).toEqual(value);
    } finally {
      cleanup();
    }
  });

  it('holds for entries that go through a nested serializer', async () => {
    const { module, cleanup } = await loadSerializers('vault-keys-by-name');
    try {
      const { serializeVaultKeysByName, deserializeVaultKeysByName } = module;
      const createdAt = new Date('2024-06-15T10:30:00.000Z');
      const value = {
        key: 'primary',
        additionalProperties: { key: { id: 'entry', createdAt }, a: { id: 'k1', createdAt }, b: null },
      };
      const wire = onTheWire(serializeVaultKeysByName(value));
      expect(wire).toEqual({ key: 'primary', a: { id: 'k1', created_at: '2024-06-15T10:30:00.000Z' }, b: null });
      expect(deserializeVaultKeysByName(wire)).toEqual({
        key: 'primary',
        additionalProperties: { a: { id: 'k1', createdAt }, b: null },
      });
    } finally {
      cleanup();
    }
  });

  it('writes each named field as an explicit key after the spread of the entries', () => {
    // The guarantee above rests on this shape. A conditional spread of a named
    // field would let an entry through when the field is absent.
    const ts = fileContent(generateSerializers(models, ctx), 'src/vault/serializers/vault-labels.serializer.ts');
    const body = ts.split('export const serializeVaultLabels')[1];
    expect(body).toContain(
      '=> ({\n  ...model.additionalProperties,\n  name: model.name,\n  display_label: model.displayLabel,\n});',
    );
    expect(body.indexOf('...model.additionalProperties')).toBeLessThan(body.indexOf('  name: model.name'));
  });
});
