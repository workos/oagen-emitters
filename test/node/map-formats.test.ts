import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, Operation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { nodeEmitter } from '../../src/node/index.js';
import { emptyLiveSurface, setActiveLiveSurface } from '../../src/node/live-surface.js';
import { runSuite, typecheckSuite, writeGenerated } from './generated-suite.js';

const roots: string[] = [];
function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-map-formats-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  setActiveLiveSurface(emptyLiveSurface());
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const string: TypeRef = { kind: 'primitive', type: 'string' };
const timestamp: TypeRef = { kind: 'primitive', type: 'string', format: 'date-time' };
const bigInteger: TypeRef = { kind: 'primitive', type: 'integer', format: 'int64' };
const mapOf = (valueType: TypeRef): TypeRef => ({ kind: 'map', valueType });

const schedule: Model = {
  name: 'Schedule',
  fields: [
    { name: 'id', type: string, required: true },
    {
      name: 'windows',
      type: mapOf(timestamp),
      required: true,
      // The examples are not in the form that `toISOString` gives.
      example: { us: '2026-01-15T12:00:00Z', eu: '2026-02-01T08:30:00+01:00' },
    },
    { name: 'budgets', type: mapOf(bigInteger), required: true, example: { us: 40 } },
    { name: 'last_seen', type: { kind: 'nullable', inner: mapOf(timestamp) }, required: true },
    { name: 'history', type: mapOf({ kind: 'array', items: timestamp }), required: true },
    { name: 'notes', type: mapOf(string), required: true },
  ],
};
const setSchedule: Model = {
  name: 'SetSchedule',
  fields: [
    { name: 'windows', type: mapOf(timestamp), required: true },
    { name: 'budgets', type: mapOf(bigInteger), required: true },
    { name: 'notes', type: mapOf(string), required: false },
  ],
};
const schedules: Service = {
  name: 'Schedules',
  operations: [
    {
      name: 'setSchedule',
      httpMethod: 'put',
      path: '/schedules',
      pathParams: [],
      queryParams: [],
      headerParams: [],
      requestBody: { kind: 'model', name: 'SetSchedule' },
      response: { kind: 'model', name: 'Schedule' },
      errors: [],
      injectIdempotencyKey: false,
    } as Operation,
  ],
};
const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services: [schedules],
  models: [schedule, setSchedule],
  enums: [],
  sdk: defaultSdkBehavior(),
};
const SUITE = 'src/schedules/serializers.spec.ts';

/** The context of a run. `interfaces` are the declarations of the existing SDK; a key with `?` is optional. */
function context(interfaces?: Record<string, Record<string, string>>): EmitterContext {
  const baseline = Object.fromEntries(
    Object.entries(interfaces ?? {}).map(([name, fields]) => [
      name,
      {
        name,
        fields: Object.fromEntries(
          Object.entries(fields).map(([key, type]) => [key.replace('?', ''), { type, optional: key.endsWith('?') }]),
        ),
        extends: [],
        sourceFile: `src/schedules/interfaces/${name.startsWith('Set') ? 'set-schedule' : 'schedule'}.interface.ts`,
      },
    ]),
  );
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    emitterOptions: { ownedServices: ['Schedules'], regenerateOwnedTests: true },
    ...(interfaces && {
      apiSurface: {
        language: 'node',
        extractedFrom: '/tmp/sdk',
        extractedAt: '2026-12-16T00:00:00Z',
        classes: {},
        interfaces: baseline,
        typeAliases: {},
        enums: {},
        exports: {},
      },
    }),
  } as unknown as EmitterContext;
}

/** Run the model, resource and test passes of the emitter, as the engine does. */
function generate(ctx: EmitterContext): GeneratedFile[] {
  const { spec } = ctx;
  return [
    ...nodeEmitter.generateModels(spec.models, ctx),
    ...nodeEmitter.generateEnums(spec.enums, ctx),
    ...nodeEmitter.generateResources(spec.services, ctx),
    ...nodeEmitter.generateTests!(spec, ctx),
  ];
}

function contentOf(files: GeneratedFile[], suffix: string): string {
  const file = files.find((f) => f.path.endsWith(suffix));
  expect(file, suffix).toBeDefined();
  return file!.content;
}

async function load(root: string, file: string): Promise<Record<string, (value: any) => any>> {
  return import(/* @vite-ignore */ pathToFileURL(path.join(root, file)).href);
}

describe('a map of timestamps or of big integers', () => {
  it('has a serializer that converts each value, as the interface declares', async () => {
    const root = tempRoot();
    const files = generate(context());
    writeGenerated(root, files);

    const declaration = contentOf(files, '/schedule.interface.ts');
    expect(declaration).toContain('  windows: Record<string, Date>;');
    expect(declaration).toContain('  windows: Record<string, string>;');
    expect(declaration).toContain('  budgets: Record<string, bigint>;');
    expect(declaration).toContain('  budgets: Record<string, number>;');

    const deserializer = contentOf(files, '/schedule.serializer.ts');
    const entries = (source: string, value: string) =>
      `Object.fromEntries(Object.entries(${source}).map(([key, value]) => [key, ${value}] as const))`;
    expect(deserializer).toContain(`  windows: ${entries('response.windows', 'new Date(value)')},`);
    expect(deserializer).toContain(`  budgets: ${entries('response.budgets', 'BigInt(value)')},`);
    expect(deserializer).toContain(
      `  lastSeen: response.last_seen != null ? ${entries('response.last_seen', 'new Date(value)')} : null,`,
    );
    expect(deserializer).toContain(`  history: ${entries('response.history', 'value.map((item) => new Date(item))')},`);
    // A map with no format passes through.
    expect(deserializer).toContain('  notes: response.notes,');

    const serializer = contentOf(files, '/set-schedule.serializer.ts');
    expect(serializer).toContain(`  windows: ${entries('model.windows', 'value.toISOString()')},`);
    expect(serializer).toContain(`  budgets: ${entries('model.budgets', 'Number(value)')},`);

    // The serializers and their tests compile, and the tests pass.
    expect(typecheckSuite(root, SUITE)).toBe('');
    const { passed, failed } = await runSuite(root, SUITE);
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(2);

    // The values have the types that the interface declares.
    const { deserializeSchedule } = await load(root, 'src/schedules/serializers/schedule.serializer.ts');
    const fixture = JSON.parse(contentOf(files, '/fixtures/schedule.json'));
    const model = deserializeSchedule(fixture);
    expect(model.windows.eu).toEqual(new Date('2026-02-01T07:30:00.000Z'));
    expect(model.budgets).toEqual({ us: BigInt(40) });
    expect(model.history.key[0]).toBeInstanceOf(Date);
    expect(model.notes).toEqual(fixture.notes);

    const { serializeSetSchedule } = await load(root, 'src/schedules/serializers/set-schedule.serializer.ts');
    const wire = serializeSetSchedule({
      windows: { us: new Date('2026-03-01T09:00:00.000Z') },
      budgets: { us: BigInt(40) },
      notes: { us: 'plain' },
    });
    expect(JSON.stringify(wire)).toBe(
      '{"windows":{"us":"2026-03-01T09:00:00.000Z"},"budgets":{"us":40},"notes":{"us":"plain"}}',
    );
  });

  it('has a fixture with each timestamp in the form that the serializer writes', () => {
    const fixture = JSON.parse(contentOf(generate(context()), '/fixtures/schedule.json'));
    expect(fixture.windows).toEqual({ us: '2026-01-15T12:00:00.000Z', eu: '2026-02-01T07:30:00.000Z' });
    expect(fixture.last_seen).toEqual({ key: '2023-01-01T00:00:00.000Z' });
  });

  it('has tests that convert each value of the fixture in the same way', () => {
    const files = generate(context());
    const suite = contentOf(files, SUITE);
    const entries = (source: string, value: string) =>
      `Object.fromEntries(Object.entries(${source}).map(([key, value]) => [key, ${value}] as const))`;

    // The response: the expected map has the conversion of the deserializer.
    expect(suite).toContain(`expect(deserialized.windows).toEqual(${entries('fixture.windows', 'new Date(value)')});`);
    expect(suite).toContain(`expect(deserialized.budgets).toEqual(${entries('fixture.budgets', 'BigInt(value)')});`);
    expect(suite).toContain(
      `expect(deserialized.lastSeen ?? null).toEqual(fixture.last_seen != null ? ${entries('fixture.last_seen', 'new Date(value)')} : null);`,
    );
    expect(suite).toContain('expect(deserialized.notes).toEqual(fixture.notes);');

    // The request: the model has domain values, and the wire object is the fixture.
    const request = suite.slice(suite.indexOf("describe('SetScheduleSerializer'"));
    expect(request).toContain(`      windows: ${entries('fixture.windows', 'new Date(value)')},`);
    expect(request).toContain(`      budgets: ${entries('fixture.budgets', 'BigInt(value)')},`);
    expect(request).toContain('expect(serialized).toEqual(expect.objectContaining(fixture));');

    // The resource test: domain values in the options and in the result, wire values in the body.
    const test = contentOf(files, 'src/schedules/schedules.spec.ts');
    expect(test).toContain("windows: { key: new Date('2023-01-01T00:00:00.000Z') }, budgets: { key: BigInt(1) }");
    expect(test).toContain("windows: { key: '2023-01-01T00:00:00.000Z' }, budgets: { key: 1 }");
    expect(test).toContain(
      "expect(result.windows).toEqual({ 'us': new Date('2026-01-15T12:00:00.000Z'), 'eu': new Date('2026-02-01T07:30:00.000Z') });",
    );
    expect(test).toContain("expect(result.budgets).toEqual({ 'us': BigInt(40) });");
  });

  it('supplies required maps with nullable and nested values in resource tests', async () => {
    const root = tempRoot();
    const request: Model = {
      ...setSchedule,
      fields: [
        { name: 'windows', type: mapOf({ kind: 'nullable', inner: timestamp }), required: true },
        { name: 'by_region', type: mapOf(mapOf(timestamp)), required: true },
        {
          name: 'budgets',
          type: mapOf({ kind: 'array', items: { kind: 'nullable', inner: bigInteger } }),
          required: true,
        },
      ],
    };
    const files = generate({ ...context(), spec: { ...spec, models: [schedule, request] } });
    writeGenerated(root, files);
    const test = contentOf(files, 'src/schedules/schedules.spec.ts');
    expect(test).toContain("windows: { key: new Date('2023-01-01T00:00:00.000Z') }");
    expect(test).toContain("byRegion: { key: { key: new Date('2023-01-01T00:00:00.000Z') } }");
    expect(test).toContain('budgets: { key: [BigInt(1)] }');
    expect(test).toContain("windows: { key: '2023-01-01T00:00:00.000Z' }");
    expect(test).toContain("by_region: { key: { key: '2023-01-01T00:00:00.000Z' } }");
    expect(test).toContain('budgets: { key: [1] }');
    expect(typecheckSuite(root, SUITE)).toBe('');
    expect((await runSuite(root, SUITE)).failed).toEqual([]);
  });

  it('guards the conversion of a map that the existing SDK declares as optional', async () => {
    // The spec requires `windows` and `budgets`. The existing SDK has them as optional.
    for (const wireOptional of [true, false]) {
      const root = tempRoot();
      const mark = wireOptional ? '?' : '';
      const files = generate(
        context({
          SetSchedule: {
            'windows?': 'Record<string, Date>',
            'budgets?': 'Record<string, bigint>',
            'notes?': 'Record<string, string>',
          },
          SetScheduleResponse: {
            [`windows${mark}`]: 'Record<string, string>',
            [`budgets${mark}`]: 'Record<string, number>',
            'notes?': 'Record<string, string>',
          },
        }),
      );
      writeGenerated(root, files);

      const declaration = contentOf(files, '/set-schedule.interface.ts');
      expect(declaration).toContain('  windows?: Record<string, Date>;');
      expect(declaration).toContain('  budgets?: Record<string, bigint>;');

      // A wire field that the SDK requires gets an empty map, as each other
      // required collection does.
      const fallback = wireOptional ? 'undefined' : '{}';
      const entries = (source: string, value: string) =>
        `Object.fromEntries(Object.entries(${source}).map(([key, value]) => [key, ${value}] as const))`;
      const serializer = contentOf(files, '/set-schedule.serializer.ts');
      expect(serializer).toContain(
        `  windows: model.windows != null ? ${entries('model.windows', 'value.toISOString()')} : ${fallback},`,
      );
      expect(serializer).toContain(
        `  budgets: model.budgets != null ? ${entries('model.budgets', 'Number(value)')} : ${fallback},`,
      );

      expect(typecheckSuite(root, SUITE)).toBe('');
      expect((await runSuite(root, SUITE)).failed).toEqual([]);

      // A caller can leave the maps out.
      const { serializeSetSchedule } = await load(root, 'src/schedules/serializers/set-schedule.serializer.ts');
      expect(JSON.stringify(serializeSetSchedule({}))).toBe(wireOptional ? '{}' : '{"windows":{},"budgets":{}}');
      expect(JSON.stringify(serializeSetSchedule({ budgets: { us: BigInt(2) } }))).toBe(
        wireOptional ? '{"budgets":{"us":2}}' : '{"windows":{},"budgets":{"us":2}}',
      );
    }
  });

  it('follows the existing SDK for a big integer, and converts a timestamp in each case', async () => {
    // The existing SDK declares the wire type of each map.
    const root = tempRoot();
    const files = generate(
      context({
        Schedule: {
          id: 'string',
          windows: 'Record<string, string>',
          budgets: 'Record<string, number>',
          lastSeen: 'Record<string, string> | null',
          history: 'Record<string, string[]>',
          notes: 'Record<string, string>',
        },
        ScheduleResponse: {
          id: 'string',
          windows: 'Record<string, string>',
          budgets: 'Record<string, number>',
          last_seen: 'Record<string, string> | null',
          history: 'Record<string, string[]>',
          notes: 'Record<string, string>',
        },
      }),
    );
    writeGenerated(root, files);

    const declaration = contentOf(files, '/schedule.interface.ts');
    expect(declaration).toContain('  windows: Record<string, Date>;');
    expect(declaration.match(/^ {2}budgets: Record<string, number>;$/gm)).toHaveLength(2);

    const deserializer = contentOf(files, '/schedule.serializer.ts');
    expect(deserializer).toContain('[key, new Date(value)] as const');
    expect(deserializer).toContain('  budgets: response.budgets,');
    expect(deserializer).not.toContain('BigInt');

    const suite = contentOf(files, SUITE);
    expect(suite).toContain('expect(deserialized.budgets).toEqual(fixture.budgets);');
    expect(contentOf(files, 'src/schedules/schedules.spec.ts')).toContain(
      "expect(result.budgets).toEqual({ 'us': 40 });",
    );

    expect(typecheckSuite(root, SUITE)).toBe('');
    expect((await runSuite(root, SUITE)).failed).toEqual([]);
  });
});
