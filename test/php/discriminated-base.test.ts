import { describe, it, expect } from 'vitest';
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
import { spawnSync } from 'node:child_process';
import { phpEmitter } from '../../src/php/index.js';
import { generateModels } from '../../src/php/models.js';
import { generateResources } from '../../src/php/resources.js';
import { generateRuntime } from '../../src/php/runtime.js';
import { generateTests } from '../../src/php/tests.js';
import { generateWrapperMethods } from '../../src/php/wrappers.js';
import { mapTypeRef, mapTypeRefForPHPDoc, nullableTypeHint } from '../../src/php/type-map.js';
import { findLossyDiscriminatedBases, rewriteLossyBaseRef } from '../../src/shared/discriminated-base.js';

const hasPhp = spawnSync('php', ['--version'], { timeout: 5000 }).status === 0;

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary }, { discriminator: control, oneOf }]`: its IR
// model has the base field only. `RepeatSignUpDetails` is the same shape with
// no base field, and a variant of `Evidence` refers to it. The emitter must
// decode a reference to one of them to the class of the variant.

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const literal = (value: string): TypeRef => ({ kind: 'literal', value });

const detection: Model = {
  name: 'Detection',
  fields: [
    { name: 'id', type: string, required: true },
    { name: 'evidence', type: { kind: 'nullable', inner: ref('Evidence') }, required: true },
    { name: 'previous', type: ref('Evidence'), required: false },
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
  discriminator: { property: 'event', mapping: { 'detection.created': 'DetectionCreated' } },
};
const detectionCreated: Model = {
  name: 'DetectionCreated',
  fields: [
    { name: 'event', type: literal('detection.created'), required: true },
    { name: 'id', type: string, required: true },
  ],
};
/** A discriminated union that the IR has: the shape of `ApiKey.owner`. */
const apiKey: Model = {
  name: 'ApiKey',
  fields: [
    { name: 'id', type: string, required: true },
    {
      name: 'owner',
      type: {
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [ref('OrganizationOwner'), ref('UserOwner')],
        discriminator: { property: 'type', mapping: { organization: 'OrganizationOwner', user: 'UserOwner' } },
      },
      required: true,
    },
  ],
};
const organizationOwner: Model = {
  name: 'OrganizationOwner',
  fields: [
    { name: 'type', type: literal('organization'), required: true },
    { name: 'id', type: string, required: true },
  ],
};
const userOwner: Model = {
  name: 'UserOwner',
  fields: [
    { name: 'type', type: literal('user'), required: true },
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
  event,
  detectionCreated,
  apiKey,
  organizationOwner,
  userOwner,
];

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    name: 'get',
    httpMethod: 'get',
    path: '/',
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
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
      makeOp({ name: 'listHistory', path: '/radar/history', response: { kind: 'array', items: ref('Evidence') } }),
      makeOp({
        name: 'listEvidence',
        path: '/radar/evidence',
        response: { kind: 'array', items: ref('Evidence') },
        pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Evidence') },
      }),
      makeOp({ name: 'getEvent', path: '/radar/events/{id}', pathParams: idParam, response: ref('Event') }),
      makeOp({ name: 'getApiKey', path: '/radar/api_keys/{id}', pathParams: idParam, response: ref('ApiKey') }),
    ],
  },
];

function makeSpec(overrides: Partial<ApiSpec> = {}): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services: [],
    models: [],
    enums: [],
    sdk: defaultSdkBehavior(),
    ...overrides,
  };
}

/** A context with the resolved operations of `spec`, as the engine gives it. */
function makeCtx(spec: ApiSpec): EmitterContext {
  const resolvedOperations: ResolvedOperation[] = spec.services.flatMap((service) =>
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
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec, resolvedOperations };
}

function emit(): { models: GeneratedFile[]; resources: GeneratedFile[]; tests: GeneratedFile[] } {
  const spec = makeSpec({ models, services });
  const ctx = makeCtx(spec);
  return {
    models: phpEmitter.generateModels(models, ctx),
    resources: phpEmitter.generateResources(services, ctx),
    tests: phpEmitter.generateTests(spec, ctx),
  };
}

function content(files: GeneratedFile[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} in ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}

/** The `match` that decodes the wire value `accessor` to a variant of `Evidence`. */
const evidenceMatch = (accessor: string): string =>
  `match (${accessor}['control'] ?? null) { ` +
  `'bot_detection' => BotDetection::fromArray(${accessor}), ` +
  `'repeat_sign_up' => RepeatSignUp::fromArray(${accessor}), ` +
  `default => Evidence::fromArray(${accessor}) }`;
const EVIDENCE_TYPE = 'BotDetection|RepeatSignUp|Evidence';
const EVIDENCE_DOC_TYPE =
  '\\WorkOS\\Resource\\BotDetection|\\WorkOS\\Resource\\RepeatSignUp|\\WorkOS\\Resource\\Evidence';

describe('php: a reference to a lossy discriminated base', () => {
  describe('in a model', () => {
    const files = emit().models;
    const detectionClass = content(files, 'lib/Resource/Detection.php');

    it('gives the property the types of the variants and of the base', () => {
      expect(detectionClass).toContain(`        public ${EVIDENCE_TYPE}|null $evidence,`);
      // `?A|B` is a parse error: an optional union takes `|null`.
      expect(detectionClass).toContain(`        public ${EVIDENCE_TYPE}|null $previous = null,`);
      expect(detectionClass).not.toMatch(/\?[A-Za-z\\]+\|/);
      expect(detectionClass).toContain(`/** @var array<${EVIDENCE_DOC_TYPE}>|null */`);
      expect(detectionClass).toContain(`/** @var array<string, ${EVIDENCE_DOC_TYPE}>|null */`);
    });

    it('decodes a nullable field and an optional field to the class of the variant', () => {
      expect(detectionClass).toContain(
        `            evidence: isset($data['evidence']) ? ${evidenceMatch("$data['evidence']")} : null,`,
      );
      expect(detectionClass).toContain(
        `            previous: isset($data['previous']) ? ${evidenceMatch("$data['previous']")} : null,`,
      );
    });

    it('decodes each item of an array and each value of a map', () => {
      expect(detectionClass).toContain(
        `            history: isset($data['history']) ? array_map(fn ($item) => ${evidenceMatch('$item')}, $data['history']) : null,`,
      );
      expect(detectionClass).toContain(
        `            byControl: isset($data['by_control']) ? array_map(fn ($item) => ${evidenceMatch('$item')}, $data['by_control']) : null,`,
      );
    });

    it('serializes the variant in toArray()', () => {
      expect(detectionClass).toContain("            'evidence' => $this->evidence?->jsonSerialize(),");
      expect(detectionClass).toContain("            'previous' => $this->previous?->jsonSerialize(),");
      expect(detectionClass).toContain(
        "            'history' => $this->history !== null ? array_map(fn ($item) => $item->jsonSerialize(), $this->history) : null,",
      );
      expect(detectionClass).toContain(
        "            'by_control' => $this->byControl !== null ? array_map(fn ($item) => $item->jsonSerialize(), $this->byControl) : null,",
      );
    });

    it('decodes the field of a variant that refers to a second base', () => {
      const repeatSignUpClass = content(files, 'lib/Resource/RepeatSignUp.php');
      expect(repeatSignUpClass).toContain(
        '        public RepeatSignUpDetailsEmail|NormalizedEmail|RepeatSignUpDetails $details,',
      );
      expect(repeatSignUpClass).toContain(
        "            details: match ($data['details']['matched_on'] ?? null) { " +
          "'email' => RepeatSignUpDetailsEmail::fromArray($data['details']), " +
          "'normalized_email' => NormalizedEmail::fromArray($data['details']), " +
          "default => RepeatSignUpDetails::fromArray($data['details']) },",
      );
      expect(repeatSignUpClass).toContain("            'details' => $this->details->jsonSerialize(),");
    });

    it('keeps each field of the variant in its class', () => {
      const botDetectionClass = content(files, 'lib/Resource/BotDetection.php');
      expect(botDetectionClass).toContain("            control: $data['control'] ?? 'bot_detection',");
      expect(botDetectionClass).toContain("            details: BotDetails::fromArray($data['details']),");
      expect(botDetectionClass).toContain("            'control' => $this->control,");
    });

    it('writes a class for each variant and keeps the class of the base', () => {
      const paths = files.map((f) => f.path);
      for (const name of ['BotDetection', 'RepeatSignUp', 'RepeatSignUpDetailsEmail', 'NormalizedEmail']) {
        expect(paths).toContain(`lib/Resource/${name}.php`);
      }
      // The base class is the type of a value with a discriminator value that
      // the mapping does not have.
      expect(paths).toContain('lib/Resource/Evidence.php');
      expect(paths).toContain('lib/Resource/RepeatSignUpDetails.php');
      expect(content(files, 'lib/Resource/Evidence.php')).toContain("            summary: $data['summary'],");
    });

    it.skipIf(!hasPhp)('keeps the variant fields at each level and round-trips them in PHP', () => {
      const ctx = makeCtx(makeSpec({ models, services }));
      const program = `<?php
declare(strict_types=1);
${generateRuntime(ctx)
  .map((f) => f.content)
  .join('\n')}
${files.map((f) => f.content).join('\n')}
namespace WorkOS;
use WorkOS\\Resource\\{Detection, RepeatSignUp};
$wire = fn ($model) => json_decode(json_encode($model, JSON_THROW_ON_ERROR), true);
$bot = ['summary' => 'bot', 'control' => 'bot_detection', 'details' => ['score' => 7]];
$repeat = ['summary' => 'repeat', 'control' => 'repeat_sign_up', 'details' => ['matched_on' => 'email', 'prior_sign_ups' => 3, 'window_days' => 7]];
$unknown = ['summary' => 'new', 'control' => 'new_control', 'details' => ['x' => 1]];
$payload = ['id' => 'd1', 'evidence' => $repeat, 'previous' => $bot, 'history' => [$bot, $repeat], 'by_control' => ['a' => $repeat, 'b' => $bot]];
$detection = Detection::fromArray($payload);
$empty = Detection::fromArray(['id' => 'd2', 'evidence' => null]);
$fresh = Detection::fromArray(['id' => 'd3', 'evidence' => $unknown, 'history' => [$unknown, $bot]]);
$newMatch = RepeatSignUp::fromArray(['summary' => 'r', 'control' => 'repeat_sign_up', 'details' => ['matched_on' => 'phone', 'n' => 1]]);
echo json_encode([
    'evidence' => $detection->evidence::class,
    'control' => $detection->evidence->control,
    'details' => $detection->evidence->details::class,
    'detailsFields' => [$detection->evidence->details->matchedOn, $detection->evidence->details->priorSignUps, $detection->evidence->details->windowDays],
    'previous' => $detection->previous::class,
    'score' => $detection->previous->details->score,
    'history' => array_map(fn ($v) => $v::class, $detection->history),
    'byControl' => array_map(fn ($v) => $v::class, $detection->byControl),
    'samePayload' => $wire($detection) === $payload,
    'sameAgain' => $wire(Detection::fromArray($wire($detection))) === $payload,
    'empty' => [$empty->evidence, $empty->previous, $empty->history, $empty->byControl],
    'emptyWire' => $wire($empty),
    'fresh' => $fresh->evidence::class,
    'freshSummary' => $fresh->evidence->summary,
    'freshHistory' => array_map(fn ($v) => $v::class, $fresh->history),
    'freshWire' => $wire($fresh),
    'newMatch' => $newMatch->details::class,
], JSON_THROW_ON_ERROR);
`;
      const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
      expect(run.stderr).toBe('');
      expect(run.status, run.stdout || run.stderr).toBe(0);
      const out = JSON.parse(run.stdout);
      // The variant that `control` selects, with `control` and `details`.
      expect(out.evidence).toBe('WorkOS\\Resource\\RepeatSignUp');
      expect(out.control).toBe('repeat_sign_up');
      // The variant that `matched_on` selects, one level down.
      expect(out.details).toBe('WorkOS\\Resource\\RepeatSignUpDetailsEmail');
      expect(out.detailsFields).toEqual(['email', 3, 7]);
      expect(out.previous).toBe('WorkOS\\Resource\\BotDetection');
      expect(out.score).toBe(7);
      expect(out.history).toEqual(['WorkOS\\Resource\\BotDetection', 'WorkOS\\Resource\\RepeatSignUp']);
      expect(out.byControl).toEqual({ a: 'WorkOS\\Resource\\RepeatSignUp', b: 'WorkOS\\Resource\\BotDetection' });
      // A round trip keeps each field of each variant.
      expect(out.samePayload).toBe(true);
      expect(out.sameAgain).toBe(true);
      // `null` and an absent field stay `null`.
      expect(out.empty).toEqual([null, null, null, null]);
      expect(out.emptyWire).toEqual({ id: 'd2', evidence: null });
      // A discriminator value that the mapping does not have does not stop the
      // decode: the value has the class of the base, with the base fields.
      expect(out.fresh).toBe('WorkOS\\Resource\\Evidence');
      expect(out.freshSummary).toBe('new');
      expect(out.freshHistory).toEqual(['WorkOS\\Resource\\Evidence', 'WorkOS\\Resource\\BotDetection']);
      expect(out.freshWire).toEqual({ id: 'd3', evidence: { summary: 'new' }, history: [{ summary: 'new' }, bot()] });
      expect(out.newMatch).toBe('WorkOS\\Resource\\RepeatSignUpDetails');
    });
  });

  describe('in an operation', () => {
    const radar = content(emit().resources, 'lib/Service/Radar.php');
    const RETURN_TYPE = EVIDENCE_DOC_TYPE;

    it('decodes the response to the class of the variant', () => {
      expect(radar).toContain(`    ): ${RETURN_TYPE} {`);
      expect(radar).toContain(`     * @return ${RETURN_TYPE}`);
      expect(radar).toContain(`        return ${evidenceMatch('$response')};`);
      // Not `fromArray` of the first variant, and not of the base.
      expect(radar).not.toContain('BotDetection::fromArray($response);');
      expect(radar).not.toContain('Evidence::fromArray($response);');
    });

    it('decodes each item of an array response', () => {
      expect(radar).toContain(`        return array_map(fn ($item) => ${evidenceMatch('$item')}, $response);`);
    });

    it('imports the class of each variant and of the base', () => {
      // `getEvidence` returns the union itself, so this service has each import
      // also without the array response. The next test has the array only.
      for (const name of ['BotDetection', 'RepeatSignUp', 'Evidence', 'Detection']) {
        expect(radar).toContain(`use WorkOS\\Resource\\${name};`);
      }
    });

    it('imports the same classes in a service whose only operation returns an array of the base', () => {
      // `planOperation` gives an array of a union no response model. The `match`
      // of each item names the classes all the same, so the service imports them.
      const listHistory = services[0]!.operations[2]!;
      const historyOnly: Service[] = [{ name: 'History', operations: [listHistory] }];
      const ctx = makeCtx(makeSpec({ models, services: historyOnly }));
      const history = content(phpEmitter.generateResources(historyOnly, ctx), 'lib/Service/History.php');
      expect(history).toContain(`        return array_map(fn ($item) => ${evidenceMatch('$item')}, $response);`);
      expect(history.match(/^use WorkOS\\Resource\\\w+;$/gm)).toEqual([
        'use WorkOS\\Resource\\BotDetection;',
        'use WorkOS\\Resource\\Evidence;',
        'use WorkOS\\Resource\\RepeatSignUp;',
      ]);
    });

    it('gives the page of a list the raw items: the runtime decodes a page with one class', () => {
      const listEvidence = radar.slice(radar.indexOf('public function listEvidence('));
      const method = listEvidence.slice(0, listEvidence.indexOf('    }\n'));
      expect(method).toContain('return $this->client->requestPage(');
      // No class decodes each variant, and the base class drops the variant fields.
      expect(method).not.toContain('modelClass');
    });

    it('decodes the response of a wrapper method', () => {
      const ctx = makeCtx(makeSpec({ models, services }));
      const view = rewrittenOperation(services[0]!.operations[1]!, ctx);
      const lines = generateWrapperMethods(
        {
          operation: view,
          service: services[0]!,
          methodName: 'get_evidence',
          mountOn: 'Radar',
          defaults: {},
          inferFromClient: [],
          urlBuilder: false,
          wrappers: [
            {
              name: 'get_evidence_by_id',
              targetVariant: 'Evidence',
              exposedParams: [],
              defaults: {},
              inferFromClient: [],
            },
          ],
        } as unknown as ResolvedOperation,
        ctx,
      ).join('\n');
      expect(lines).toContain(`    ): ${RETURN_TYPE} {`);
      expect(lines).toContain(`     * @return ${RETURN_TYPE}`);
      expect(lines).toContain(`        return ${evidenceMatch('$response')};`);
    });
  });

  describe('in the tests and the fixtures', () => {
    const files = emit().tests;
    const variantSample = { summary: 'test_summary', control: 'bot_detection', details: { score: 1 } };
    const radarTest = content(files, 'tests/Service/RadarTest.php');
    const testOf = (name: string): string => {
      const start = radarTest.indexOf(`public function ${name}(`);
      return radarTest.slice(start, radarTest.indexOf('    }\n', start));
    };

    it('writes the fixture of a field with the fields of the first variant', () => {
      const fixture = JSON.parse(content(files, 'tests/Fixtures/detection.json'));
      expect(fixture.evidence).toEqual(variantSample);
      expect(fixture.previous).toEqual(variantSample);
      expect(fixture.history).toEqual([variantSample]);
      expect(fixture.by_control).toEqual({ key: variantSample });
    });

    it('writes the fixture of a variant with the variant of the next level', () => {
      expect(JSON.parse(content(files, 'tests/Fixtures/repeat_sign_up.json'))).toEqual({
        summary: 'test_summary',
        control: 'repeat_sign_up',
        details: { matched_on: 'email', prior_sign_ups: 1, window_days: 1 },
      });
    });

    it('asserts the class of the variant and a round trip for each field of a response model', () => {
      const test = testOf('testGetDetection');
      expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\BotDetection::class, $result->evidence);');
      expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\BotDetection::class, $result->previous);');
      expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\BotDetection::class, $result->history[0]);');
      expect(test).toContain(
        "$this->assertInstanceOf(\\WorkOS\\Resource\\BotDetection::class, $result->byControl['key']);",
      );
      expect(test).toContain(
        '$roundTrip = \\WorkOS\\Resource\\Detection::fromArray(json_decode(json_encode($result), true));',
      );
      expect(test.match(/\$roundTrip = /g)).toHaveLength(1);
      for (const property of ['evidence', 'previous', 'history', 'byControl']) {
        expect(test).toContain(`$this->assertEquals($result->${property}, $roundTrip->${property});`);
      }
    });

    it('tests a response with the fixture and the class of the variant', () => {
      const test = testOf('testGetEvidence');
      expect(test).toContain("$fixture = $this->loadFixture('bot_detection');");
      expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\BotDetection::class, $result);');
      // The fixture of the variant has the discriminator value: no line sets it.
      expect(test).not.toContain("$fixture['control']");
    });

    it('tests an array response with the fixture and the class of the variant', () => {
      const test = testOf('testListHistory');
      expect(test).toContain("$fixture = $this->loadFixture('bot_detection');");
      expect(test).toContain("$client = $this->createMockClient([['status' => 200, 'body' => [$fixture]]]);");
      expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\BotDetection::class, $result[0]);');
    });

    it('tests a list with a page: the method returns no array and no model', () => {
      const test = testOf('testListEvidence');
      expect(test).toContain(
        "$client = $this->createMockClient([['status' => 200, 'body' => ['data' => [], 'list_metadata' => []]]]);",
      );
      expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\PaginatedResponse::class, $result);');
      expect(test).not.toContain('assertIsArray');
    });

    it('writes the fixtures of the models that the engine gives, not of each model of the context', () => {
      const spec = makeSpec({ models, services });
      const reachable = { ...spec, models: [detection, evidence, botDetection, botDetails] };
      const fixtures = phpEmitter
        .generateTests(reachable, makeCtx(spec))
        .filter((f) => f.path.startsWith('tests/Fixtures/'));
      expect(fixtures.map((f) => f.path).sort()).toEqual([
        'tests/Fixtures/bot_details.json',
        'tests/Fixtures/bot_detection.json',
        'tests/Fixtures/detection.json',
        'tests/Fixtures/evidence.json',
      ]);
      expect(JSON.parse(content(fixtures, 'tests/Fixtures/detection.json')).evidence).toEqual(variantSample);
    });
  });

  it.skipIf(!hasPhp)('writes PHP that has no syntax error', () => {
    const { models: modelFiles, resources, tests } = emit();
    const php = [...modelFiles, ...resources, ...tests].filter((f) => f.path.endsWith('.php'));
    const program = `<?php\ndeclare(strict_types=1);\n${php.map((f) => f.content).join('\n')}`;
    const run = spawnSync('php', ['-n', '-l'], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.status, run.stdout + run.stderr).toBe(0);
  });
});

describe('php: a variant that has no literal for its discriminator', () => {
  // `kind` is a plain string in the variant, so the sample of the variant does
  // not have the value that selects it.
  const shape: Model = {
    name: 'Shape',
    fields: [],
    discriminator: { property: 'kind', mapping: { circle: 'Circle', square: 'Square' } },
  };
  const circle: Model = {
    name: 'Circle',
    fields: [
      { name: 'kind', type: string, required: true },
      { name: 'radius', type: integer, required: true },
    ],
  };
  const square: Model = {
    name: 'Square',
    fields: [
      { name: 'kind', type: string, required: true },
      { name: 'side', type: integer, required: true },
    ],
  };
  const drawing: Model = { name: 'Drawing', fields: [{ name: 'shape', type: ref('Shape'), required: true }] };
  const shapeModels = [drawing, shape, circle, square];
  const shapeServices: Service[] = [
    {
      name: 'Shapes',
      operations: [
        makeOp({ name: 'getShape', path: '/shapes/{id}', pathParams: idParam, response: ref('Shape') }),
        makeOp({ name: 'getDrawing', path: '/drawings/{id}', pathParams: idParam, response: ref('Drawing') }),
      ],
    },
  ];
  const spec = makeSpec({ models: shapeModels, services: shapeServices });
  const files = phpEmitter.generateTests(spec, makeCtx(spec));

  it('sets the discriminator value in the sample of a field', () => {
    expect(JSON.parse(content(files, 'tests/Fixtures/drawing.json'))).toEqual({
      shape: { kind: 'circle', radius: 1 },
    });
  });

  it('sets the discriminator value in the test of a response', () => {
    const test = content(files, 'tests/Service/ShapesTest.php');
    expect(JSON.parse(content(files, 'tests/Fixtures/circle.json')).kind).toBe('test_kind');
    expect(test).toContain("        $fixture = $this->loadFixture('circle');\n        $fixture['kind'] = 'circle';");
    expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\Circle::class, $result);');
    expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\Circle::class, $result->shape);');
  });
});

describe('php: a discriminated union that is not a lossy base', () => {
  it('keeps the class of a base that has each field of its variant, and the plain decode', () => {
    const { models: files, resources } = emit();
    expect(files.map((f) => f.path)).toContain('lib/Resource/Event.php');
    const radar = content(resources, 'lib/Service/Radar.php');
    expect(radar).toContain('    ): \\WorkOS\\Resource\\Event {');
    expect(radar).toContain('        return Event::fromArray($response);');
  });

  it('keeps the throw for an unknown value of a union that the IR has', () => {
    const { models: files, tests } = emit();
    const apiKeyClass = content(files, 'lib/Resource/ApiKey.php');
    expect(apiKeyClass).toContain('        public OrganizationOwner|UserOwner $owner,');
    expect(apiKeyClass).toContain(
      "            owner: match ($data['owner']['type'] ?? null) { " +
        "'organization' => OrganizationOwner::fromArray($data['owner']), " +
        "'user' => UserOwner::fromArray($data['owner']), " +
        "default => throw new \\UnexpectedValueException(sprintf('Unknown type: %s', json_encode($data['owner']['type'] ?? null))) },",
    );
    // No assertion for the variant: the decode of the fixture throws when the
    // dispatch fails.
    const radarTest = content(tests, 'tests/Service/RadarTest.php');
    expect(radarTest).not.toContain('$result->owner');
    expect(JSON.parse(content(tests, 'tests/Fixtures/api_key.json')).owner).toEqual({
      type: 'organization',
      id: '01234',
    });
  });

  it('imports the class of each variant for an array of a union that the IR has', () => {
    const owners = makeOp({
      name: 'listOwners',
      path: '/radar/owners',
      response: { kind: 'array', items: apiKey.fields[1]!.type },
    });
    const ownersOnly: Service[] = [{ name: 'Owners', operations: [owners] }];
    const ctx = makeCtx(makeSpec({ models, services: ownersOnly }));
    const service = content(phpEmitter.generateResources(ownersOnly, ctx), 'lib/Service/Owners.php');
    expect(service).toContain("'organization' => OrganizationOwner::fromArray($item)");
    expect(service.match(/^use WorkOS\\Resource\\\w+;$/gm)).toEqual([
      'use WorkOS\\Resource\\OrganizationOwner;',
      'use WorkOS\\Resource\\UserOwner;',
    ]);
  });

  it('gives the same output as the generators with no rewrite', () => {
    const kept = [event, detectionCreated, botDetails, apiKey, organizationOwner, userOwner];
    const keptServices: Service[] = [
      { name: 'Radar', operations: [services[0]!.operations[4]!, services[0]!.operations[5]!] },
    ];
    const spec = makeSpec({ models: kept, services: keptServices });
    const ctx = makeCtx(spec);
    expect(findLossyDiscriminatedBases(kept).size).toBe(0);
    const strip = (files: GeneratedFile[]) => files.map((f) => ({ path: f.path, content: f.content.trimEnd() }));
    expect(strip(phpEmitter.generateModels(kept, ctx))).toEqual(strip(generateModels(kept, ctx)));
    expect(strip(phpEmitter.generateResources(keptServices, ctx))).toEqual(strip(generateResources(keptServices, ctx)));
    expect(strip(phpEmitter.generateTests(spec, ctx))).toEqual(strip(generateTests(spec, ctx)));
  });
});

describe('php: a response of a dispatched union that can be null', () => {
  // `HttpClient::request` returns `?array`, and `fromArray` takes an `array`.
  // Thus the method must not give a `null` to the `match` of the union: the
  // default arm calls `fromArray(null)`, which is a `TypeError`.
  const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });
  const latestServices: Service[] = [
    {
      name: 'Latest',
      operations: [
        makeOp({ name: 'getLatestEvidence', path: '/radar/latest_evidence', response: nullable(ref('Evidence')) }),
        makeOp({
          name: 'listHistory',
          path: '/radar/history',
          response: { kind: 'array', items: nullable(ref('Evidence')) },
        }),
        makeOp({ name: 'getOwner', path: '/radar/owner', response: nullable(apiKey.fields[1]!.type) }),
      ],
    },
  ];
  const ctx = makeCtx(makeSpec({ models, services: latestServices }));
  const latest = content(phpEmitter.generateResources(latestServices, ctx), 'lib/Service/Latest.php');
  const OWNER_TYPE = '\\WorkOS\\Resource\\OrganizationOwner|\\WorkOS\\Resource\\UserOwner';

  it('adds null to the return type of a response that can be null', () => {
    expect(latest).toContain(`    ): ${EVIDENCE_DOC_TYPE}|null {`);
    expect(latest).toContain(`     * @return ${EVIDENCE_DOC_TYPE}|null`);
    // A union that the IR has gets the same treatment.
    expect(latest).toContain(`    ): ${OWNER_TYPE}|null {`);
  });

  it('returns null for a null response, before the match reads the response', () => {
    expect(latest).toContain(`        return $response !== null ? ${evidenceMatch('$response')} : null;`);
    expect(latest).toContain("        return $response !== null ? match ($response['type'] ?? null) {");
  });

  it('keeps a null item of an array response, as the decode of an array field does', () => {
    expect(latest).toContain(
      `        return array_map(fn ($item) => $item !== null ? ${evidenceMatch('$item')} : null, $response);`,
    );
    // The same guard as for an array field of a model.
    const nullableHistory: Model = {
      name: 'Timeline',
      fields: [{ name: 'history', type: { kind: 'array', items: nullable(ref('Evidence')) }, required: true }],
    };
    const withTimeline = [...models, nullableHistory];
    const timeline = content(
      phpEmitter.generateModels(withTimeline, makeCtx(makeSpec({ models: withTimeline, services }))),
      'lib/Resource/Timeline.php',
    );
    expect(timeline).toContain(
      `array_map(fn ($item) => $item !== null ? ${evidenceMatch('$item')} : null, $data['history'])`,
    );
  });

  it('gives no guard and no null type to a response that cannot be null', () => {
    const radar = content(emit().resources, 'lib/Service/Radar.php');
    expect(radar).toContain(`    ): ${EVIDENCE_DOC_TYPE} {`);
    expect(radar).toContain(`        return ${evidenceMatch('$response')};`);
    expect(radar).toContain(`        return array_map(fn ($item) => ${evidenceMatch('$item')}, $response);`);
    expect(radar).not.toContain('$response !== null');
    expect(radar).not.toContain('$item !== null');
  });

  it('gives a wrapper method the same return type and the same guard', () => {
    const operation = rewrittenOperation(latestServices[0]!.operations[0]!, ctx);
    const lines = generateWrapperMethods(
      {
        operation,
        service: latestServices[0]!,
        methodName: 'get_latest_evidence',
        mountOn: 'Latest',
        defaults: {},
        inferFromClient: [],
        urlBuilder: false,
        wrappers: [
          { name: 'get_latest', targetVariant: 'Evidence', exposedParams: [], defaults: {}, inferFromClient: [] },
        ],
      } as unknown as ResolvedOperation,
      ctx,
    ).join('\n');
    expect(lines).toContain(`    ): ${EVIDENCE_DOC_TYPE}|null {`);
    expect(lines).toContain(`     * @return ${EVIDENCE_DOC_TYPE}|null`);
    expect(lines).toContain(`        return $response !== null ? ${evidenceMatch('$response')} : null;`);
  });

  it.skipIf(!hasPhp)('returns null, and the class of the variant, in PHP', () => {
    // A stand-in for the client of the SDK: `request` has the same return
    // type, and gives the next body of the list.
    const program = `<?php
declare(strict_types=1);
namespace WorkOS;
class RequestOptions {}
class HttpClient {
    public function __construct(private array $bodies) {}
    public function request(string $method, string $path, ?array $query = null, ?array $body = null, ?RequestOptions $options = null): ?array {
        return array_shift($this->bodies);
    }
}
${generateRuntime(ctx)
  .map((f) => f.content)
  .join('\n')}
${phpEmitter
  .generateModels(models, ctx)
  .map((f) => f.content)
  .join('\n')}
${latest}
namespace WorkOS;
use WorkOS\\Service\\Latest;
$bot = ['summary' => 'bot', 'control' => 'bot_detection', 'details' => ['score' => 7]];
$unknown = ['summary' => 'new', 'control' => 'new_control'];
$name = fn ($value) => $value === null ? null : $value::class;
$latest = new Latest(new HttpClient([null, $bot, $unknown, [null, $bot, null], [], null, ['type' => 'user', 'id' => 'u1']]));
echo json_encode([
    'nullResponse' => $name($latest->getLatestEvidence()),
    'botResponse' => $name($latest->getLatestEvidence()),
    'unknownResponse' => $name($latest->getLatestEvidence()),
    'items' => array_map($name, $latest->listHistory()),
    'noItems' => $latest->listHistory(),
    'nullOwner' => $name($latest->getOwner()),
    'userOwner' => $name($latest->getOwner()),
], JSON_THROW_ON_ERROR);
`;
    const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.stderr).toBe('');
    expect(run.status, run.stdout || run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      nullResponse: null,
      botResponse: 'WorkOS\\Resource\\BotDetection',
      unknownResponse: 'WorkOS\\Resource\\Evidence',
      items: [null, 'WorkOS\\Resource\\BotDetection', null],
      noItems: [],
      nullOwner: null,
      userOwner: 'WorkOS\\Resource\\UserOwner',
    });
  });
});

describe('php/type-map: a union that can be null', () => {
  const union: TypeRef = { kind: 'union', compositionKind: 'oneOf', variants: [ref('Foo'), ref('Bar')] };

  it('never writes the invalid `?A|B`', () => {
    expect(mapTypeRef({ kind: 'nullable', inner: union })).toBe('Foo|Bar|null');
    expect(mapTypeRef({ kind: 'nullable', inner: ref('Foo') })).toBe('?Foo');
  });

  it('widens a type hint to accept null', () => {
    expect(nullableTypeHint('Foo')).toBe('?Foo');
    expect(nullableTypeHint('?Foo')).toBe('?Foo');
    expect(nullableTypeHint('Foo|Bar')).toBe('Foo|Bar|null');
    expect(nullableTypeHint('Foo|Bar|null')).toBe('Foo|Bar|null');
    expect(nullableTypeHint('mixed')).toBe('mixed');
  });

  it('adds the class of the base to a union that replaces a lossy base', () => {
    const rewritten = rewriteLossyBaseRef(ref('Evidence'), findLossyDiscriminatedBases(models));
    expect(mapTypeRef(rewritten)).toBe(EVIDENCE_TYPE);
    expect(mapTypeRef(rewritten, { qualified: true })).toBe(EVIDENCE_DOC_TYPE);
    expect(mapTypeRefForPHPDoc(rewritten)).toBe(EVIDENCE_DOC_TYPE);
    expect(mapTypeRefForPHPDoc({ kind: 'nullable', inner: rewritten })).toBe(`${EVIDENCE_DOC_TYPE}|null`);
  });
});

/** The wire form of the bot detection sample of the PHP program. */
function bot(): Record<string, unknown> {
  return { summary: 'bot', control: 'bot_detection', details: { score: 7 } };
}

/** `op` as the emitter gives it to the generators: with the response of the variants. */
function rewrittenOperation(op: Operation, ctx: EmitterContext): Operation {
  const lossy = findLossyDiscriminatedBases(ctx.spec.models);
  return { ...op, response: rewriteLossyBaseRef(op.response, lossy) };
}
