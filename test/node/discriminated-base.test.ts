import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, Operation, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { nodeEmitter } from '../../src/node/index.js';
import { generateModelsAndSerializers } from '../../src/node/models.js';
import { generateResources } from '../../src/node/resources.js';
import { generateTests as generateTestFiles } from '../../src/node/tests.js';
import { initTempRepo } from '../shared/git.js';

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary }, { discriminator: control, oneOf }]`: its IR
// model has the base field only. `RepeatSignUpDetails` is the same shape with
// no base field, and a variant of `Evidence` refers to it. The SDK must decode
// a reference to one of them to the interface of the variant.

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const dateTime: TypeRef = { kind: 'primitive', type: 'string', format: 'date-time' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const literal = (value: string): TypeRef => ({ kind: 'literal', value });

const detection: Model = {
  name: 'Detection',
  fields: [
    { name: 'id', type: string, required: true },
    { name: 'evidence', type: { kind: 'nullable', inner: ref('Evidence') }, required: true },
    { name: 'history', type: { kind: 'array', items: ref('Evidence') }, required: false },
    { name: 'by_control', type: { kind: 'map', valueType: ref('Evidence') }, required: false },
    {
      name: 'earlier',
      type: { kind: 'array', items: { kind: 'nullable', inner: ref('Evidence') } },
      required: false,
    },
  ],
};
const evidence: Model = {
  name: 'Evidence',
  description: 'Why the control fired.',
  fields: [{ name: 'summary', type: string, required: true }],
  discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' } },
};
const botDetection: Model = {
  name: 'BotDetection',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'control', type: literal('bot_detection'), required: true },
    { name: 'details', type: ref('BotDetails'), required: true },
  ],
};
const botDetails: Model = {
  name: 'BotDetails',
  fields: [
    { name: 'risk_score', type: integer, required: true },
    { name: 'seen_at', type: dateTime, required: true },
    // Items that are a nullable model, as `also_matched_lists` of the Radar spec.
    {
      name: 'matched_lists',
      type: { kind: 'array', items: { kind: 'nullable', inner: ref('List') } },
      required: false,
    },
  ],
};
const list: Model = {
  name: 'List',
  fields: [
    { name: 'list_name', type: string, required: true },
    { name: 'created_at', type: dateTime, required: true },
  ],
};
const repeatSignUp: Model = {
  name: 'RepeatSignUp',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'control', type: literal('repeat_sign_up'), required: true },
    { name: 'details', type: ref('RepeatSignUpDetails'), required: true },
  ],
};
const repeatSignUpDetails: Model = {
  name: 'RepeatSignUpDetails',
  fields: [],
  discriminator: {
    property: 'matched_on',
    mapping: { email: 'RepeatSignUpDetailsEmail', normalized_email: 'NormalizedEmail' },
  },
};
const repeatSignUpDetailsEmail: Model = {
  name: 'RepeatSignUpDetailsEmail',
  fields: [
    { name: 'matched_on', type: literal('email'), required: true },
    { name: 'prior_sign_ups', type: integer, required: true },
    { name: 'window_days', type: integer, required: true },
  ],
};
const normalizedEmail: Model = {
  name: 'NormalizedEmail',
  fields: [
    { name: 'matched_on', type: literal('normalized_email'), required: true },
    { name: 'matched_user_id', type: string, required: true },
  ],
};
/** A discriminated base that has each field of its variant: the base type loses nothing. */
const event: Model = {
  name: 'Event',
  fields: [
    { name: 'event', type: string, required: true },
    { name: 'id', type: string, required: true },
  ],
  discriminator: { property: 'event', mapping: { 'user.created': 'UserCreated' } },
};
const userCreated: Model = {
  name: 'UserCreated',
  fields: [
    { name: 'event', type: literal('user.created'), required: true },
    { name: 'id', type: string, required: true },
  ],
};
/** A base whose variants do not pin the discriminator, and two values of one variant. */
const shape: Model = {
  name: 'Shape',
  fields: [],
  discriminator: { property: 'kind', mapping: { circle: 'Round', oval: 'Round', square: 'Square' } },
};
const round: Model = {
  name: 'Round',
  fields: [
    { name: 'kind', type: string, required: true },
    { name: 'radius', type: integer, required: true },
    { name: 'drawn_at', type: dateTime, required: true },
  ],
};
const square: Model = {
  name: 'Square',
  fields: [
    { name: 'kind', type: literal('square'), required: true },
    { name: 'side', type: integer, required: true },
  ],
};

const models: Model[] = [
  detection,
  evidence,
  botDetection,
  botDetails,
  list,
  repeatSignUp,
  repeatSignUpDetails,
  repeatSignUpDetailsEmail,
  normalizedEmail,
  event,
  userCreated,
  shape,
  round,
  square,
];

const op = (name: string, opPath: string, response: TypeRef, overrides: Partial<Operation> = {}): Operation => ({
  name,
  httpMethod: 'get',
  path: opPath,
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response,
  errors: [],
  injectIdempotencyKey: false,
  ...overrides,
});

/** `Detection` is a response only. No serializer of the SDK sends it. */
const readOnlyServices = [
  {
    name: 'Radar',
    operations: [
      op('getDetection', '/radar/detections/{id}', ref('Detection'), {
        pathParams: [{ name: 'id', type: string, required: true }],
      }),
      // An operation whose response is the lossy base itself.
      op('getEvidence', '/radar/evidence', ref('Evidence')),
      op('getEvent', '/radar/event', ref('Event')),
      op('getShape', '/radar/shape', ref('Shape')),
    ],
  },
];
/** `Detection` and `Shape` are also request bodies: the SDK serializes them. */
const readWriteServices = [
  {
    name: 'Radar',
    operations: [
      ...readOnlyServices[0].operations,
      op('createDetection', '/radar/detections', ref('Detection'), {
        httpMethod: 'post',
        requestBody: ref('Detection'),
      }),
      op('createShape', '/radar/shape', ref('Shape'), { httpMethod: 'post', requestBody: ref('Shape') }),
    ],
  },
];

const makeSpec = (services: ApiSpec['services'], specModels: Model[] = models): ApiSpec => ({
  name: 'WorkOS',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services,
  models: specModels,
  enums: [],
  sdk: defaultSdkBehavior(),
});
const makeCtx = (services: ApiSpec['services'], specModels: Model[] = models): EmitterContext => ({
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec: makeSpec(services, specModels),
});

const content = (files: GeneratedFile[], filePath: string): string => {
  const file = files.find((f) => f.path === filePath);
  if (!file) throw new Error(`missing generated file: ${filePath}\n${files.map((f) => f.path).join('\n')}`);
  return file.content;
};
const iface = (files: GeneratedFile[], name: string) => content(files, `src/radar/interfaces/${name}.interface.ts`);
const serializer = (files: GeneratedFile[], name: string) =>
  content(files, `src/radar/serializers/${name}.serializer.ts`);

describe('node: a lossy discriminated base is a variant dispatcher', () => {
  const ctx = makeCtx(readOnlyServices);
  const files = nodeEmitter.generateModels(models, ctx);

  it('writes the base as the union of the interfaces of its variants', () => {
    const ts = iface(files, 'evidence');
    expect(ts).toContain("import type { BotDetection, BotDetectionResponse } from './bot-detection.interface';");
    expect(ts).toContain("import type { RepeatSignUp, RepeatSignUpResponse } from './repeat-sign-up.interface';");
    expect(ts).toContain(
      ['/** Why the control fired. */', 'export type Evidence =', '  | BotDetection', '  | RepeatSignUp;'].join('\n'),
    );
    expect(ts).toContain(
      ['export type EvidenceResponse =', '  | BotDetectionResponse', '  | RepeatSignUpResponse;'].join('\n'),
    );
    // The base is not an interface that has the base fields only.
    expect(ts).not.toContain('export interface Evidence');
    expect(ts).not.toContain('summary');
  });

  it('writes a base with no field as a union too, not as `object`', () => {
    const ts = iface(files, 'repeat-sign-up-details');
    expect(ts).toContain(
      ['export type RepeatSignUpDetails =', '  | RepeatSignUpDetailsEmail', '  | NormalizedEmail;'].join('\n'),
    );
    expect(ts).not.toContain('= object');
  });

  it('writes each variant as a full interface, with the fields that the base lacks', () => {
    const ts = iface(files, 'bot-detection');
    expect(ts).toContain(
      [
        'export interface BotDetection {',
        '  summary: string;',
        "  control: 'bot_detection';",
        '  details: BotDetails;',
        '}',
      ].join('\n'),
    );
    // The models that only a variant refers to are written too.
    expect(iface(files, 'bot-details')).toContain('  riskScore: number;');
    expect(iface(files, 'normalized-email')).toContain('  matchedUserId: string;');
  });

  it('keeps the name of the base in each reference', () => {
    const ts = iface(files, 'detection');
    expect(ts).toContain("import type { Evidence, EvidenceResponse } from './evidence.interface';");
    expect(ts).toContain('  evidence: Evidence | null;');
    expect(ts).toContain('  history?: Evidence[];');
    expect(ts).toContain('  byControl?: Record<string, Evidence>;');
    expect(ts).toContain('  earlier?: (Evidence | null)[];');
    expect(ts).toContain('  by_control?: Record<string, EvidenceResponse>;');
    // A variant refers to the nested base by its name.
    expect(iface(files, 'repeat-sign-up')).toContain('  details: RepeatSignUpDetails;');
  });

  it('selects the deserializer of the variant by the discriminator', () => {
    const ts = serializer(files, 'evidence');
    expect(ts).toContain("import { deserializeBotDetection } from './bot-detection.serializer';");
    expect(ts).toContain("import { deserializeRepeatSignUp } from './repeat-sign-up.serializer';");
    expect(ts).toContain(
      [
        'export const deserializeEvidence = (',
        '  response: EvidenceResponse,',
        '): Evidence => {',
        '  switch (response.control) {',
        "    case 'bot_detection':",
        '      return deserializeBotDetection(response);',
        "    case 'repeat_sign_up':",
        '      return deserializeRepeatSignUp(response);',
        '    default:',
        '      return response as unknown as Evidence;',
        '  }',
        '};',
      ].join('\n'),
    );
    // An unknown discriminator value is no error.
    expect(ts).not.toContain('throw');
    // A response is not serialized, so no variant has a `serialize` half.
    expect(ts).not.toContain('export const serializeEvidence');
  });

  it('decodes a field, an array item, a nullable item and a map value through the dispatcher', () => {
    const ts = serializer(files, 'detection');
    expect(ts).toContain("import { deserializeEvidence } from './evidence.serializer';");
    expect(ts).toContain('  evidence: response.evidence != null ? deserializeEvidence(response.evidence) : null,');
    expect(ts).toContain(
      '  history: response.history != null ? response.history.map(deserializeEvidence) : undefined,',
    );
    expect(ts).toContain(
      '  byControl: response.by_control != null ? Object.fromEntries(Object.entries(response.by_control).map(([key, value]) => [key, deserializeEvidence(value)] as const)) : undefined,',
    );
    expect(ts).toContain(
      '  earlier: response.earlier != null ? response.earlier.map((item) => item != null ? deserializeEvidence(item) : null) : undefined,',
    );
  });

  it('decodes the nested base of a variant, and the items of a model that a variant reaches', () => {
    expect(serializer(files, 'repeat-sign-up')).toContain(
      '  details: deserializeRepeatSignUpDetails(response.details),',
    );
    expect(serializer(files, 'repeat-sign-up-details')).toContain('  switch (response.matched_on) {');
    expect(serializer(files, 'bot-details')).toContain(
      '  matchedLists: response.matched_lists != null ? response.matched_lists.map((item) => item != null ? deserializeList(item) : null) : undefined,',
    );
  });

  it('leaves a discriminated base that loses nothing as an interface', () => {
    expect(iface(files, 'event')).toContain(
      ['export interface Event {', '  event: string;', '  id: string;'].join('\n'),
    );
    expect(serializer(files, 'event')).toContain('export const deserializeEvent = (');
    expect(serializer(files, 'event')).not.toContain('switch');
  });

  it('decodes an operation response that is the base itself', () => {
    const resources = nodeEmitter.generateResources(ctx.spec.services, ctx);
    const ts = content(resources, 'src/radar/radar.ts');
    expect(ts).toContain('deserializeEvidence(data)');
    expect(ts).toMatch(/async getEvidence\([^)]*\): Promise<Evidence>/);
  });

  it('compares the text of the discriminator when a variant does not pin it', () => {
    const ts = serializer(files, 'shape');
    expect(ts).toContain(
      [
        '  switch (String((response as any).kind)) {',
        "    case 'circle':",
        '      return deserializeRound(response as any);',
        "    case 'oval':",
        '      return deserializeRound(response as any);',
        "    case 'square':",
        '      return deserializeSquare(response as any);',
        '    default:',
        '      return response as unknown as Shape;',
      ].join('\n'),
    );
  });
});

describe('node: a variant dispatcher that the SDK also sends', () => {
  const ctx = makeCtx(readWriteServices);
  const files = nodeEmitter.generateModels(models, ctx);

  it('selects the serializer of the variant, and keeps an unknown value', () => {
    const ts = serializer(files, 'evidence');
    expect(ts).toContain(
      "import { deserializeBotDetection, serializeBotDetection } from './bot-detection.serializer';",
    );
    expect(ts).toContain(
      [
        'export const serializeEvidence = (',
        '  model: Evidence,',
        '): EvidenceResponse => {',
        '  switch (model.control) {',
        "    case 'bot_detection':",
        '      return serializeBotDetection(model);',
        "    case 'repeat_sign_up':",
        '      return serializeRepeatSignUp(model);',
        '    default:',
        '      return model as unknown as EvidenceResponse;',
        '  }',
        '};',
      ].join('\n'),
    );
  });

  it('serializes a field, an array item, a nullable item and a map value through the dispatcher', () => {
    const ts = serializer(files, 'detection');
    expect(ts).toContain('  evidence: model.evidence != null ? serializeEvidence(model.evidence) : null,');
    expect(ts).toContain('  history: model.history != null ? model.history.map(serializeEvidence) : undefined,');
    expect(ts).toContain(
      '  by_control: model.byControl != null ? Object.fromEntries(Object.entries(model.byControl).map(([key, value]) => [key, serializeEvidence(value)] as const)) : undefined,',
    );
    expect(ts).toContain(
      '  earlier: model.earlier != null ? model.earlier.map((item) => item != null ? serializeEvidence(item) : null) : undefined,',
    );
  });

  // These tests run the generated serializers.
  type Serializers = Record<string, (value: any) => any>;
  async function load(name: string): Promise<{ module: Serializers; cleanup: () => void }> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-variant-dispatch-'));
    for (const file of files) {
      const target = path.join(root, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content);
    }
    const module = (await import(
      path.join(root, 'src', 'radar', 'serializers', `${name}.serializer.ts`)
    )) as Serializers;
    return { module, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }
  const onTheWire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

  const botWire = {
    summary: 'Bot',
    control: 'bot_detection',
    details: {
      risk_score: 92,
      seen_at: '2026-01-15T12:00:00.000Z',
      matched_lists: [{ list_name: 'Tor', created_at: '2026-01-01T00:00:00.000Z' }, null],
    },
  };
  const repeatWire = {
    summary: 'Repeat',
    control: 'repeat_sign_up',
    details: { matched_on: 'email', prior_sign_ups: 3, window_days: 7 },
  };
  const unknownWire = { summary: 'New', control: 'control_of_a_newer_api', details: { some_fact: 1 } };

  it('decodes each level to the variant that its discriminator selects', async () => {
    const { module, cleanup } = await load('detection');
    try {
      const decoded = module.deserializeDetection({
        id: 'detection_01',
        evidence: repeatWire,
        history: [botWire, repeatWire],
        by_control: { bot_detection: botWire },
        earlier: [null, repeatWire],
      });
      expect(decoded.evidence).toEqual({
        summary: 'Repeat',
        control: 'repeat_sign_up',
        details: { matchedOn: 'email', priorSignUps: 3, windowDays: 7 },
      });
      const bot = {
        summary: 'Bot',
        control: 'bot_detection',
        details: {
          riskScore: 92,
          seenAt: new Date('2026-01-15T12:00:00.000Z'),
          matchedLists: [{ listName: 'Tor', createdAt: new Date('2026-01-01T00:00:00.000Z') }, null],
        },
      };
      expect(decoded.history[0]).toEqual(bot);
      expect(decoded.history[1]).toEqual(decoded.evidence);
      expect(decoded.byControl).toEqual({ bot_detection: bot });
      expect(decoded.earlier).toEqual([null, decoded.evidence]);
    } finally {
      cleanup();
    }
  });

  it('keeps the data in a round trip', async () => {
    const { module, cleanup } = await load('detection');
    try {
      const wire = {
        id: 'detection_01',
        evidence: botWire,
        history: [repeatWire, botWire],
        by_control: { repeat_sign_up: repeatWire },
        earlier: [null, botWire],
      };
      expect(onTheWire(module.serializeDetection(module.deserializeDetection(wire)))).toEqual(wire);
    } finally {
      cleanup();
    }
  });

  it('does not fail on a discriminator value that the SDK does not know, and keeps the value', async () => {
    const { module, cleanup } = await load('detection');
    try {
      const wire = { id: 'detection_01', evidence: unknownWire, history: [unknownWire, repeatWire] };
      const decoded = module.deserializeDetection(wire);
      expect(decoded.evidence).toEqual(unknownWire);
      expect(decoded.history[1].details.priorSignUps).toBe(3);
      expect(onTheWire(module.serializeDetection(decoded))).toEqual(wire);

      // The nested base: an unknown `matched_on` of a known control.
      const nested = { ...repeatWire, details: { matched_on: 'device', device_id: 'dev_1' } };
      expect(module.deserializeDetection({ id: 'd', evidence: nested }).evidence.details).toEqual({
        matched_on: 'device',
        device_id: 'dev_1',
      });
    } finally {
      cleanup();
    }
  });

  it('selects by the text of the discriminator when a variant does not pin it', async () => {
    const { module, cleanup } = await load('shape');
    try {
      const oval = { kind: 'oval', radius: 2, drawn_at: '2026-01-15T12:00:00.000Z' };
      const decoded = module.deserializeShape(oval);
      expect(decoded).toEqual({ kind: 'oval', radius: 2, drawnAt: new Date('2026-01-15T12:00:00.000Z') });
      expect(onTheWire(module.serializeShape(decoded))).toEqual(oval);
      expect(module.deserializeShape({ kind: 'square', side: 4 })).toEqual({ kind: 'square', side: 4 });
      expect(module.deserializeShape({ kind: 'star', points: 5 })).toEqual({ kind: 'star', points: 5 });
    } finally {
      cleanup();
    }
  });
});

describe('node: the fixtures and the tests of a variant dispatcher', () => {
  const fixturePath = (name: string) => `src/radar/fixtures/${name}.json`;

  function generate(existingFixtures: string[]): GeneratedFile[] {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-variant-dispatch-tests-'));
    try {
      fs.mkdirSync(path.join(root, 'src', 'radar', 'fixtures'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'workos.ts'), '// @oagen-ignore-file\nexport class WorkOS {}\n');
      for (const name of existingFixtures) fs.writeFileSync(path.join(root, fixturePath(name)), '{}\n');
      initTempRepo(root);
      const ctx = {
        ...makeCtx(readOnlyServices),
        outputDir: root,
        emitterOptions: { ownedServices: ['Radar'], regenerateOwnedTests: true },
      } as EmitterContext;
      // `generateModels` runs first in a real run. It tells the test generator which serializers exist.
      nodeEmitter.generateModels(models, ctx);
      return nodeEmitter.generateTests(ctx.spec, ctx);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('gives the base the fixture of its first variant, and each variant a fixture', () => {
    const files = generate([]);
    expect(JSON.parse(content(files, fixturePath('evidence')))).toEqual({
      summary: 'test_summary',
      control: 'bot_detection',
      details: { risk_score: 1, seen_at: '2023-01-01T00:00:00.000Z', matched_lists: [expect.any(Object)] },
    });
    expect(JSON.parse(content(files, fixturePath('repeat-sign-up-details')))).toEqual({
      matched_on: 'email',
      prior_sign_ups: 1,
      window_days: 1,
    });
    for (const name of ['bot-detection', 'repeat-sign-up', 'repeat-sign-up-details-email', 'normalized-email']) {
      expect(files.some((f) => f.path === fixturePath(name))).toBe(true);
    }
    expect(JSON.parse(content(files, fixturePath('repeat-sign-up'))).details).toEqual({
      matched_on: 'email',
      prior_sign_ups: 1,
      window_days: 1,
    });
  });

  it('tests that the dispatcher decodes its fixture and keeps an unknown value', () => {
    const files = generate(['evidence', 'repeat-sign-up-details', 'bot-detection']);
    const ts = content(files, 'src/radar/serializers.spec.ts');
    expect(ts).toContain("import { deserializeEvidence } from './serializers/evidence.serializer';");
    expect(ts).toContain("import { deserializeBotDetection } from './serializers/bot-detection.serializer';");
    expect(ts).toContain(
      [
        "describe('EvidenceSerializer', () => {",
        "  it('deserializes correctly', () => {",
        '    const fixture = evidenceFixture as EvidenceResponse;',
        '    const deserialized = deserializeEvidence(fixture);',
        '    expect(deserialized.summary).toEqual(fixture.summary);',
        '  });',
        '',
        "  it('keeps a value with an unknown control', () => {",
        "    const fixture = { ...evidenceFixture, control: 'unknown' } as unknown as EvidenceResponse;",
        '    expect(deserializeEvidence(fixture)).toEqual(fixture);',
        '  });',
        '});',
      ].join('\n'),
    );
    // A base with no field of its own has a test too.
    expect(ts).toContain("  it('keeps a value with an unknown matched_on', () => {");
    // Shape's fixture is new in this run. Its dispatcher gets the same coverage.
    expect(ts).toContain("  it('keeps a value with an unknown kind', () => {");
    expect(ts).toEqual(content(generate([]), 'src/radar/serializers.spec.ts'));
    // A variant is an ordinary model: it has no such test.
    expect(ts).toContain("describe('BotDetectionSerializer', () => {");
    expect(ts.match(/keeps a value with an unknown/g)).toHaveLength(3);
  });
});

describe('node: a spec that has no lossy discriminated base', () => {
  const plain = [event, userCreated];
  const services = [{ name: 'Radar', operations: [op('getEvent', '/radar/event', ref('Event'))] }];
  const strip = (files: GeneratedFile[]) => files.map((f) => ({ path: f.path, content: f.content.trimEnd() }));

  /** Runs `check` with a context that has an SDK directory, so that the emitter also writes the tests of `Radar`. */
  function withSdkDirectory(
    specServices: ApiSpec['services'],
    specModels: Model[],
    check: (ctx: EmitterContext) => void,
  ): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-variant-dispatch-plain-'));
    try {
      fs.mkdirSync(path.join(root, 'src', 'radar', 'fixtures'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'workos.ts'), '// @oagen-ignore-file\nexport class WorkOS {}\n');
      initTempRepo(root);
      check({
        ...makeCtx(specServices, specModels),
        outputDir: root,
        emitterOptions: { ownedServices: ['Radar'], regenerateOwnedTests: true },
      } as EmitterContext);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('gives the same output as the generators with no dispatcher step', () => {
    withSdkDirectory(services, plain, (ctx) => {
      const viaEmitter = {
        models: nodeEmitter.generateModels(plain, ctx),
        resources: nodeEmitter.generateResources(services, ctx),
        tests: nodeEmitter.generateTests(ctx.spec, ctx),
      };
      expect(strip(viaEmitter.models)).toEqual(strip(generateModelsAndSerializers(plain, ctx)));
      expect(strip(viaEmitter.resources)).toEqual(strip(generateResources(services, ctx)));
      expect(strip(viaEmitter.tests)).toEqual(strip(generateTestFiles(ctx.spec, ctx)));
      // Each comparison reads files: an empty list on the two sides proves nothing.
      for (const files of Object.values(viaEmitter)) expect(files.length).toBeGreaterThan(0);
    });
  });

  it('gives a different output for a spec that has a lossy base, so the comparison can fail', () => {
    withSdkDirectory(readOnlyServices, models, (ctx) => {
      const viaEmitter = strip(nodeEmitter.generateModels(models, ctx));
      expect(viaEmitter).not.toEqual(strip(generateModelsAndSerializers(models, ctx)));
    });
  });

  it('writes a discriminated base that loses nothing as an interface, with no file for its variant', () => {
    const files = nodeEmitter.generateModels(plain, makeCtx(services, plain));
    expect(files.map((f) => f.path).sort()).toEqual([
      'src/radar/interfaces/event.interface.ts',
      'src/radar/serializers/event.serializer.ts',
      'src/radar/serializers/index.ts',
    ]);
    expect(content(files, 'src/radar/interfaces/event.interface.ts')).toContain('export interface Event {');
  });
});
