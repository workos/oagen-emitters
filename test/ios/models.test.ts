import { describe, it, expect } from 'vitest';
import * as naming from '../../src/ios/naming.js';
import type { EmitterContext, ApiSpec, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/ios/models.js';
import {
  constructorSurface,
  fieldsSurface,
  stringModel,
  withBaseline,
} from '../shared/constructor-baseline-fixture.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

const emptySpec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services: [],
  models: [],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const ctx: EmitterContext = {
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec: emptySpec,
};

describe('ios/models', () => {
  it('returns empty for no models', () => {
    expect(generateModels([], ctx)).toEqual([]);
  });

  it('generates a Codable struct with required and optional fields', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        description: 'An organization.',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: false },
        ],
      },
    ];
    const files = generateModels(models, ctx);
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('Sources/WorkOS/Models/Organization.swift');
    const content = files[0].content;
    expect(content).toContain('public struct Organization: Codable, Sendable, Equatable {');
    expect(content).toContain('public let id: String');
    expect(content).toContain('public let name: String');
    expect(content).toContain('public let createdAt: Date?');
    // wire-key mapping in CodingKeys
    expect(content).toContain('case createdAt = "created_at"');
    // public initializer with optional defaulted to nil
    expect(content).toContain('public init(');
    expect(content).toContain('createdAt: Date? = nil');
  });

  it('maps arrays, maps, model refs and enum refs', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [
          { name: 'roles', type: { kind: 'array', items: { kind: 'primitive', type: 'string' } }, required: true },
          {
            name: 'metadata',
            type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
            required: false,
          },
          { name: 'profile', type: { kind: 'model', name: 'Profile' }, required: true },
          { name: 'state', type: { kind: 'enum', name: 'UserState' }, required: true },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content).toContain('public let roles: [String]');
    expect(content).toContain('public let metadata: [String: String]?');
    expect(content).toContain('public let profile: Profile');
    expect(content).toContain('public let state: UserState');
  });

  it('generates an empty struct with an empty init', () => {
    const models: Model[] = [{ name: 'Empty', fields: [] }];
    const content = generateModels(models, ctx)[0].content;
    expect(content).toContain('public struct Empty: Codable, Sendable, Equatable {');
    expect(content).toContain('public init() {}');
  });

  it('matches the expected struct output', () => {
    const models: Model[] = [
      {
        name: 'Note',
        fields: [{ name: 'body', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];
    expect(generateModels(models, ctx)[0].content).toMatchInlineSnapshot(`
      "import Foundation

      public struct Note: Codable, Sendable, Equatable {
          public let body: String

          public init(
              body: String
          ) {
              self.body = body
          }

          private enum CodingKeys: String, CodingKey {
              case body
          }
      }"
    `);
  });
});

describe('ios/models scoped runs', () => {
  const model = (name: string): Model => ({
    name,
    fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
  });

  it('writes only in-scope model files under --services', () => {
    // Regression: an SSO-scoped batch rewrote every model (DataIntegration
    // gained a required field) while Pipes' untouched test fixtures still
    // lacked it, so decoding failed in the tests the run never regenerated.
    const scopedCtx: EmitterContext = {
      ...ctx,
      scopedServices: new Set(['SSO']),
      scopedModelNames: new Set(['Profile']),
    };
    const files = generateModels([model('Profile'), model('DataIntegration')], scopedCtx);
    expect(files.map((f) => f.path)).toEqual(['Sources/WorkOS/Models/Profile.swift']);
  });

  it('writes every model file in a full run', () => {
    const files = generateModels([model('Profile'), model('DataIntegration')], ctx);
    expect(files.map((f) => f.path)).toEqual([
      'Sources/WorkOS/Models/Profile.swift',
      'Sources/WorkOS/Models/DataIntegration.swift',
    ]);
  });

  it('steps a model named like a Swift standard-library type to <Name>Model', () => {
    const models: Model[] = [
      { name: 'Data', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
      { name: 'Event', fields: [{ name: 'data', type: { kind: 'model', name: 'Data' }, required: true }] },
    ];

    const files = generateModels(models, ctx);

    expect(files.find((f) => f.path.endsWith('/Data.swift'))).toBeUndefined();
    const stepped = files.find((f) => f.path.endsWith('/DataModel.swift'))!;
    expect(stepped).toBeDefined();
    expect(stepped.content).toContain('public struct DataModel');
    const event = files.find((f) => f.path.endsWith('/Event.swift'))!;
    expect(event.content).toContain('public let data: DataModel');
  });

  it('steps past a schema that already owns the <Name>Model name', () => {
    naming.primeReservedTypeNames({ models: [{ name: 'List' }, { name: 'ListModel' }], enums: [] });
    expect(naming.typeName('List')).toBe('ListModel2');
    expect(naming.typeName('ListModel')).toBe('ListModel');
    naming.primeReservedTypeNames({ models: [{ name: 'List' }], enums: [] });
    expect(naming.typeName('List')).toBe('ListModel');
  });

  it('trims a method against the plain mount name, not the stepped type name', () => {
    expect(naming.trimMountResource('getData', 'Data')).toBe('get');
    expect(naming.trimMountResource('getDataModel', 'Data')).toBe('getModel');
  });

  describe('initializer order', () => {
    /** The parameters of the `public init` in `content`, in order; `name?` has a default. */
    const initializerOf = (content: string): string[] => {
      const init = content.slice(content.indexOf('public init('), content.indexOf(') {'));
      return [...init.matchAll(/^ {8}(\w+): [^=\n]+?( = nil)?,?$/gm)].map((m) => `${m[1]}${m[2] ? '?' : ''}`);
    };
    const emit = (model: Model, baseline?: EmitterContext['apiSurface']): string[] =>
      initializerOf(generateModels([model], withBaseline(ctx, baseline))[0].content);

    // The schema inserted the optional `x` between `a` and `b`.
    const inserted = stringModel('Token', ['id', 'a?', 'x?', 'b?']);

    it('keeps the schema order without a baseline', () => {
      expect(emit(inserted)).toEqual(['id', 'a?', 'x?', 'b?']);
      expect(emit(inserted, constructorSurface('ios', 'Other', ['id', 'a?', 'b?']))).toEqual(['id', 'a?', 'x?', 'b?']);
    });

    it('keeps the shipped position of the catch-all map', () => {
      // The catch-all map is a parameter too. If a new property took its
      // position, a call written for the shipped order would break.
      const model: Model = {
        ...inserted,
        fields: [
          ...inserted.fields,
          {
            name: 'additionalProperties',
            type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
            required: false,
            description: CATCH_ALL_FIELD_DESCRIPTION,
          },
        ],
      };
      expect(emit(model)).toEqual(['id', 'a?', 'x?', 'b?', 'additionalProperties?']);
      const shipped = constructorSurface('ios', 'Token', ['id', 'a?', 'b?', 'additionalProperties?']);
      expect(emit(model, shipped)).toEqual(['id', 'a?', 'b?', 'additionalProperties?', 'x?']);
    });

    it('keeps the schema order when the baseline has sorted fields only', () => {
      // The Swift extractor of oagen 0.42.0 writes the fields of a struct with
      // sorted keys, and no initializer.
      const sorted = fieldsSurface('ios', 'Token', ['id', 'b?', 'a?'], { sorted: true });
      expect(emit(inserted, sorted)).toEqual(['id', 'a?', 'x?', 'b?']);
    });

    it('puts an optional property that the schema inserted after the baseline parameters', () => {
      expect(emit(inserted, constructorSurface('ios', 'Token', ['id', 'a?', 'b?']))).toEqual(['id', 'a?', 'b?', 'x?']);
    });

    it('keeps the label order when the schema relaxes a required property', () => {
      // `id` is optional now. Without the baseline it moves behind `name`,
      // and the call `Token(id: ..., name: ...)` does not compile.
      const model = stringModel('Token', ['id?', 'name', 'a?']);
      expect(emit(model)).toEqual(['name', 'id?', 'a?']);
      expect(emit(model, constructorSurface('ios', 'Token', ['id', 'name', 'a?']))).toEqual(['id?', 'name', 'a?']);
    });

    it('does not change the order of the stored properties', () => {
      const content = generateModels(
        [inserted],
        withBaseline(ctx, constructorSurface('ios', 'Token', ['id', 'a?', 'b?'])),
      )[0].content;
      const properties = [...content.matchAll(/public let (\w+):/g)].map((m) => m[1]);
      expect(properties).toEqual(['id', 'a', 'x', 'b']);
    });
  });
});
