import { describe, it, expect, beforeEach } from 'vitest';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, Operation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { dotnetEmitter } from '../../src/dotnet/index.js';
import { discriminatedUnions } from '../../src/dotnet/type-map.js';

// The converter of a discriminated base names the class of the base and the
// class of each variant (`new BotDetection()`), and each variant class extends
// the base class. The emitter makes a model an alias of a model that has the
// same fields, and writes no class for the alias. A member of a discriminated
// family must not be a part of that: the converter then names a class that
// the SDK does not have, and the SDK does not compile.

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const literal = (value: string): TypeRef => ({ kind: 'literal', value });

const botFields = (): Model['fields'] => [
  { name: 'summary', type: string, required: true },
  { name: 'control', type: literal('bot_detection'), required: true },
  { name: 'score', type: integer, required: true },
];
const repeatFields = (): Model['fields'] => [
  { name: 'summary', type: string, required: true },
  { name: 'control', type: literal('repeat_sign_up'), required: true },
  { name: 'prior_sign_ups', type: integer, required: true },
];

const evidence: Model = {
  name: 'Evidence',
  fields: [{ name: 'summary', type: string, required: true }],
  discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' } },
};
const botDetection: Model = { name: 'BotDetection', fields: botFields() };
const repeatSignUp: Model = { name: 'RepeatSignUp', fields: repeatFields() };

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    name: 'getDetection',
    httpMethod: 'get',
    path: '/radar/detections',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: ref('Detection'),
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

function makeSpec(models: Model[], services: Service[]): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

function emit(
  models: Model[],
  services: Service[],
): { models: GeneratedFile[]; resources: GeneratedFile[]; tests: GeneratedFile[] } {
  const spec = makeSpec(models, services);
  const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };
  return {
    models: dotnetEmitter.generateModels(models, ctx),
    resources: dotnetEmitter.generateResources(services, ctx),
    tests: dotnetEmitter.generateTests(spec, ctx),
  };
}

function content(files: GeneratedFile[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} in ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}

const ENTITIES = 'src/WorkOS.net/Entities';
const UTILITIES = 'src/WorkOS.net/Client/Utilities';
const RADAR = 'src/WorkOS.net/Services/Radar/RadarService.cs';

/** The classes that `files` declare in `Entities/`. */
function entityClasses(files: GeneratedFile[]): string[] {
  return files
    .filter((f) => f.path.startsWith(`${ENTITIES}/`))
    .map((f) => f.path.slice(ENTITIES.length + 1, -'.cs'.length))
    .sort();
}

/** The classes that the converter of `base` makes or names. */
function converterClasses(files: GeneratedFile[], base: string): string[] {
  const converter = content(files, `${UTILITIES}/${base}DiscriminatorConverter.cs`);
  return [
    ...new Set([
      ...[...converter.matchAll(/target = new (\w+)\(\);/g)].map((match) => match[1]!),
      ...[...converter.matchAll(/typeof\((\w+)\)\.IsAssignableFrom/g)].map((match) => match[1]!),
    ]),
  ].sort();
}

describe('dotnet: a model with the same fields as a member of a discriminated family', () => {
  beforeEach(() => {
    discriminatedUnions.clear();
  });

  // `ABotDetection` has the fields of the variant `BotDetection`, `AEvidence`
  // has the fields of the base `Evidence`, and `ZRepeat` has the fields of the
  // variant `RepeatSignUp`. The first two names sort before the family member,
  // and the last one sorts after it.
  const detection: Model = {
    name: 'Detection',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'evidence', type: { kind: 'nullable', inner: ref('Evidence') }, required: true },
      { name: 'other', type: ref('ABotDetection'), required: true },
      { name: 'simple', type: ref('AEvidence'), required: true },
      { name: 'last', type: ref('ZRepeat'), required: true },
      { name: 'first_plain', type: ref('PlainA'), required: true },
      { name: 'second_plain', type: ref('PlainB'), required: true },
    ],
  };
  const models: Model[] = [
    detection,
    evidence,
    botDetection,
    repeatSignUp,
    { name: 'ABotDetection', fields: botFields() },
    { name: 'AEvidence', fields: [{ name: 'summary', type: string, required: true }] },
    { name: 'ZRepeat', fields: repeatFields() },
    { name: 'PlainA', fields: [{ name: 'label', type: string, required: true }] },
    { name: 'PlainB', fields: [{ name: 'label', type: string, required: true }] },
  ];
  const idParam = [{ name: 'id', type: string, required: true }];
  const services: Service[] = [
    {
      name: 'Radar',
      operations: [
        makeOp({ name: 'getDetection', path: '/radar/detections/{id}', pathParams: idParam }),
        makeOp({ name: 'getEvidence', path: '/radar/evidence/{id}', pathParams: idParam, response: ref('Evidence') }),
        makeOp({ name: 'getBot', path: '/radar/bots/{id}', pathParams: idParam, response: ref('BotDetection') }),
      ],
    },
  ];

  it('writes the class of each member of the family, and the class of each model that has the same fields', () => {
    const files = emit(models, services).models;
    expect(entityClasses(files)).toEqual([
      'ABotDetection',
      'AEvidence',
      'BotDetection',
      'Detection',
      'Evidence',
      // `PlainB` is an alias of `PlainA`: two models in no family still become one class.
      'PlainA',
      'RepeatSignUp',
      'ZRepeat',
    ]);
  });

  it('writes a class for each class that the converter names', () => {
    const files = emit(models, services).models;
    const named = converterClasses(files, 'Evidence');
    expect(named).toEqual(['BotDetection', 'Evidence', 'RepeatSignUp']);
    expect(entityClasses(files)).toEqual(expect.arrayContaining(named));
  });

  it('keeps the inheritance and the converter of the family', () => {
    const files = emit(models, services).models;
    expect(content(files, `${ENTITIES}/Evidence.cs`)).toContain(
      '[Newtonsoft.Json.JsonConverter(typeof(EvidenceDiscriminatorConverter))]\n    public class Evidence\n',
    );
    expect(content(files, `${ENTITIES}/BotDetection.cs`)).toContain('public class BotDetection : Evidence');
    expect(content(files, `${ENTITIES}/RepeatSignUp.cs`)).toContain('public class RepeatSignUp : Evidence');
    // A model that has the same fields is no part of the family.
    expect(content(files, `${ENTITIES}/ABotDetection.cs`)).toContain('public class ABotDetection\n');
    expect(content(files, `${ENTITIES}/AEvidence.cs`)).toContain('public class AEvidence\n');
    expect(content(files, `${ENTITIES}/AEvidence.cs`)).not.toContain('JsonConverter');
    expect(content(files, `${ENTITIES}/ZRepeat.cs`)).toContain('public class ZRepeat\n');
  });

  it('keeps the type of each reference', () => {
    const detectionClass = content(emit(models, services).models, `${ENTITIES}/Detection.cs`);
    // The base class has the converter. `AEvidence` has no converter, so this
    // type must not change.
    expect(detectionClass).toContain('public Evidence? Evidence { get; set; }');
    expect(detectionClass).toContain('public ABotDetection Other { get; set; } = default!;');
    expect(detectionClass).toContain('public AEvidence Simple { get; set; } = default!;');
    expect(detectionClass).toContain('public ZRepeat Last { get; set; } = default!;');
    expect(detectionClass).toContain('public PlainA FirstPlain { get; set; } = default!;');
    expect(detectionClass).toContain('public PlainA SecondPlain { get; set; } = default!;');
  });

  it('names the same classes in the service and in its test', () => {
    const { resources, tests } = emit(models, services);
    const radar = content(resources, RADAR);
    expect(radar).toContain('return await this.GetAsync<Evidence>(');
    expect(radar).toContain('return await this.GetAsync<BotDetection>(');
    expect(radar).not.toContain('AEvidence');
    expect(radar).not.toContain('ABotDetection');

    const radarTest = content(tests, 'test/WorkOSTests/Tests/RadarServiceTest.cs');
    expect(radarTest).not.toContain('AEvidence');
    expect(radarTest).not.toContain('ABotDetection');
    // The test of the variants reads each variant through the base class.
    const variantsTest = content(tests, 'test/WorkOSTests/Tests/EvidenceVariantsTest.cs');
    expect(variantsTest).toContain('AssertVariant<BotDetection>("testdata/bot_detection.json");');
    expect(variantsTest).toContain('AssertVariant<RepeatSignUp>("testdata/repeat_sign_up.json");');
  });
});

describe('dotnet: a variant that is the body of a request also', () => {
  beforeEach(() => {
    discriminatedUnions.clear();
  });

  // No field and no response refers to `RepeatSignUp`: only the mapping of
  // `Evidence` and the request body of `report` do. The emitter writes no
  // class for a model that is a request body only, because the options class
  // of the operation has its fields. The converter of `Evidence` names the
  // class, so the emitter must write it.
  const models: Model[] = [
    {
      name: 'Detection',
      fields: [
        { name: 'id', type: string, required: true },
        { name: 'evidence', type: ref('Evidence'), required: true },
      ],
    },
    evidence,
    botDetection,
    repeatSignUp,
    { name: 'Note', fields: [{ name: 'text', type: string, required: true }] },
  ];
  const services: Service[] = [
    {
      name: 'Radar',
      operations: [
        makeOp({ name: 'getDetection' }),
        makeOp({ name: 'report', httpMethod: 'post', path: '/radar/reports', requestBody: ref('RepeatSignUp') }),
        makeOp({ name: 'addNote', httpMethod: 'post', path: '/radar/notes', requestBody: ref('Note') }),
      ],
    },
  ];

  it('writes the class that the converter names', () => {
    const files = emit(models, services).models;
    expect(converterClasses(files, 'Evidence')).toEqual(['BotDetection', 'Evidence', 'RepeatSignUp']);
    expect(content(files, `${ENTITIES}/RepeatSignUp.cs`)).toContain('public class RepeatSignUp : Evidence');
    // A model that is a request body only, and in no family, still has no class.
    expect(entityClasses(files)).toEqual(['BotDetection', 'Detection', 'Evidence', 'RepeatSignUp']);
  });
});
