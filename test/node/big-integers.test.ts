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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-big-integers-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  setActiveLiveSurface(emptyLiveSurface());
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const string: TypeRef = { kind: 'primitive', type: 'string' };
const bigInteger: TypeRef = { kind: 'primitive', type: 'integer', format: 'int64' };
const bigIntegers: TypeRef = { kind: 'array', items: bigInteger };
const timestamp: TypeRef = { kind: 'primitive', type: 'string', format: 'date-time' };

function operation(fields: Partial<Operation> & Pick<Operation, 'name' | 'httpMethod' | 'path'>): Operation {
  return {
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'model', name: 'Limit' },
    errors: [],
    injectIdempotencyKey: false,
    ...fields,
  } as Operation;
}

const limit: Model = {
  name: 'Limit',
  fields: [
    { name: 'id', type: string, required: true },
    { name: 'seat_limit', type: bigInteger, required: true, example: 25 },
    { name: 'used', type: bigInteger, required: true },
    { name: 'quota', type: { kind: 'nullable', inner: bigInteger }, required: true },
    { name: 'thresholds', type: bigIntegers, required: true },
  ],
};
const setLimit: Model = {
  name: 'SetLimit',
  fields: [
    { name: 'seat_limit', type: bigInteger, required: true },
    { name: 'quota', type: { kind: 'nullable', inner: bigInteger }, required: false },
    { name: 'thresholds', type: bigIntegers, required: true },
  ],
};
const limits: Service = {
  name: 'Limits',
  operations: [
    operation({
      name: 'setLimit',
      httpMethod: 'put',
      path: '/limits',
      requestBody: { kind: 'model', name: 'SetLimit' },
    }),
    operation({
      name: 'getLimit',
      httpMethod: 'get',
      path: '/limits/current',
      queryParams: [
        { name: 'min_seats', type: bigInteger, required: true, example: 10 },
        { name: 'max_seats', type: bigInteger, required: false },
      ],
    }),
  ],
};

function makeSpec(models: Model[], services: Service[]): ApiSpec {
  return { name: 'Test', version: '1.0.0', baseUrl: '', services, models, enums: [], sdk: defaultSdkBehavior() };
}

/** The context of a run. `interfaces` are the declarations of the existing SDK; a key with `?` is optional. */
function context(spec: ApiSpec, service: string, interfaces?: Record<string, Record<string, string>>): EmitterContext {
  const dir = service.toLowerCase();
  const baseline = Object.fromEntries(
    Object.entries(interfaces ?? {}).map(([name, fields]) => [
      name,
      {
        name,
        fields: Object.fromEntries(
          Object.entries(fields).map(([key, type]) => [key.replace('?', ''), { type, optional: key.endsWith('?') }]),
        ),
        extends: [],
        sourceFile: `src/${dir}/interfaces/${name
          .replace(/Response$/, '')
          .replace(/[A-Z]/g, (letter, index) => (index ? '-' : '') + letter.toLowerCase())}.interface.ts`,
      },
    ]),
  );
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    emitterOptions: { ownedServices: [service], regenerateOwnedTests: true },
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
function generate(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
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

describe('a big integer that the SDK has no type for', () => {
  const spec = makeSpec([limit, setLimit], [limits]);
  const SUITE = 'src/limits/serializers.spec.ts';

  it('goes to the wire as a number, and comes back as a bigint', async () => {
    const root = tempRoot();
    const files = generate(spec, context(spec, 'Limits'));
    writeGenerated(root, files);

    const requestInterface = contentOf(files, '/set-limit.interface.ts');
    expect(requestInterface).toContain('  seatLimit: bigint;');
    expect(requestInterface).toContain('  seat_limit: number;');

    const serializer = contentOf(files, '/set-limit.serializer.ts');
    expect(serializer).toContain('  seat_limit: Number(model.seatLimit),');
    expect(serializer).toContain('  quota: model.quota != null ? Number(model.quota) : model.quota,');
    expect(serializer).toContain('  thresholds: model.thresholds.map((item) => Number(item)),');
    expect(serializer).not.toContain('String(');
    expect(contentOf(files, '/limit.serializer.ts')).toContain('  seatLimit: BigInt(response.seat_limit),');

    // The request test can compare the wire object in full: the serializer
    // writes the number that the fixture holds.
    const suite = contentOf(files, SUITE);
    const request = suite.slice(suite.indexOf("describe('SetLimitSerializer'"));
    expect(request).toContain('seatLimit: BigInt(fixture.seat_limit as string | number),');
    expect(request).toContain('expect(serialized).toEqual(expect.objectContaining(fixture));');

    // The serializers and their tests compile, and the tests pass.
    expect(typecheckSuite(root, SUITE)).toBe('');
    const { passed, failed } = await runSuite(root, SUITE);
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(2);

    // `JSON.stringify` accepts the object that the serializer returns.
    const module = await import(
      /* @vite-ignore */ pathToFileURL(path.join(root, 'src/limits/serializers/set-limit.serializer.ts')).href
    );
    const wire = module.serializeSetLimit({ seatLimit: BigInt(25), quota: null, thresholds: [BigInt(1), BigInt(2)] });
    expect(JSON.stringify(wire)).toBe('{"seat_limit":25,"quota":null,"thresholds":[1,2]}');
  });

  it('is a bigint in each value that the resource test passes and expects', () => {
    const test = contentOf(generate(spec, context(spec, 'Limits')), 'src/limits/limits.spec.ts');

    // The request: bigint options, and numbers in the body.
    expect(test).toContain('seatLimit: BigInt(1), thresholds: [BigInt(1)]');
    expect(test).toContain('seat_limit: 1, thresholds: [1]');
    expect(test).not.toMatch(/seatLimit: 1\b/);
    // A query parameter, with and without an example.
    expect(test).toContain('minSeats: BigInt(10), maxSeats: BigInt(1)');
    // The response: the example of the field, or the value of the fixture.
    expect(test).toContain('expect(result.seatLimit).toBe(BigInt(25));');
    expect(test).toContain('expect(result.used).toBe(BigInt(1));');
    // `toBe` compares an array by identity.
    expect(test).toContain('expect(result.thresholds).toEqual([BigInt(1)]);');
    expect(test).not.toContain('toBe([');
  });

  it('uses the SDK type of each field in a nested query fixture', () => {
    const queryLimit: Model = {
      name: 'Limit',
      fields: [
        { name: 'count', type: bigInteger, required: true },
        { name: 'offset', type: bigInteger, required: true },
      ],
    };
    const getLimit = operation({
      name: 'getLimit',
      httpMethod: 'get',
      path: '/limits/current',
      queryParams: [{ name: 'filter', type: { kind: 'model', name: 'Limit' }, required: true }],
    });
    const querySpec = makeSpec([queryLimit], [{ name: 'Limits', operations: [getLimit] }]);
    const ctx = context(querySpec, 'Limits', { Limit: { count: 'number', offset: 'bigint' } });
    const files = generate(querySpec, ctx);
    const declaration = contentOf(files, '/limit.interface.ts');
    expect(declaration).toContain('  count: number;');
    expect(declaration).toContain('  offset: bigint;');
    expect(contentOf(files, 'src/limits/limits.spec.ts')).toContain('filter: { count: 1, offset: BigInt(1) }');
  });

  it('stays a number in each test where the existing SDK declares a number', async () => {
    const root = tempRoot();
    const number = {
      id: 'string',
      seatLimit: 'number',
      used: 'number',
      quota: 'number | null',
      thresholds: 'number[]',
    };
    const wire = { id: 'string', seat_limit: 'number', used: 'number', quota: 'number | null', thresholds: 'number[]' };
    const ctx = context(spec, 'Limits', {
      Limit: number,
      LimitResponse: wire,
      SetLimit: { seatLimit: 'number', 'quota?': 'number | null', thresholds: 'number[]' },
      SetLimitResponse: { seat_limit: 'number', 'quota?': 'number | null', thresholds: 'number[]' },
    });
    const files = generate(spec, ctx);
    writeGenerated(root, files);

    expect(contentOf(files, '/set-limit.serializer.ts')).toContain('  seat_limit: model.seatLimit,');
    const test = contentOf(files, 'src/limits/limits.spec.ts');
    expect(test).toContain('seatLimit: 1, thresholds: [1]');
    expect(test).toContain('expect(result.seatLimit).toBe(25);');
    expect(test).toContain('expect(result.thresholds).toEqual([1]);');
    // The options of the query are new, so they have the type of the spec.
    expect(test.replaceAll('minSeats: BigInt(10), maxSeats: BigInt(1)', '')).not.toContain('BigInt');

    expect(typecheckSuite(root, SUITE)).toBe('');
    expect((await runSuite(root, SUITE)).failed).toEqual([]);
  });
});

describe('a field that the spec requires and the SDK does not have yet', () => {
  // The existing SDK has the model with `id` only. The generator declares each
  // new field as optional, so that the code of a caller still compiles.
  const contact: Model = {
    name: 'Contact',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'login_count', type: bigInteger, required: true, example: 12 },
      { name: 'last_login_at', type: timestamp, required: true, example: '2026-01-15T12:00:00.000Z' },
    ],
  };
  const contacts: Service = {
    name: 'Contacts',
    operations: [
      operation({
        name: 'getContact',
        httpMethod: 'get',
        path: '/contacts/current',
        response: { kind: 'model', name: 'Contact' },
      }),
    ],
  };
  const spec = makeSpec([contact], [contacts]);
  const SUITE = 'src/contacts/serializers.spec.ts';

  it('guards each conversion in the tests, which then compile and pass', async () => {
    const root = tempRoot();
    const ctx = context(spec, 'Contacts', { Contact: { id: 'string' }, ContactResponse: { id: 'string' } });
    const files = generate(spec, ctx);
    writeGenerated(root, files);

    const declaration = contentOf(files, '/contact.interface.ts');
    expect(declaration).toContain('  loginCount?: bigint;');
    expect(declaration).toContain('  lastLoginAt?: Date;');
    expect(declaration).toContain('  login_count?: number;');

    const suite = contentOf(files, SUITE);
    expect(suite).toContain(
      'expect(deserialized.loginCount ?? null).toEqual(fixture.login_count != null ? BigInt(fixture.login_count) : null);',
    );
    expect(suite).toContain(
      'expect(deserialized.lastLoginAt?.toISOString() ?? null).toEqual(fixture.last_login_at ?? null);',
    );
    expect(typecheckSuite(root, SUITE)).toBe('');
    const { passed, failed } = await runSuite(root, SUITE);
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(1);

    const test = contentOf(files, 'src/contacts/contacts.spec.ts');
    expect(test).toContain('expect(result.loginCount).toBe(BigInt(12));');
    expect(test).toContain("expect(result.lastLoginAt?.toISOString()).toBe('2026-01-15T12:00:00.000Z');");
  });

  it('reads a field of a new model with no guard', () => {
    const files = generate(spec, context(spec, 'Contacts'));
    const suite = contentOf(files, SUITE);
    expect(suite).toContain('expect(deserialized.loginCount).toEqual(BigInt(fixture.login_count));');
    expect(suite).toContain('expect(deserialized.lastLoginAt.toISOString()).toEqual(fixture.last_login_at);');
    expect(contentOf(files, 'src/contacts/contacts.spec.ts')).toContain(
      "expect(result.lastLoginAt.toISOString()).toBe('2026-01-15T12:00:00.000Z');",
    );
  });
});
