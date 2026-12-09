import { describe, it, expect, vi } from 'vitest';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, Operation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { dotnetEmitter, prepareDotnetModels } from '../../src/dotnet/index.js';
import { generateModels } from '../../src/dotnet/models.js';
import { generateResources } from '../../src/dotnet/resources.js';
import { generateTests } from '../../src/dotnet/tests.js';

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary }, { discriminator: control, oneOf }]`: its IR
// model has the base field only. `RepeatSignUpDetails` is the same shape with
// no base field, and a variant of `Evidence` refers to it. The SDK must decode
// a reference to one of them to the class of the variant.
//
// The .NET emitter keeps the type of the reference: the base class. Each
// variant class extends the base class, and the converter of the base class
// gives the variant.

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
/** A discriminated base that has each field of its variant: the base type loses nothing. */
const webhook: Model = {
  name: 'Webhook',
  fields: [
    { name: 'topic', type: string, required: true },
    { name: 'id', type: string, required: true },
  ],
  discriminator: { property: 'topic', mapping: { 'detection.created': 'DetectionCreated' } },
};
const detectionCreated: Model = {
  name: 'DetectionCreated',
  fields: [
    { name: 'topic', type: literal('detection.created'), required: true },
    { name: 'id', type: string, required: true },
  ],
};

const models: Model[] = [
  detection,
  evidence,
  botDetection,
  botDetails,
  repeatSignUp,
  repeatSignUpDetails,
  repeatSignUpDetailsEmail,
  normalizedEmail,
  webhook,
  detectionCreated,
];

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

const idParam = [{ name: 'id', type: string, required: true }];
const services: Service[] = [
  {
    name: 'Radar',
    operations: [
      makeOp({ name: 'getDetection', path: '/radar/detections/{id}', pathParams: idParam, response: ref('Detection') }),
      makeOp({ name: 'getEvidence', path: '/radar/evidence/{id}', pathParams: idParam, response: ref('Evidence') }),
      makeOp({
        name: 'listEvidence',
        path: '/radar/evidence',
        response: { kind: 'array', items: ref('Evidence') },
        pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Evidence') },
      }),
      makeOp({ name: 'getWebhook', path: '/radar/webhooks/{id}', pathParams: idParam, response: ref('Webhook') }),
    ],
  },
];

function makeSpec(specModels: Model[], specServices: Service[]): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services: specServices,
    models: specModels,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

function makeCtx(spec: ApiSpec, overrides: Partial<EmitterContext> = {}): EmitterContext {
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec, ...overrides };
}

function emit(): { models: GeneratedFile[]; resources: GeneratedFile[]; tests: GeneratedFile[] } {
  const spec = makeSpec(models, services);
  const ctx = makeCtx(spec);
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
const TESTS = 'test/WorkOSTests/Tests';
const TESTDATA = 'test/WorkOSTests/testdata';

describe('dotnet: a reference to a lossy discriminated base', () => {
  describe('in a model', () => {
    const files = emit().models;

    it('keeps the base class as the type of a field, a list item and a dictionary value', () => {
      const detectionClass = content(files, `${ENTITIES}/Detection.cs`);
      expect(detectionClass).toContain('public Evidence? Evidence { get; set; }');
      expect(detectionClass).toContain('public List<Evidence>? History { get; set; }');
      expect(detectionClass).toContain('public Dictionary<string, Evidence>? ByControl { get; set; }');
      // The converter is on the base class, not on each property.
      expect(detectionClass).not.toContain('JsonConverter');
      expect(detectionClass).not.toContain('object');
    });

    it('puts the converter of the discriminator on the base class', () => {
      const evidenceClass = content(files, `${ENTITIES}/Evidence.cs`);
      expect(evidenceClass).toContain('[Newtonsoft.Json.JsonConverter(typeof(EvidenceDiscriminatorConverter))]');
      expect(evidenceClass).toContain('public class Evidence\n');
      expect(evidenceClass).toContain('public string Summary { get; set; } = default!;');
    });

    it('makes each variant class extend the base class and keep the fields that only the variant has', () => {
      const botDetectionClass = content(files, `${ENTITIES}/BotDetection.cs`);
      expect(botDetectionClass).toContain('public class BotDetection : Evidence');
      expect(botDetectionClass).toContain('public string Control { get; internal set; } = "bot_detection";');
      expect(botDetectionClass).toContain('public BotDetails Details { get; set; } = default!;');
      // The class inherits the field of the base.
      expect(botDetectionClass).not.toContain('Summary');
    });

    it('gives the same treatment to a base that a variant of a second base refers to', () => {
      const repeatSignUpClass = content(files, `${ENTITIES}/RepeatSignUp.cs`);
      expect(repeatSignUpClass).toContain('public class RepeatSignUp : Evidence');
      expect(repeatSignUpClass).toContain('public RepeatSignUpDetails Details { get; set; } = default!;');

      const detailsClass = content(files, `${ENTITIES}/RepeatSignUpDetails.cs`);
      expect(detailsClass).toContain(
        '[Newtonsoft.Json.JsonConverter(typeof(RepeatSignUpDetailsDiscriminatorConverter))]',
      );
      const emailClass = content(files, `${ENTITIES}/RepeatSignUpDetailsEmail.cs`);
      expect(emailClass).toContain('public class RepeatSignUpDetailsEmail : RepeatSignUpDetails');
      expect(emailClass).toContain('public string MatchedOn { get; internal set; } = "email";');
      expect(emailClass).toContain('public long PriorSignUps { get; set; }');
      expect(content(files, `${ENTITIES}/NormalizedEmail.cs`)).toContain(
        'public class NormalizedEmail : RepeatSignUpDetails',
      );
    });

    it('writes a converter that gives the class of the variant', () => {
      const converter = content(files, `${UTILITIES}/EvidenceDiscriminatorConverter.cs`);
      expect(converter).toContain('var discriminatorValue = jObject["control"]?.ToString();');
      expect(converter).toContain('case "bot_detection": target = new BotDetection(); break;');
      expect(converter).toContain('case "repeat_sign_up": target = new RepeatSignUp(); break;');
      expect(converter).toContain('serializer.Populate(jObject.CreateReader(), target);');
      // The default serializer writes the object: it writes each property of the class of the variant.
      expect(converter).toContain('public override bool CanWrite => false;');

      const detailsConverter = content(files, `${UTILITIES}/RepeatSignUpDetailsDiscriminatorConverter.cs`);
      expect(detailsConverter).toContain('var discriminatorValue = jObject["matched_on"]?.ToString();');
      expect(detailsConverter).toContain('case "email": target = new RepeatSignUpDetailsEmail(); break;');
      expect(detailsConverter).toContain('case "normalized_email": target = new NormalizedEmail(); break;');
    });

    it('gives the base class for a discriminator value that the mapping does not have', () => {
      expect(content(files, `${UTILITIES}/EvidenceDiscriminatorConverter.cs`)).toContain(
        'default: target = new Evidence(); break;',
      );
      expect(content(files, `${UTILITIES}/RepeatSignUpDetailsDiscriminatorConverter.cs`)).toContain(
        'default: target = new RepeatSignUpDetails(); break;',
      );
    });
  });

  describe('in an operation', () => {
    const radar = content(emit().resources, 'src/WorkOS.net/Services/Radar/RadarService.cs');

    it('keeps the base class as the type of the response, which the converter of the class decodes', () => {
      expect(radar).toContain('public virtual async Task<Evidence> GetEvidenceAsync(');
      expect(radar).toContain('return await this.GetAsync<Evidence>(');
    });

    it('keeps the base class as the type of a page item', () => {
      expect(radar).toContain('public virtual async Task<WorkOSList<Evidence>> ListEvidenceAsync(');
      expect(radar).toContain('public virtual IAsyncEnumerable<Evidence> ListEvidenceAutoPagingAsync(');
    });
  });

  describe('in the fixtures', () => {
    const files = emit().tests;
    const variantSample = { summary: 'test_summary', control: 'bot_detection', details: { score: 1 } };

    it('writes the sample of a field, a list item and a dictionary value with the fields of the first variant', () => {
      const fixture = JSON.parse(content(files, `${TESTDATA}/detection.json`));
      expect(fixture.evidence).toEqual(variantSample);
      expect(fixture.history).toEqual([variantSample]);
      expect(fixture.by_control).toEqual({ key: variantSample });
    });

    it('writes the sample of the base and of a page item with the fields of the first variant', () => {
      expect(JSON.parse(content(files, `${TESTDATA}/evidence.json`))).toEqual(variantSample);
      expect(JSON.parse(content(files, `${TESTDATA}/list_evidence.json`)).data).toEqual([variantSample]);
      // A base that has no field of its own.
      expect(JSON.parse(content(files, `${TESTDATA}/repeat_sign_up_details.json`))).toEqual({
        matched_on: 'email',
        prior_sign_ups: 1,
      });
    });

    it('keeps the variant of the sample when a field has an example of a different variant', () => {
      // The example of the spec is for `repeat_sign_up`. The sample stays the
      // first variant: it takes the values of the example for the keys that
      // the variant has, and it keeps its own discriminator value.
      const withExample: Model = {
        ...detection,
        fields: detection.fields.map((field) =>
          field.name === 'evidence'
            ? {
                ...field,
                example: {
                  summary: 'From the example',
                  control: 'repeat_sign_up',
                  details: { matched_on: 'email', prior_sign_ups: 8 },
                },
              }
            : field,
        ),
      };
      const exampleModels = models.map((m) => (m === detection ? withExample : m));
      const spec = makeSpec(exampleModels, services);
      const tests = dotnetEmitter.generateTests(spec, makeCtx(spec));
      expect(JSON.parse(content(tests, `${TESTDATA}/detection.json`)).evidence).toEqual({
        summary: 'From the example',
        control: 'bot_detection',
        details: { score: 1 },
      });
      expect(content(tests, `${TESTS}/RadarServiceTest.cs`)).toContain('Assert.IsType<BotDetection>(result.Evidence);');
    });

    it('writes the sample of a variant with the variant of the next level', () => {
      expect(JSON.parse(content(files, `${TESTDATA}/repeat_sign_up.json`))).toEqual({
        summary: 'test_summary',
        control: 'repeat_sign_up',
        details: { matched_on: 'email', prior_sign_ups: 1 },
      });
    });
  });

  describe('in the service tests', () => {
    const radarTest = content(emit().tests, `${TESTS}/RadarServiceTest.cs`);

    it('asserts the class of the variant for a property, a list item and a dictionary value', () => {
      expect(radarTest).toContain('Assert.IsType<BotDetection>(result.Evidence);');
      expect(radarTest).toContain('Assert.IsType<BotDetection>(result.History[0]);');
      expect(radarTest).toContain('Assert.IsType<BotDetection>(result.ByControl["key"]);');
    });

    it('asserts the class of the variant for a response that is the base', () => {
      expect(radarTest).toContain('Assert.IsType<BotDetection>(result);');
    });

    it('asserts the class of the variant for the first item of a page', () => {
      expect(radarTest).toContain('Assert.IsType<BotDetection>(result.Data[0]);');
    });

    it('asserts that the class of the variant survives a round trip', () => {
      expect(radarTest).toContain(
        'var roundTrip = RequestUtilities.FromJson<Detection>(RequestUtilities.ToJsonString(result));',
      );
      expect(radarTest).toContain('Assert.IsType<BotDetection>(roundTrip.Evidence);');
      expect(radarTest).toContain('Assert.IsType<BotDetection>(roundTrip.History[0]);');
      expect(radarTest).toContain('Assert.IsType<BotDetection>(roundTrip.ByControl["key"]);');
      expect(radarTest).toContain(
        'var roundTrip = RequestUtilities.FromJson<Evidence>(RequestUtilities.ToJsonString(result));',
      );
      expect(radarTest).toContain('Assert.IsType<BotDetection>(roundTrip);');
    });
  });

  describe('in the variant tests', () => {
    const files = emit().tests;

    it('writes one test class for each base, with one test for each variant', () => {
      const evidenceTest = content(files, `${TESTS}/EvidenceVariantsTest.cs`);
      expect(evidenceTest).toContain('public class EvidenceVariantsTest');
      expect(evidenceTest).toContain('public void TestDecodesBotDetection()');
      expect(evidenceTest).toContain('AssertVariant<BotDetection>("testdata/bot_detection.json");');
      expect(evidenceTest).toContain('public void TestDecodesRepeatSignUp()');
      expect(evidenceTest).toContain('AssertVariant<RepeatSignUp>("testdata/repeat_sign_up.json");');

      const detailsTest = content(files, `${TESTS}/RepeatSignUpDetailsVariantsTest.cs`);
      expect(detailsTest).toContain(
        'AssertVariant<RepeatSignUpDetailsEmail>("testdata/repeat_sign_up_details_email.json");',
      );
      expect(detailsTest).toContain('AssertVariant<NormalizedEmail>("testdata/normalized_email.json");');
    });

    it('reads the fixture through the base class and asserts each key after a round trip', () => {
      const evidenceTest = content(files, `${TESTS}/EvidenceVariantsTest.cs`);
      expect(evidenceTest).toContain('var decoded = RequestUtilities.FromJson<Evidence>(json);');
      expect(evidenceTest).toContain('Assert.IsType<TVariant>(decoded);');
      expect(evidenceTest).toContain('Assert.Equal(fixture.Value<string>("control"), wire.Value<string>("control"));');
      expect(evidenceTest).toContain('Assert.NotNull(wire[key.Name]);');
      expect(evidenceTest).toContain('Assert.IsType<TVariant>(RequestUtilities.FromJson<Evidence>(serialized));');
    });

    it('asserts that an unknown discriminator value gives the base class', () => {
      const evidenceTest = content(files, `${TESTS}/EvidenceVariantsTest.cs`);
      expect(evidenceTest).toContain(
        'var decoded = RequestUtilities.FromJson<Evidence>("{\\"control\\":\\"oagen_unknown_variant\\"}");',
      );
      expect(evidenceTest).toContain('Assert.IsType<Evidence>(decoded);');
    });

    it('leaves out a variant whose class or fixture is not on disk after the run', () => {
      const spec = makeSpec(models, services);
      const { variantBases } = prepareDotnetModels(models);
      const tests = generateTests(spec, makeCtx(spec), {
        variantBases,
        variantIsTestable: (name) => name !== 'RepeatSignUp',
      });
      const evidenceTest = content(tests, 'Tests/EvidenceVariantsTest.cs');
      expect(evidenceTest).toContain('public void TestDecodesBotDetection()');
      expect(evidenceTest).not.toContain('RepeatSignUp');
    });

    it('keeps the test of the unknown value, and no helper, when no variant is on disk', () => {
      const spec = makeSpec(models, services);
      const { variantBases } = prepareDotnetModels(models);
      const tests = generateTests(spec, makeCtx(spec), { variantBases, variantIsTestable: () => false });
      const evidenceTest = content(tests, 'Tests/EvidenceVariantsTest.cs');
      expect(evidenceTest).toContain('public void TestUnknownDiscriminator()');
      expect(evidenceTest).not.toContain('AssertVariant');
      expect(evidenceTest).not.toContain('Newtonsoft');
    });

    it('writes no test class for a base that is not in the scope of the run', () => {
      const spec = makeSpec(models, services);
      const ctx = makeCtx(spec, { scopedModelNames: new Set(['Detection', 'Evidence', 'BotDetection']) });
      const paths = dotnetEmitter.generateTests(spec, ctx).map((f) => f.path);
      expect(paths).toContain(`${TESTS}/EvidenceVariantsTest.cs`);
      expect(paths).not.toContain(`${TESTS}/RepeatSignUpDetailsVariantsTest.cs`);
    });
  });
});

describe('dotnet: the bases that decode to a variant', () => {
  it('are the lossy discriminated bases of the spec', () => {
    const prepared = prepareDotnetModels(models);
    expect([...prepared.variantBases.keys()]).toEqual(['Evidence', 'RepeatSignUpDetails']);
    expect(prepared.discCtx.variantToBase.get('BotDetection')).toBe('Evidence');
    expect(prepared.discCtx.variantToBase.get('RepeatSignUp')).toBe('Evidence');
    expect(prepared.discCtx.variantToBase.get('NormalizedEmail')).toBe('RepeatSignUpDetails');
    expect(prepared.discCtx.discriminatorBases.has('Webhook')).toBe(false);
  });

  it('leave out a base whose variant extends a different base, with a warning', () => {
    // `BotDetection` is a variant of `Evidence` and of `Finding`. A C# class has one base class.
    const finding: Model = {
      name: 'Finding',
      fields: [],
      discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection' } },
    };
    const shared = [...models, finding];
    const prepared = prepareDotnetModels(shared);
    expect([...prepared.variantBases.keys()]).toEqual(['Evidence', 'RepeatSignUpDetails']);
    expect(prepared.discCtx.variantToBase.get('BotDetection')).toBe('Evidence');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const spec = makeSpec(shared, services);
      const files = dotnetEmitter.generateModels(shared, makeCtx(spec));
      const findingClass = content(files, `${ENTITIES}/Finding.cs`);
      expect(findingClass).not.toContain('JsonConverter');
      expect(files.map((f) => f.path)).not.toContain(`${UTILITIES}/FindingDiscriminatorConverter.cs`);
      expect(content(files, `${ENTITIES}/BotDetection.cs`)).toContain('public class BotDetection : Evidence');
      expect(warn).toHaveBeenCalledWith(
        '[oagen:dotnet] Finding decodes to the base class, without the fields of its variants: ' +
          'its variant BotDetection is a variant of Evidence.',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('leave out a base whose variant is a base itself', () => {
    // `Outer` has the variant `Evidence`, and `Evidence` has variants. One
    // converter reads one discriminator, so `Outer` stays a plain class.
    const outer: Model = {
      name: 'Outer',
      fields: [],
      discriminator: { property: 'kind', mapping: { evidence: 'Evidence' } },
    };
    const prepared = prepareDotnetModels([outer, ...models]);
    expect([...prepared.variantBases.keys()]).toEqual(['Evidence', 'RepeatSignUpDetails']);
    expect(prepared.discCtx.variantToBase.has('Evidence')).toBe(false);
  });
});

describe('dotnet: a discriminated base that is not lossy', () => {
  it('keeps its class, with no converter and no variant test', () => {
    const { models: files, tests } = emit();
    const webhookClass = content(files, `${ENTITIES}/Webhook.cs`);
    expect(webhookClass).not.toContain('JsonConverter');
    expect(content(files, `${ENTITIES}/DetectionCreated.cs`)).toContain('public class DetectionCreated\n');
    expect(files.map((f) => f.path)).not.toContain(`${UTILITIES}/WebhookDiscriminatorConverter.cs`);
    expect(tests.map((f) => f.path)).not.toContain(`${TESTS}/WebhookVariantsTest.cs`);
    expect(JSON.parse(content(tests, `${TESTDATA}/webhook.json`))).toEqual({ topic: 'test_topic', id: '01234' });
  });

  it('gives the same output as the generators with no lossy base', () => {
    const kept = [webhook, detectionCreated, botDetails];
    const keptServices: Service[] = [{ name: 'Radar', operations: [services[0]!.operations[3]!] }];
    const spec = makeSpec(kept, keptServices);
    const ctx = makeCtx(spec);
    const strip = (files: GeneratedFile[]) =>
      files.map((f) => ({
        path: f.path.replace(/^(src\/WorkOS\.net|test\/WorkOSTests)\//, ''),
        content: f.content.trimEnd(),
      }));
    expect(strip(dotnetEmitter.generateModels(kept, ctx))).toEqual(
      strip(
        generateModels(kept, ctx, {
          discriminatorBases: new Set(),
          variantToBase: new Map(),
          discriminatorProperties: new Map(),
        }),
      ),
    );
    expect(strip(dotnetEmitter.generateResources(keptServices, ctx))).toEqual(
      strip(generateResources(keptServices, ctx)),
    );
    expect(strip(dotnetEmitter.generateTests(spec, ctx))).toEqual(strip(generateTests(spec, ctx)));
  });
});
