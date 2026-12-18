import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ApiSpec, EmitterContext, Enum, GeneratedFile, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { nodeEmitter } from '../../src/node/index.js';
import { emptyLiveSurface, setActiveLiveSurface } from '../../src/node/live-surface.js';
import { importsForSuite, parsePriorSerializerSuites } from '../../src/node/serializer-suites.js';
import { initTempRepo } from '../shared/git.js';
import { runSuite, typecheckSuite, writeGenerated } from './generated-suite.js';

const roots: string[] = [];
function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-serializer-suites-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  setActiveLiveSurface(emptyLiveSurface());
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const string: TypeRef = { kind: 'primitive', type: 'string' };
const bigInteger: TypeRef = { kind: 'primitive', type: 'integer', format: 'int64' };

function makeSpec(models: Model[], services: Service[], enums: Enum[] = []): ApiSpec {
  return { name: 'Test', version: '1.0.0', baseUrl: '', services, models, enums, sdk: defaultSdkBehavior() };
}

function operation(name: string, method: 'get' | 'post', path: string, response: string, requestBody?: string) {
  return {
    name,
    httpMethod: method,
    path,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    ...(requestBody ? { requestBody: { kind: 'model' as const, name: requestBody } } : {}),
    response: { kind: 'model' as const, name: response },
    errors: [],
    injectIdempotencyKey: false,
  };
}

/** Run the model, enum and test passes of the emitter, as the engine does. */
function generate(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
  return [
    ...nodeEmitter.generateModels(spec.models, ctx),
    ...nodeEmitter.generateEnums(spec.enums, ctx),
    ...nodeEmitter.generateTests!(spec, ctx),
  ];
}

function contentOf(files: GeneratedFile[], suffix: string): string {
  const file = files.find((f) => f.path.endsWith(suffix));
  expect(file, suffix).toBeDefined();
  return file!.content;
}

const SUITE = 'src/directories/serializers.spec.ts';

/** Generate into a new directory, then type-check and run the serializer suite. */
async function generateAndRun(spec: ApiSpec, ctx: EmitterContext) {
  const root = tempRoot();
  const files = generate(spec, ctx);
  writeGenerated(root, files);
  return { files, errors: typecheckSuite(root, SUITE), ...(await runSuite(root, SUITE)) };
}

describe('a serializer test follows the format decision of the serializer', () => {
  const directory: Model = {
    name: 'Directory',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'user_count', type: bigInteger, required: true },
    ],
  };
  const createDirectory: Model = {
    name: 'CreateDirectory',
    fields: [
      { name: 'name', type: string, required: true },
      { name: 'seat_limit', type: bigInteger, required: true },
    ],
  };
  const service: Service = {
    name: 'Directories',
    operations: [operation('createDirectory', 'post', '/directories', 'Directory', 'CreateDirectory')],
  };

  // The interfaces that the existing SDK declares, with `type` for each big integer.
  function context(spec: ApiSpec, type?: string): EmitterContext {
    const baseline = (name: string, file: string, fields: Record<string, string>) => ({
      name,
      fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { type: value, optional: false }])),
      extends: [],
      sourceFile: `src/directories/interfaces/${file}.interface.ts`,
    });
    const interfaces = type && {
      Directory: baseline('Directory', 'directory', { id: 'string', userCount: type }),
      DirectoryResponse: baseline('DirectoryResponse', 'directory', { id: 'string', user_count: 'number' }),
      CreateDirectory: baseline('CreateDirectory', 'create-directory', { name: 'string', seatLimit: type }),
      CreateDirectoryResponse: baseline('CreateDirectoryResponse', 'create-directory', {
        name: 'string',
        seat_limit: 'number',
      }),
    };
    return {
      namespace: 'workos',
      namespacePascal: 'WorkOS',
      spec,
      emitterOptions: { ownedServices: ['Directories'], regenerateOwnedTests: true },
      ...(interfaces && {
        apiSurface: {
          language: 'node',
          extractedFrom: '/tmp/sdk',
          extractedAt: '2026-12-16T00:00:00Z',
          classes: {},
          interfaces,
          typeAliases: {},
          enums: {},
          exports: {},
        },
      }),
    } as unknown as EmitterContext;
  }

  it('expects a number where the existing SDK declares the big integer as a number', async () => {
    const spec = makeSpec([directory, createDirectory], [service]);
    const { files, errors, passed, failed } = await generateAndRun(spec, context(spec, 'number'));

    // The serializers keep the number in both directions.
    expect(contentOf(files, '/directory.serializer.ts')).toContain('  userCount: response.user_count,');
    expect(contentOf(files, '/create-directory.serializer.ts')).toContain('  seat_limit: model.seatLimit,');

    const suite = contentOf(files, SUITE);
    expect(suite).toContain('expect(deserialized.userCount).toEqual(fixture.user_count);');
    expect(suite).toContain('      seatLimit: fixture.seat_limit,');
    expect(suite).toContain('expect(serialized).toEqual(expect.objectContaining(fixture));');
    expect(suite).not.toContain('BigInt');

    expect(errors).toBe('');
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(2);
  });

  it('expects a bigint where the SDK declares the type that the generator writes', async () => {
    const spec = makeSpec([directory], [{ ...service, operations: [operation('get', 'get', '/d', 'Directory')] }]);

    // The first run has no SDK. Each later run reads the `bigint` that the
    // first run wrote, and it must keep the conversion.
    for (const type of [undefined, 'bigint']) {
      const { files, errors, passed, failed } = await generateAndRun(spec, context(spec, type));
      expect(contentOf(files, '/directory.interface.ts')).toContain('  userCount: bigint;');
      expect(contentOf(files, '/directory.serializer.ts')).toContain('  userCount: BigInt(response.user_count),');
      expect(contentOf(files, SUITE)).toContain('expect(deserialized.userCount).toEqual(BigInt(fixture.user_count));');
      expect(errors).toBe('');
      expect(failed).toEqual([]);
      expect(passed).toHaveLength(1);
    }
  });

  it('compares the wire object of a request in full, because the serializer writes a number', async () => {
    const spec = makeSpec([directory, createDirectory], [service]);
    const { files, errors, passed, failed } = await generateAndRun(spec, context(spec));
    expect(contentOf(files, '/create-directory.serializer.ts')).toContain('  seat_limit: Number(model.seatLimit),');
    const suite = contentOf(files, SUITE);
    const request = suite.slice(suite.indexOf("describe('CreateDirectorySerializer'"));
    expect(request).toContain('seatLimit: BigInt(fixture.seat_limit as string | number),');
    expect(request).toContain('expect(serialized).toEqual(expect.objectContaining(fixture));');
    expect(errors).toBe('');
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(2);
  });
});

describe('a serializer test follows the conversion of the values of a map', () => {
  const states: TypeRef = { kind: 'map', valueType: { kind: 'enum', name: 'DirectoryState' } };
  const enums: Enum[] = [
    {
      name: 'DirectoryState',
      values: [
        { name: 'LINKED', value: 'linked' },
        { name: 'VALIDATING', value: 'validating' },
        { name: 'UNLINKED', value: 'unlinked' },
      ],
    },
  ];
  const directory: Model = {
    name: 'Directory',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'region_states', type: states, required: true },
      { name: 'previous_states', type: { kind: 'nullable', inner: states }, required: true },
      {
        name: 'state_history',
        type: { kind: 'map', valueType: { kind: 'array', items: { kind: 'enum', name: 'DirectoryState' } } },
        required: true,
      },
      { name: 'labels', type: { kind: 'map', valueType: string }, required: true },
    ],
  };
  const createDirectory: Model = {
    name: 'CreateDirectory',
    fields: [
      { name: 'name', type: string, required: true },
      { name: 'region_states', type: states, required: true },
    ],
  };
  const service: Service = {
    name: 'Directories',
    operations: [operation('createDirectory', 'post', '/directories', 'Directory', 'CreateDirectory')],
  };
  const spec = makeSpec([directory, createDirectory], [service], enums);
  const ctx = {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    emitterOptions: {
      ownedServices: ['Directories'],
      regenerateOwnedTests: true,
      enumValueRemaps: { DirectoryState: { linked: 'active', unlinked: 'inactive' } },
    },
  } as unknown as EmitterContext;

  it('expects the domain value of each remapped enum in a map', async () => {
    const { files, errors, passed, failed } = await generateAndRun(spec, ctx);

    // The fixture holds the wire value, and the deserializer converts it.
    expect(JSON.parse(contentOf(files, '/fixtures/directory.json')).region_states).toEqual({ key: 'linked' });
    expect(contentOf(files, '/directory.serializer.ts')).toContain(
      'Object.fromEntries(Object.entries(response.region_states).map(([key, value]) => [key, deserializeDirectoryState(value)] as const))',
    );

    const suite = contentOf(files, SUITE);
    const mapped = "(String(value) === 'linked' ? 'active' : String(value) === 'unlinked' ? 'inactive' : value)";
    expect(suite).toContain(
      `expect(deserialized.regionStates).toEqual(Object.fromEntries(Object.entries(fixture.region_states).map(([key, value]) => [key, ${mapped}] as const)));`,
    );
    expect(suite).not.toContain('expect(deserialized.regionStates).toEqual(fixture.region_states);');
    // A map of plain strings has no conversion.
    expect(suite).toContain('expect(deserialized.labels).toEqual(fixture.labels);');

    expect(errors).toBe('');
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(2);
  });

  it('gives the serializer of a request the domain values of a map, and compares the wire object in full', async () => {
    const { files, errors, failed } = await generateAndRun(spec, ctx);
    const suite = contentOf(files, SUITE);
    const request = suite.slice(suite.indexOf("describe('CreateDirectorySerializer'"));
    // The model has `active`, and the serializer writes `linked` again.
    const mapped = "(String(value) === 'linked' ? 'active' : String(value) === 'unlinked' ? 'inactive' : value)";
    expect(request).toContain(
      `regionStates: Object.fromEntries(Object.entries(fixture.region_states).map(([key, value]) => [key, ${mapped}] as const)),`,
    );
    expect(request).toContain('expect(serialized).toEqual(expect.objectContaining(fixture));');
    expect(errors).toBe('');
    expect(failed).toEqual([]);
  });
});

describe('a protected type keeps its serializer suite', () => {
  const organization: Model = {
    name: 'Organization',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'display_name', type: string, required: true },
    ],
  };
  const owner: Model = {
    name: 'Owner',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'plan_name', type: string, required: true },
    ],
  };
  const service: Service = {
    name: 'Organizations',
    operations: [
      operation('getOrganization', 'get', '/organizations/current', 'Organization'),
      operation('getOwner', 'get', '/organizations/owner', 'Owner'),
    ],
  };
  const spec = makeSpec([organization, owner], [service]);
  const SPEC_FILE = 'src/organizations/serializers.spec.ts';

  const ownerSuite = [
    "describe('OwnerSerializer', () => {",
    "  it('deserializes the name of the plan', () => {",
    '    const fixture = ownerFixture as OwnerResponse<PlanName>;',
    '    const deserialized = deserializeOwner(fixture);',
    '    expect(deserialized.planName).toEqual(fixture.plan_name);',
    '  });',
    '});',
  ];
  const existingSuiteFile = (ownerLines: string[]) =>
    [
      '// This file is auto-generated by oagen. Do not edit.',
      '',
      "import { deserializeOrganization } from './serializers/organization.serializer';",
      "import { deserializeOwner } from './serializers/owner.serializer';",
      "import type { OrganizationResponse } from './interfaces/organization.interface';",
      'import type {',
      '  OwnerResponse,',
      '  PlanName,',
      "} from './interfaces/owner.interface';",
      "import organizationFixture from './fixtures/organization.json';",
      "import ownerFixture from './fixtures/owner.json'; // the fixture of the spec",
      '',
      "describe('OrganizationSerializer', () => {",
      "  it('is the suite of an earlier run', () => {",
      '    expect(deserializeOrganization(organizationFixture as OrganizationResponse)).toBeDefined();',
      '  });',
      '});',
      '',
      ...ownerLines,
      '',
    ].join('\n');

  /**
   * An SDK with a generic `Owner<T>` in a protected file, and a suite file
   * from an earlier run. The wire type has no default for `T`, so a suite
   * from the spec (`as OwnerResponse`) does not compile.
   */
  function sdk(suiteFile: string): { root: string; ctx: EmitterContext } {
    const root = tempRoot();
    const dir = path.join(root, 'src', 'organizations');
    for (const sub of ['interfaces', 'serializers']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'organizations.ts'),
      '// This file is auto-generated by oagen.\nexport class Organizations {}',
    );
    fs.writeFileSync(
      path.join(dir, 'interfaces', 'owner.interface.ts'),
      [
        '// @oagen-ignore-file',
        'export type PlanName = string;',
        'export interface Owner<T> { id: string; planName: T }',
        'export interface OwnerResponse<T> { id: string; plan_name: T }',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'serializers', 'owner.serializer.ts'),
      [
        '// @oagen-ignore-file',
        "import type { Owner, OwnerResponse } from '../interfaces/owner.interface';",
        'export const deserializeOwner = <T>(owner: OwnerResponse<T>): Owner<T> => ({',
        '  id: owner.id,',
        '  planName: owner.plan_name,',
        '});',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(dir, 'serializers.spec.ts'), suiteFile);
    initTempRepo(root);
    const ctx = {
      namespace: 'workos',
      namespacePascal: 'WorkOS',
      spec,
      outputDir: root,
      emitterOptions: { regenerateOwnedTests: true },
    } as unknown as EmitterContext;
    return { root, ctx };
  }

  it('copies the suite and its imports, and writes no suite from the spec', async () => {
    const { root, ctx } = sdk(existingSuiteFile(ownerSuite));
    const files = generate(spec, ctx);
    const suite = contentOf(files, SPEC_FILE);

    // The suite of the protected type is the one that the file had.
    expect(suite).toContain(ownerSuite.join('\n'));
    expect(suite).not.toContain('as OwnerResponse;');
    expect(suite.match(/describe\('OwnerSerializer'/g)).toHaveLength(1);
    // Its imports come from the file, at the position of the model.
    expect(suite).toContain(
      [
        "import { deserializeOrganization } from './serializers/organization.serializer';",
        "import { deserializeOwner } from './serializers/owner.serializer';",
        "import type { OrganizationResponse } from './interfaces/organization.interface';",
        'import type {',
        '  OwnerResponse,',
        '  PlanName,',
        "} from './interfaces/owner.interface';",
        "import organizationFixture from './fixtures/organization.json';",
        "import ownerFixture from './fixtures/owner.json'; // the fixture of the spec",
      ].join('\n'),
    );
    // The suite of the generated model comes from the spec.
    expect(suite).not.toContain('is the suite of an earlier run');
    expect(suite).toContain('expect(deserialized.displayName).toEqual(fixture.display_name);');

    writeGenerated(root, files);
    expect(typecheckSuite(root, SPEC_FILE)).toBe('');
    const { passed, failed } = await runSuite(root, SPEC_FILE);
    expect(failed).toEqual([]);
    expect(passed).toHaveLength(2);

    // The next run reads the file that this run wrote, and writes it again.
    setActiveLiveSurface(emptyLiveSurface());
    const again = sdk(suite);
    expect(contentOf(generate(spec, again.ctx), SPEC_FILE)).toBe(suite);
  });

  it('writes no suite for a protected type that has none', () => {
    const { ctx } = sdk(existingSuiteFile([]));
    const suite = contentOf(generate(spec, ctx), SPEC_FILE);
    expect(suite).toContain("describe('OrganizationSerializer'");
    expect(suite).not.toContain('Owner');
  });

  it('imports once a name that a generated suite imports too', () => {
    const lines = [
      "describe('OwnerSerializer', () => {",
      "  it('reads both fixtures', () => {",
      '    expect(deserializeOwner(ownerFixture as OwnerResponse<PlanName>).id).not.toEqual(',
      '      deserializeOrganization(organizationFixture as OrganizationResponse).id,',
      '    );',
      '  });',
      '});',
    ];
    const { ctx } = sdk(existingSuiteFile(lines));
    const suite = contentOf(generate(spec, ctx), SPEC_FILE);
    for (const name of ['deserializeOrganization', 'OrganizationResponse', 'organizationFixture', 'ownerFixture']) {
      const statements = suite.split('\n').filter((line) => line.startsWith('import') && line.includes(name));
      expect(statements, name).toHaveLength(1);
    }
  });

  it('leaves a suite in an ignore region to the engine', () => {
    const { ctx } = sdk(existingSuiteFile(['// @oagen-ignore-start', ...ownerSuite, '// @oagen-ignore-end']));
    // The engine puts the region and its imports back when it writes the file.
    expect(contentOf(generate(spec, ctx), SPEC_FILE)).not.toContain('Owner');
  });
});

describe('the suites and the imports of an existing suite file', () => {
  const file = [
    "import defaultFixture, { helper as renamed, type Shape } from './fixtures';",
    "import * as serializers from './serializers';",
    "import './setup';",
    'import {',
    '  deserializeLong,',
    '  serializeLong,',
    "} from './serializers/long.serializer';",
    '',
    "describe('LongSerializer', () => {",
    "  it('round-trips', () => {",
    '    expect(serializeLong(deserializeLong(defaultFixture as Shape))).toEqual(renamed(defaultFixture));',
    '  });',
    '});',
    '',
    "describe('ShortSerializer', () => {});",
    '',
    "describe('NamespaceSerializer', () => {",
    '  serializers.deserializeShort({});',
    '});',
    '',
    "describe('OpenSerializer', () => {",
  ].join('\n');

  it('reads each suite to the end of its block', () => {
    const { suites } = parsePriorSerializerSuites(file);
    expect([...suites.keys()]).toEqual(['LongSerializer', 'ShortSerializer', 'NamespaceSerializer'].map(typeName));
    expect(suites.get('Long')).toHaveLength(5);
    expect(suites.get('Short')).toEqual(["describe('ShortSerializer', () => {});"]);
    // A block with no end is no suite.
    expect(suites.has('Open')).toBe(false);
  });

  it('gives the statements that a suite uses, with the names that it uses', () => {
    const prior = parsePriorSerializerSuites(file);
    const declared = new Set(['serializeLong']);
    const statements = importsForSuite(prior.suites.get('Long')!, prior, declared).map((s) => s.text);
    expect(statements).toEqual([
      // Each name of the statement is in use, so the statement keeps its text.
      "import defaultFixture, { helper as renamed, type Shape } from './fixtures';",
      // `serializeLong` has an import already.
      "import { deserializeLong } from './serializers/long.serializer';",
    ]);
    expect([...declared].sort()).toEqual(['Shape', 'defaultFixture', 'deserializeLong', 'renamed', 'serializeLong']);

    expect(importsForSuite(prior.suites.get('Namespace')!, prior, new Set()).map((s) => s.text)).toEqual([
      "import * as serializers from './serializers';",
    ]);
    expect(importsForSuite(prior.suites.get('Short')!, prior, new Set())).toEqual([]);
  });
});

describe('an existing suite file with hand edits', () => {
  const names = (content: string, suite: string) => {
    const prior = parsePriorSerializerSuites(content);
    return importsForSuite(prior.suites.get(suite)!, prior, new Set()).map((statement) => statement.text);
  };
  const suite = (...body: string[]) => ["describe('OwnerSerializer', () => {", ...body, '});'];

  it('reads an import that has a comment', () => {
    const content = [
      "import ownerFixture from './fixtures/owner.json'; // custom fixture",
      'import {',
      "  deserializeOwner, // it's the custom serializer; keep it",
      '  /* "unused" */ serializeOwner,',
      "} from './serializers/owner.serializer'; /* hand-written */",
      "import legacy = require('./fixtures/legacy.json'); // no default export",
      ...suite('  deserializeOwner({ ...ownerFixture, ...legacy });'),
    ].join('\n');
    expect(names(content, 'Owner')).toEqual([
      // A statement that the suite uses in full keeps its comment.
      "import ownerFixture from './fixtures/owner.json'; // custom fixture",
      "import { deserializeOwner } from './serializers/owner.serializer';",
      "import legacy = require('./fixtures/legacy.json'); // no default export",
    ]);
  });

  it('keeps the comment above a suite, and each import that brings in no name', () => {
    const content = [
      '// This file is auto-generated by oagen. Do not edit.',
      '',
      "import './setup'; // custom matchers",
      "import ownerFixture from './fixtures/owner.json';",
      '',
      "describe('OtherSerializer', () => {});",
      '',
      '/**',
      ' * The suite of the custom serializer.',
      ' */',
      '// eslint-disable-next-line jest/no-disabled-tests',
      ...suite('  expect(ownerFixture).toBeDefined();'),
    ].join('\n');
    const prior = parsePriorSerializerSuites(content);
    expect(prior.suites.get('Owner')?.slice(0, 5)).toEqual([
      '/**',
      ' * The suite of the custom serializer.',
      ' */',
      '// eslint-disable-next-line jest/no-disabled-tests',
      "describe('OwnerSerializer', () => {",
    ]);
    expect(prior.suites.get('Other')).toEqual(["describe('OtherSerializer', () => {});"]);
    expect(prior.sideEffectImports).toEqual(["import './setup'; // custom matchers"]);
    expect(prior.imports.map((statement) => statement.text)).toEqual([
      "import ownerFixture from './fixtures/owner.json';",
    ]);
  });

  it('does not take a property for a reference to an import', () => {
    const content = [
      "import ownerFixture from './fixtures/owner.json';",
      "import id from './fixtures/id.json';",
      ...suite('  expect(ownerFixture.id).toBeDefined();', '  expect(ownerFixture?.id).toBeDefined();'),
    ].join('\n');
    expect(names(content, 'Owner')).toEqual(["import ownerFixture from './fixtures/owner.json';"]);
  });

  it('reads a suite with a modifier, and a file with Windows line ends', () => {
    const content = [
      "import ownerFixture from './fixtures/owner.json';",
      "describe.skip('OwnerSerializer', () => {",
      '  expect(ownerFixture).toBeDefined();',
      '});',
    ].join('\r\n');
    const prior = parsePriorSerializerSuites(content);
    expect(prior.suites.get('Owner')).toEqual([
      "describe.skip('OwnerSerializer', () => {",
      '  expect(ownerFixture).toBeDefined();',
      '});',
    ]);
    expect(names(content, 'Owner')).toEqual(["import ownerFixture from './fixtures/owner.json';"]);
  });

  it('reads to the end of a suite that has `});` in the text of a template literal', () => {
    const block = suite(
      "  it('keeps the source', () => {",
      '    expect(render(ownerFixture)).toEqual(`',
      'describe(${ownerFixture.id}, () => {',
      '});',
      '`);',
      '  });',
    );
    const content = [...block, '', "describe('OtherSerializer', () => {", '});'].join('\n');
    const prior = parsePriorSerializerSuites(content);
    expect(prior.suites.get('Owner')).toEqual(block);
    expect(prior.suites.get('Other')).toEqual(["describe('OtherSerializer', () => {", '});']);
  });

  it('does not join a suite with no end to the suite that follows it', () => {
    const content = [
      "describe('OwnerSerializer', () => {",
      "  it('has no end', () => {",
      '',
      "describe('OtherSerializer', () => {",
      '});',
    ].join('\n');
    const prior = parsePriorSerializerSuites(content);
    expect(prior.suites.has('Owner')).toBe(false);
    expect(prior.suites.get('Other')).toEqual(["describe('OtherSerializer', () => {", '});']);
  });

  it('uses the first end of a suite whose brackets it cannot pair', () => {
    // A regular expression literal with a bracket.
    const block = suite('  expect(ownerFixture.id).toMatch(/\\(/);');
    const prior = parsePriorSerializerSuites(
      [...block, '', ...suite().map((l) => l.replace('Owner', 'Other'))].join('\n'),
    );
    expect(prior.suites.get('Owner')).toEqual(block);
    expect(prior.suites.has('Other')).toBe(true);
  });
});

function typeName(suite: string): string {
  return suite.replace(/Serializer$/, '');
}
