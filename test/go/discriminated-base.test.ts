import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  ApiSpec,
  EmitterContext,
  GeneratedFile,
  Model,
  Operation,
  ResolvedOperation,
  Service,
  TypeRef,
} from '@workos/oagen';
import { defaultSdkBehavior, toSnakeCase } from '@workos/oagen';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { goEmitter } from '../../src/index.js';
import { generateModels } from '../../src/go/models.js';
import { generateResources } from '../../src/go/resources.js';
import { generateTests } from '../../src/go/tests.js';

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary }, { discriminator: control, oneOf }]`: its IR
// model has the base field only. `RepeatSignUpDetails` is the same shape with
// no base field, and a variant of `Evidence` refers to it. The emitter must
// decode a reference to one of them into the struct of the variant. Go has no
// sum type, so the reference gets a wrapper in `unions.go`, as `ApiKey.owner`
// does.

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const literal = (value: string): TypeRef => ({ kind: 'literal', value });

const detection: Model = {
  name: 'Detection',
  fields: [
    { name: 'id', type: string, required: true },
    { name: 'evidence', type: { kind: 'nullable', inner: ref('Evidence') }, required: true },
    { name: 'history', type: { kind: 'array', items: ref('Evidence') }, required: false },
    { name: 'by_control', type: { kind: 'map', valueType: ref('Evidence') }, required: false },
  ],
};
const evidence: Model = {
  name: 'Evidence',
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
const botDetails: Model = { name: 'BotDetails', fields: [{ name: 'score', type: integer, required: true }] };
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
  ],
};
const normalizedEmail: Model = {
  name: 'NormalizedEmail',
  fields: [
    { name: 'matched_on', type: literal('normalized_email'), required: true },
    { name: 'matched_user_id', type: string, required: true },
  ],
};
/** A discriminated base that has each field of its variant: the base struct loses nothing. */
const event: Model = {
  name: 'Event',
  fields: [
    { name: 'event', type: string, required: true },
    { name: 'id', type: string, required: true },
  ],
  discriminator: { property: 'event', mapping: { 'detection.created': 'DetectionCreated' } },
};
const detectionCreated: Model = {
  name: 'DetectionCreated',
  fields: [
    { name: 'event', type: literal('detection.created'), required: true },
    { name: 'id', type: string, required: true },
  ],
};

const radarModels: Model[] = [
  detection,
  evidence,
  botDetection,
  botDetails,
  repeatSignUp,
  repeatSignUpDetails,
  repeatSignUpDetailsEmail,
  normalizedEmail,
  event,
  detectionCreated,
];

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    name: 'getDetection',
    httpMethod: 'get',
    path: '/radar/detections/{id}',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    requestBody: undefined,
    response: ref('Detection'),
    errors: [],
    injectIdempotencyKey: false,
    ...overrides,
  };
}

const idParam = [{ name: 'id', type: string, required: true }];
const getDetection = makeOp({ pathParams: idParam });
const getEvidence = makeOp({
  name: 'getEvidence',
  path: '/radar/evidence/{id}',
  pathParams: idParam,
  response: ref('Evidence'),
});
const listEvidence = makeOp({
  name: 'listEvidence',
  path: '/radar/evidence',
  response: { kind: 'array', items: ref('Evidence') },
  pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Evidence') },
});
const allEvidence = makeOp({
  name: 'allEvidence',
  path: '/radar/all_evidence',
  response: { kind: 'array', items: ref('Evidence') },
});
const getEvent = makeOp({ name: 'getEvent', path: '/radar/events/{id}', pathParams: idParam, response: ref('Event') });

const radarServices: Service[] = [
  { name: 'Radar', operations: [getDetection, getEvidence, listEvidence, allEvidence, getEvent] },
];

/** The resolved operations of `services`, as the engine gives them to a run. */
function resolve(services: Service[]): ResolvedOperation[] {
  return services.flatMap((service) =>
    service.operations.map((operation) => ({
      operation,
      service,
      methodName: toSnakeCase(operation.name),
      mountOn: service.name,
      defaults: {},
      inferFromClient: [],
      urlBuilder: false,
    })),
  );
}

function contextFor(models: Model[], services: Service[], overrides: Partial<EmitterContext> = {}): EmitterContext {
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    resolvedOperations: resolve(services),
    ...overrides,
  };
}

/** Run the entry points of the emitter with one context, in the sequence of a generation run. */
function emit(
  models: Model[] = radarModels,
  services: Service[] = radarServices,
  overrides: Partial<EmitterContext> = {},
): Map<string, string> {
  const ctx = contextFor(models, services, overrides);
  const files: GeneratedFile[] = [
    ...goEmitter.generateModels(models, ctx),
    ...goEmitter.generateResources(services, ctx),
    ...goEmitter.generateTests(ctx.spec, ctx),
  ];
  return new Map(files.map((f) => [f.path, f.content]));
}

/** The struct block of one type in a generated Go file. */
function structOf(go: string, name: string): string {
  const match = go.match(new RegExp(`type ${name} struct \\{[^}]*\\}`));
  return match ? match[0] : '';
}

/** The source of one generated Go function, from its signature to its closing brace. */
function goFunc(go: string, signatureStart: string): string {
  const start = go.indexOf(signatureStart);
  if (start === -1) throw new Error(`no function starts with ${signatureStart}`);
  const end = go.indexOf('\n}\n', start);
  return go.slice(start, end === -1 ? undefined : end + 2);
}

describe('go: a reference to a lossy discriminated base', () => {
  describe('in models.go', () => {
    const models = emit().get('models.go')!;

    it('gives a nullable field, an array item and a map value the type of the wrapper', () => {
      const struct = structOf(models, 'Detection');
      expect(struct).toContain('\tEvidence *EvidenceUnion `json:"evidence"`');
      expect(struct).toContain('\tHistory []*EvidenceUnion `json:"history,omitzero"`');
      expect(struct).toContain('\tByControl map[string]*EvidenceUnion `json:"by_control,omitzero"`');
    });

    it('gives the field of a variant that refers to a second base the wrapper of that base', () => {
      expect(structOf(models, 'RepeatSignUp')).toContain('\tDetails *RepeatSignUpDetailsUnion `json:"details"`');
    });

    it('keeps the struct of each variant, with its own fields only', () => {
      const bot = structOf(models, 'BotDetection');
      expect(bot).toContain('\tSummary string `json:"summary"`');
      expect(bot).toContain('\tControl string `json:"control"`');
      expect(bot).toContain('\tDetails *BotDetails `json:"details"`');
      // The variants have a `details` field of different types. No variant is
      // the merged struct of the others.
      expect(bot).not.toContain('RepeatSignUpDetails');
      expect(structOf(models, 'RepeatSignUpDetailsEmail')).toContain('\tPriorSignUps int `json:"prior_sign_ups"`');
      expect(structOf(models, 'NormalizedEmail')).toContain('\tMatchedUserID string `json:"matched_user_id"`');
    });

    it('declares no struct for a base that no type refers to', () => {
      expect(models).not.toMatch(/^type Evidence struct/m);
      expect(models).not.toMatch(/^type RepeatSignUpDetails struct/m);
      expect(models).not.toMatch(/\*Evidence\b/);
      expect(models).not.toMatch(/\*RepeatSignUpDetails\b/);
    });
  });

  describe('in unions.go', () => {
    const unions = emit().get('unions.go')!;

    it('names the wrapper after the base, not after the first variant', () => {
      expect(unions).toContain('// EvidenceUnion is a discriminated union: exactly one variant pointer is set,');
      expect(unions).toContain('// RepeatSignUpDetailsUnion is a discriminated union:');
      expect(unions).not.toContain('BotDetectionUnion');
    });

    it('gives each value of the discriminator an arm of the type of its variant', () => {
      const struct = structOf(unions, 'EvidenceUnion');
      expect(struct).toContain('\tControl EvidenceUnionControl `json:"control"`');
      expect(struct).toContain('\tBotDetection *BotDetection `json:"-"`');
      expect(struct).toContain('\tRepeatSignUp *RepeatSignUp `json:"-"`');
      expect(unions).toContain('\tEvidenceUnionControlRepeatSignUp EvidenceUnionControl = "repeat_sign_up"');

      const details = structOf(unions, 'RepeatSignUpDetailsUnion');
      expect(details).toContain('\tMatchedOn RepeatSignUpDetailsUnionMatchedOn `json:"matched_on"`');
      expect(details).toContain('\tEmail *RepeatSignUpDetailsEmail `json:"-"`');
      expect(details).toContain('\tNormalizedEmail *NormalizedEmail `json:"-"`');
    });

    it('decodes the payload into the variant that the discriminator selects', () => {
      const unmarshal = goFunc(unions, 'func (u *EvidenceUnion) UnmarshalJSON(data []byte) error {');
      expect(unmarshal).toContain(
        [
          '\tcase EvidenceUnionControlRepeatSignUp:',
          '\t\tvar v RepeatSignUp',
          '\t\tif err := json.Unmarshal(data, &v); err != nil {',
          '\t\t\treturn err',
          '\t\t}',
          '\t\tu.RepeatSignUp = &v',
        ].join('\n'),
      );
    });

    it('keeps the payload of an unknown value of the discriminator, with no error', () => {
      const unmarshal = goFunc(unions, 'func (u *EvidenceUnion) UnmarshalJSON(data []byte) error {');
      expect(unmarshal).toContain('\tdefault:\n\t\tu.raw = append(json.RawMessage(nil), data...)');
      const marshal = goFunc(unions, 'func (u EvidenceUnion) MarshalJSON() ([]byte, error) {');
      expect(marshal).toContain('\tif len(u.raw) > 0 {\n\t\treturn u.raw, nil');
    });

    it('writes the discriminator of the variant that it encodes', () => {
      const marshal = goFunc(unions, 'func (u EvidenceUnion) MarshalJSON() ([]byte, error) {');
      expect(marshal).toContain(
        'return marshalUnionVariant(u.RepeatSignUp, "control", string(EvidenceUnionControlRepeatSignUp))',
      );
    });

    it('writes the wrapper of a base that only an operation returns', () => {
      const models = radarModels.filter((model) => model !== detection);
      const files = emit(models, [{ name: 'Radar', operations: [getEvidence] }]);
      expect(files.get('unions.go')).toContain('type EvidenceUnion struct {');
      expect(files.get('radar.go')).toContain('opts ...RequestOption) (*EvidenceUnion, error) {');
      expect(files.get('models.go')).not.toMatch(/^type Evidence struct/m);
    });

    it('gives each of two bases that have the same variants the wrapper of its name', () => {
      const legacy: Model = { ...evidence, name: 'LegacyEvidence' };
      const report: Model = {
        name: 'Report',
        fields: [{ name: 'evidence', type: ref('LegacyEvidence'), required: true }],
      };
      const files = emit([...radarModels, legacy, report]);
      expect(structOf(files.get('models.go')!, 'Report')).toContain(
        '\tEvidence *LegacyEvidenceUnion `json:"evidence"`',
      );
      // One struct holds the variants: the two wrappers are one Go type.
      expect(files.get('unions.go')).toContain('type LegacyEvidenceUnion = EvidenceUnion');
      expect(files.get('unions.go')!.match(/^type EvidenceUnion struct \{$/gm)).toHaveLength(1);
    });
  });

  describe('in an operation', () => {
    const radar = emit().get('radar.go')!;

    it('decodes the response into the wrapper', () => {
      const method = goFunc(radar, 'func (s *RadarService) GetEvidence(');
      expect(method).toContain('opts ...RequestOption) (*EvidenceUnion, error) {');
      expect(method).toContain('\tvar result EvidenceUnion\n');
    });

    it('decodes each item of an array response into the wrapper', () => {
      const method = goFunc(radar, 'func (s *RadarService) AllEvidence(');
      expect(method).toContain('opts ...RequestOption) ([]EvidenceUnion, error) {');
      expect(method).toContain('\tvar result []EvidenceUnion\n');
    });

    it('decodes each item of a page into the wrapper', () => {
      const method = goFunc(radar, 'func (s *RadarService) ListEvidence(');
      expect(method).toContain('opts ...RequestOption) *Iterator[EvidenceUnion] {');
      expect(method).toContain('\treturn newIterator[EvidenceUnion](ctx, s.client, "GET", "/radar/evidence",');
    });

    it('names no base struct and no first variant as the type of a response', () => {
      expect(radar).not.toMatch(/\bEvidence\b(?!Union)/);
      expect(radar).not.toContain('BotDetection');
    });

    it('decodes the response of a split wrapper method into the wrapper', () => {
      const authenticate = makeOp({
        name: 'authenticate',
        httpMethod: 'post',
        path: '/radar/authenticate',
        requestBody: ref('AuthenticateRequest'),
        response: ref('Evidence'),
      });
      const services: Service[] = [{ name: 'Radar', operations: [authenticate] }];
      const models: Model[] = [
        ...radarModels,
        { name: 'AuthenticateRequest', fields: [{ name: 'code', type: string, required: true }] },
      ];
      const resolvedOperations = resolve(services).map((resolved) => ({
        ...resolved,
        wrappers: [
          {
            name: 'authenticate_with_code',
            targetVariant: 'AuthenticateRequest',
            defaults: {},
            inferFromClient: [],
            exposedParams: ['code'],
            optionalParams: [],
            responseModelName: 'Evidence',
          },
        ],
      }));
      const files = emit(models, services, { resolvedOperations });
      expect(files.get('radar.go')).toContain(
        'func (s *RadarService) AuthenticateWithCode(ctx context.Context, params *RadarAuthenticateWithCodeParams, opts ...RequestOption) (*EvidenceUnion, error) {',
      );
      expect(files.get('radar.go')).toContain('\tvar result EvidenceUnion\n');
      const test = goFunc(files.get('radar_test.go')!, 'func TestRadar_AuthenticateWithCode(');
      expect(test).toContain('os.ReadFile("testdata/bot_detection.json")');
    });
  });

  describe('in the tests and the fixtures', () => {
    const files = emit();
    const variantSample = { summary: 'test_summary', control: 'bot_detection', details: { score: 1 } };

    it('writes the fixture of a field with the fields of the first variant', () => {
      const fixture = JSON.parse(files.get('testdata/detection.json')!);
      expect(fixture.evidence).toEqual(variantSample);
      expect(fixture.history).toEqual([variantSample]);
      expect(fixture.by_control).toEqual({ key: variantSample });
    });

    it('writes the fixture of a variant with the wrapper payload of the next level', () => {
      const fixture = JSON.parse(files.get('testdata/repeat_sign_up.json')!);
      expect(fixture).toEqual({
        summary: 'test_summary',
        control: 'repeat_sign_up',
        details: { matched_on: 'email', prior_sign_ups: 1 },
      });
    });

    it('serves the fixture of one variant for a response, and reads that variant', () => {
      const test = goFunc(files.get('radar_test.go')!, 'func TestRadar_GetEvidence(');
      expect(test).toContain('os.ReadFile("testdata/bot_detection.json")');
      expect(test).toContain(
        [
          '\tvariant, ok := result.AsBotDetection()',
          '\trequire.True(t, ok)',
          '\trequire.NotNil(t, variant)',
          '\trequire.Equal(t, "test_summary", variant.Summary)',
        ].join('\n'),
      );
      expect(test).not.toContain('result.Summary');
    });

    it('serves the fixture of one variant for each item of an array response and of a page', () => {
      const array = goFunc(files.get('radar_test.go')!, 'func TestRadar_AllEvidence(');
      expect(array).toContain('os.ReadFile("testdata/bot_detection.json")');
      expect(array).toContain('\tresult, err := client.Radar().AllEvidence(context.Background())');
      expect(array).toContain('\trequire.NotEmpty(t, result)');

      const page = goFunc(files.get('radar_test.go')!, 'func TestRadar_ListEvidence(');
      expect(page).toContain('os.ReadFile("testdata/list_bot_detection.json")');
      expect(page).toContain('\trequire.True(t, iter.Next())');
      expect(JSON.parse(files.get('testdata/list_bot_detection.json')!).data).toEqual([variantSample]);
    });

    it('reads the error of a method that returns a wrapper', () => {
      const files = emit(radarModels, [{ name: 'Radar', operations: [allEvidence] }]);
      const test = goFunc(files.get('radar_test.go')!, 'func TestRadar_Error401(');
      expect(test).toContain('\t_, err := client.Radar().AllEvidence(context.Background())');
    });

    it('writes a test for each wrapper into unions_test.go', () => {
      const test = files.get('unions_test.go')!;
      expect(test).toContain('func TestEvidenceUnion(t *testing.T) {');
      expect(test).toContain('func TestRepeatSignUpDetailsUnion(t *testing.T) {');
      expect(test).toContain('json.Unmarshal([]byte("{\\"control\\":\\"repeat_sign_up\\"}"), &u)');
      expect(test).toContain('variant, ok := u.AsRepeatSignUp()');
      expect(test).toContain('payload := "{\\"control\\":\\"unknown_variant\\",\\"extra\\":true}"');
    });
  });
});

describe('go: the struct of a lossy discriminated base', () => {
  it('stays in models.go when a type that the emitter does not rewrite names the base', () => {
    // The type of an error response is not a type that the SDK decodes into
    // the variant, so the rewrite leaves it.
    const failing = makeOp({ ...getDetection, errors: [{ statusCode: 422, type: ref('Evidence') }] });
    const files = emit(radarModels, [{ name: 'Radar', operations: [failing, getEvidence] }]);
    const models = files.get('models.go')!;
    expect(structOf(models, 'Evidence')).toContain('\tSummary string `json:"summary"`');
    // Each reference that the SDK decodes still has the type of the wrapper.
    expect(structOf(models, 'Detection')).toContain('\tEvidence *EvidenceUnion `json:"evidence"`');
    expect(files.get('radar.go')).toContain('opts ...RequestOption) (*EvidenceUnion, error) {');
  });

  it('leaves models.go when an operation returns the base, with the content entry that the parser gives', () => {
    // The parser gives `response` and its entry of `responseContents` the same
    // object. The rewrite replaces that type, so no type names the base.
    const response = ref('Evidence');
    const parsed = makeOp({
      ...getEvidence,
      response,
      responseContents: [{ contentType: 'application/json', type: response }],
    });
    const files = emit(radarModels, [{ name: 'Radar', operations: [getDetection, parsed] }]);
    expect(files.get('models.go')).not.toMatch(/^type Evidence struct/m);
    expect(files.get('radar.go')).toContain('opts ...RequestOption) (*EvidenceUnion, error) {');
  });

  it('stays the type of each reference when the name of the wrapper is not free', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const taken: Model = { name: 'EvidenceUnion', fields: [{ name: 'id', type: string, required: true }] };
      const files = emit([...radarModels, taken]);
      const models = files.get('models.go')!;
      expect(structOf(models, 'Detection')).toContain('\tEvidence *Evidence `json:"evidence"`');
      expect(structOf(models, 'Detection')).toContain('\tHistory []*Evidence `json:"history,omitzero"`');
      expect(structOf(models, 'Evidence')).toContain('\tSummary string `json:"summary"`');
      expect(files.get('radar.go')).toContain('opts ...RequestOption) (*Evidence, error) {');
      expect(files.get('radar.go')).toContain('opts ...RequestOption) *Iterator[Evidence] {');
      // No variant takes the fields of the other variants.
      expect(structOf(models, 'BotDetection')).not.toContain('RepeatSignUpDetails');
      // The second base has a free name, so it gets its wrapper.
      expect(structOf(models, 'RepeatSignUp')).toContain('\tDetails *RepeatSignUpDetailsUnion `json:"details"`');
      expect(files.get('unions.go')).not.toContain('type EvidenceUnion struct');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"EvidenceUnion" would redeclare "EvidenceUnion"'));
    } finally {
      warn.mockRestore();
    }
  });

  it('stays the type of each reference for an entry point that runs with no generateModels', () => {
    // No wrapper exists for a context that generateModels did not get.
    const ctx = contextFor(radarModels, radarServices);
    const radar = goEmitter.generateResources(radarServices, ctx).find((f) => f.path === 'radar.go')!.content;
    expect(radar).toContain('opts ...RequestOption) (*Evidence, error) {');
    expect(radar).not.toContain('EvidenceUnion');
  });

  it('stays the type of each reference when another run replaced the wrappers of the context', () => {
    // The wrappers are one registry for the process. After generateModels of
    // a second context, the first context has no wrapper to name.
    const first = contextFor(radarModels, radarServices);
    goEmitter.generateModels(radarModels, first);
    const second = contextFor([botDetails], []);
    goEmitter.generateModels([botDetails], second);
    const radar = goEmitter.generateResources(radarServices, first).find((f) => f.path === 'radar.go')!.content;
    expect(radar).toContain('opts ...RequestOption) (*Evidence, error) {');
    expect(radar).not.toContain('EvidenceUnion');
    expect(radar).not.toContain('BotDetection');
  });
});

describe('go: a discriminated base that is not lossy', () => {
  it('keeps its struct, and the type of a reference to it', () => {
    const files = emit();
    expect(structOf(files.get('models.go')!, 'Event')).toContain('\tEvent string `json:"event"`');
    expect(files.get('radar.go')).toContain('opts ...RequestOption) (*Event, error) {');
    expect(files.get('unions.go')).not.toContain('EventUnion');
  });

  it('gives the same output as the generators with no rewrite', () => {
    const kept = [event, detectionCreated, botDetails];
    const keptServices: Service[] = [{ name: 'Radar', operations: [getEvent] }];
    const ctx = contextFor(kept, keptServices);
    const strip = (files: GeneratedFile[]) => files.map((f) => ({ path: f.path, content: f.content.trimEnd() }));
    expect(strip(goEmitter.generateModels(kept, ctx))).toEqual(strip(generateModels(kept, ctx)));
    expect(strip(goEmitter.generateResources(keptServices, ctx))).toEqual(strip(generateResources(keptServices, ctx)));
    expect(strip(goEmitter.generateTests(ctx.spec, ctx))).toEqual(strip(generateTests(ctx.spec, ctx)));
  });
});

describe('go: a lossy discriminated base in a scoped run', () => {
  let outputDir: string;
  beforeEach(() => {
    outputDir = mkdtempSync(join(tmpdir(), 'oagen-go-bases-'));
  });
  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  /** A second model that has a field of the type of the base. */
  const audit: Model = {
    name: 'Audit',
    fields: [{ name: 'evidence', type: ref('Evidence'), required: true }],
  };
  const scopedModels = [...radarModels, audit];
  const evidenceTree = [
    'Evidence',
    'BotDetection',
    'BotDetails',
    'RepeatSignUp',
    'RepeatSignUpDetails',
    'RepeatSignUpDetailsEmail',
    'NormalizedEmail',
  ];

  /** A scoped run that reaches only the given models. */
  function scopedEmit(inScope: string[]): Map<string, string> {
    return emit(scopedModels, radarServices, {
      outputDir,
      scopedServices: new Set(['Other']),
      scopedModelNames: new Set(inScope),
    });
  }

  /** models.go as the emitter wrote it before a base had a wrapper. */
  function priorModels(): string {
    const ctx = contextFor(scopedModels, radarServices);
    return generateModels(scopedModels, ctx)[0].content;
  }

  it('wrote the base struct as the type of each reference before the wrapper', () => {
    const prior = priorModels();
    expect(structOf(prior, 'Detection')).toContain('\tEvidence *Evidence `json:"evidence"`');
    expect(structOf(prior, 'Evidence')).toContain('\tSummary string `json:"summary"`');
  });

  it('adopts no wrapper for a base that the selection does not reach', () => {
    writeFileSync(join(outputDir, 'models.go'), priorModels());
    const files = scopedEmit([]);
    const models = files.get('models.go')!;
    expect(structOf(models, 'Detection')).toContain('\tEvidence *Evidence `json:"evidence"`');
    expect(structOf(models, 'RepeatSignUp')).toContain('\tDetails *RepeatSignUpDetails `json:"details"`');
    expect(structOf(models, 'Evidence')).toContain('\tSummary string `json:"summary"`');
    expect(models).toMatch(/^type RepeatSignUpDetails struct/m);
    expect(files.has('unions.go')).toBe(false);
    expect(files.has('unions_test.go')).toBe(false);
  });

  it('adopts the wrapper when the selection reaches the base, and keeps the struct that a frozen model names', () => {
    writeFileSync(join(outputDir, 'models.go'), priorModels());
    const files = scopedEmit(['Detection', ...evidenceTree]);
    const models = files.get('models.go')!;
    // The model in scope takes the wrapper.
    expect(structOf(models, 'Detection')).toContain('\tEvidence *EvidenceUnion `json:"evidence"`');
    expect(structOf(models, 'RepeatSignUp')).toContain('\tDetails *RepeatSignUpDetailsUnion `json:"details"`');
    // The frozen model keeps its text, and the struct that the text names.
    expect(structOf(models, 'Audit')).toContain('\tEvidence *Evidence `json:"evidence"`');
    expect(models.match(/^type Evidence struct \{$/gm)).toHaveLength(1);
    const unions = files.get('unions.go')!;
    expect(unions).toContain('type EvidenceUnion struct {');
    expect(unions).toContain('type RepeatSignUpDetailsUnion struct {');
    expect(files.get('unions_test.go')).toContain('func TestEvidenceUnion(t *testing.T) {');
  });

  it('keeps a wrapper that is on disk, and its text, when the selection does not reach the base', () => {
    // After a full run each model names the wrapper, and no base has a struct.
    const full = emit(scopedModels);
    expect(full.get('models.go')).not.toMatch(/^type Evidence struct/m);
    writeFileSync(join(outputDir, 'models.go'), full.get('models.go')!);
    writeFileSync(
      join(outputDir, 'unions.go'),
      full
        .get('unions.go')!
        .replace(
          '// EvidenceUnion is a discriminated union:',
          '// EvidenceUnion is a discriminated union (text from the prior run):',
        ),
    );
    writeFileSync(join(outputDir, 'unions_test.go'), full.get('unions_test.go')!);

    const files = scopedEmit([]);
    const models = files.get('models.go')!;
    expect(structOf(models, 'Detection')).toContain('\tEvidence *EvidenceUnion `json:"evidence"`');
    expect(structOf(models, 'Audit')).toContain('\tEvidence *EvidenceUnion `json:"evidence"`');
    expect(models).not.toMatch(/^type Evidence struct/m);
    const unions = files.get('unions.go')!;
    expect(unions).toContain('// EvidenceUnion is a discriminated union (text from the prior run):');
    expect(unions.match(/^type EvidenceUnion struct \{$/gm)).toHaveLength(1);
    expect(files.get('unions_test.go')).toContain('func TestEvidenceUnion(t *testing.T) {');
  });
});
