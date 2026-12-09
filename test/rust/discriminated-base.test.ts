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
  UnionType,
} from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { rustEmitter } from '../../src/rust/index.js';
import { generateModels } from '../../src/rust/models.js';
import { generateResources } from '../../src/rust/resources.js';
import { generateClient } from '../../src/rust/client.js';
import { generateTests } from '../../src/rust/tests.js';
import { exampleFor } from '../../src/rust/fixtures.js';
import { mapTypeRef, UnionRegistry } from '../../src/rust/type-map.js';
import { findLossyDiscriminatedBases, rewriteLossyBaseRef } from '../../src/shared/discriminated-base.js';

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary }, { discriminator: control, oneOf }]`: its IR
// model has the base field only. `RepeatSignUpDetails` is the same shape with
// no base field, and a variant of `Evidence` refers to it. The emitter must
// decode a reference to one of them to the struct of the variant.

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
/** A list model: the items of `data` are the page items of `listEvidencePages`. */
const evidenceList: Model = {
  name: 'EvidenceList',
  fields: [
    { name: 'object', type: literal('list'), required: true },
    { name: 'data', type: { kind: 'array', items: ref('Evidence') }, required: true },
    { name: 'list_metadata', type: ref('ListMetadata'), required: true },
  ],
};
const listMetadata: Model = {
  name: 'ListMetadata',
  fields: [
    { name: 'before', type: { kind: 'nullable', inner: string }, required: true },
    { name: 'after', type: { kind: 'nullable', inner: string }, required: true },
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
  evidenceList,
  listMetadata,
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
const afterParam = [{ name: 'after', type: string, required: false }];
const getDetection = makeOp({
  name: 'get_detection',
  path: '/radar/detections/{id}',
  pathParams: idParam,
  response: ref('Detection'),
});
const getEvidence = makeOp({
  name: 'get_evidence',
  path: '/radar/evidence/{id}',
  pathParams: idParam,
  response: ref('Evidence'),
});
const listEvidence = makeOp({
  name: 'list_evidence',
  path: '/radar/evidence',
  queryParams: afterParam,
  response: { kind: 'array', items: ref('Evidence') },
  pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Evidence') },
});
const listEvidencePages = makeOp({
  name: 'list_evidence_pages',
  path: '/radar/evidence_pages',
  queryParams: afterParam,
  response: ref('EvidenceList'),
  pagination: { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('EvidenceList') },
});
const allEvidence = makeOp({
  name: 'all_evidence',
  path: '/radar/all_evidence',
  response: { kind: 'array', items: ref('Evidence') },
});
const getEvent = makeOp({ name: 'get_event', path: '/radar/events/{id}', pathParams: idParam, response: ref('Event') });

const services: Service[] = [
  {
    name: 'Radar',
    operations: [getDetection, getEvidence, listEvidence, listEvidencePages, allEvidence, getEvent],
  },
];

function makeSpec(specModels: Model[], specServices: Service[]): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services: specServices,
    models: specModels,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

/** A context with one resolved operation for each operation of the spec. */
function makeCtx(spec: ApiSpec, change: (resolved: ResolvedOperation) => ResolvedOperation = (r) => r): EmitterContext {
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    resolvedOperations: spec.services.flatMap((service) =>
      service.operations.map((operation) =>
        change({
          service,
          operation,
          methodName: operation.name,
          mountOn: service.name,
          defaults: {},
          inferFromClient: [],
          urlBuilder: false,
        }),
      ),
    ),
  };
}

interface Emitted {
  models: GeneratedFile[];
  resources: GeneratedFile[];
  client: GeneratedFile[];
  tests: GeneratedFile[];
}

/** The files of each entry point of the emitter, in the sequence in which oagen calls them. */
function emit(specModels: Model[] = models, specServices: Service[] = services, ctx?: EmitterContext): Emitted {
  const spec = makeSpec(specModels, specServices);
  const context = ctx ?? makeCtx(spec);
  const modelFiles = rustEmitter.generateModels(specModels, context);
  const resources = rustEmitter.generateResources(specServices, context);
  const client = rustEmitter.generateClient(spec, context);
  const tests = rustEmitter.generateTests(spec, context);
  return { models: modelFiles, resources, client, tests };
}

function content(files: GeneratedFile[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} in ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}

/** One item of `_unions.rs`: from `start` to the first line that is `}`. */
function block(source: string, start: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`no ${start}`);
  return source.slice(from, source.indexOf('\n}\n', from) + 3);
}

describe('rust: a reference to a lossy discriminated base', () => {
  describe('in a model', () => {
    const files = emit().models;
    const detectionModel = content(files, 'src/models/detection.rs');

    it('gives a nullable field, an array item and a map value the enum of the variants', () => {
      expect(detectionModel).toContain('pub evidence: Option<EvidenceOneOf>,');
      expect(detectionModel).toContain('pub history: Option<Vec<EvidenceOneOf>>,');
      expect(detectionModel).toContain('pub by_control: Option<std::collections::HashMap<String, EvidenceOneOf>>,');
      expect(detectionModel).not.toMatch(/\bEvidence\b/);
    });

    it('gives the field of a variant that refers to a second base the enum of that base', () => {
      expect(content(files, 'src/models/repeat_sign_up.rs')).toContain('pub details: RepeatSignUpDetailsOneOf,');
    });

    it('writes a struct for each variant and no struct for the base', () => {
      const paths = files.map((f) => f.path);
      expect(paths).toContain('src/models/bot_detection.rs');
      expect(paths).toContain('src/models/repeat_sign_up.rs');
      expect(paths).toContain('src/models/repeat_sign_up_details_email.rs');
      expect(paths).toContain('src/models/normalized_email.rs');
      expect(paths).not.toContain('src/models/evidence.rs');
      expect(paths).not.toContain('src/models/repeat_sign_up_details.rs');

      const barrel = content(files, 'src/models/mod.rs');
      expect(barrel).toContain('mod bot_detection;');
      expect(barrel).not.toContain('mod evidence;');
      expect(barrel).not.toContain('mod repeat_sign_up_details;');
    });

    it('keeps the discriminator field of a variant as a plain field', () => {
      // serde removes the tag of a `#[serde(tag = ...)]` enum from the variant,
      // so the emitter relaxes that field (`default, skip_serializing`). The
      // enum of a base reads the discriminator itself: the variant keeps it.
      const variant = content(files, 'src/models/bot_detection.rs');
      expect(variant).toContain('    pub summary: String,\n    pub control: String,\n    pub details: BotDetails,');
      expect(variant).not.toContain('skip_serializing');
      const details = content(files, 'src/models/normalized_email.rs');
      expect(details).toContain('    pub matched_on: String,\n    pub matched_user_id: String,');
      expect(details).not.toContain('skip_serializing');
    });
  });

  describe('in `_unions.rs`', () => {
    const unions = content(emit().client, 'src/models/_unions.rs');

    it('writes one enum for the base, with one arm for each variant and a fallback arm', () => {
      expect(unions.match(/pub enum EvidenceOneOf \{/g)).toHaveLength(1);
      expect(block(unions, '/// The variants of `Evidence`.')).toBe(
        [
          '/// The variants of `Evidence`.',
          '///',
          '/// The `control` property of a value selects its variant. A value with a',
          '/// `control` that this SDK version does not know goes into `Unknown`.',
          '#[derive(Debug, Clone, Serialize)]',
          '#[serde(untagged)]',
          '#[non_exhaustive]',
          '#[allow(clippy::large_enum_variant)]',
          'pub enum EvidenceOneOf {',
          '    BotDetection(BotDetection),',
          '    RepeatSignUp(RepeatSignUp),',
          '    /// A value with a `control` that this SDK version does not know. The arm',
          '    /// holds the JSON value as the API sent it.',
          '    Unknown(serde_json::Value),',
          '}',
          '',
        ].join('\n'),
      );
    });

    it('reads the discriminator, then the full value into the struct of the variant', () => {
      expect(block(unions, "impl<'de> Deserialize<'de> for EvidenceOneOf {")).toBe(
        [
          "impl<'de> Deserialize<'de> for EvidenceOneOf {",
          "    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {",
          '        let value = serde_json::Value::deserialize(deserializer)?;',
          '        let tag = value.get("control").and_then(serde_json::Value::as_str);',
          '        let variant = match tag {',
          '            Some("bot_detection") => serde_json::from_value(value).map(Self::BotDetection),',
          '            Some("repeat_sign_up") => serde_json::from_value(value).map(Self::RepeatSignUp),',
          '            _ => return Ok(Self::Unknown(value)),',
          '        };',
          '        variant.map_err(serde::de::Error::custom)',
          '    }',
          '}',
          '',
        ].join('\n'),
      );
    });

    it('does not fail on a discriminator value that the mapping does not have', () => {
      // A `#[serde(tag = ...)]` enum fails on such a value. The fallback arm
      // keeps the JSON value, and `#[serde(untagged)]` writes it back.
      const deserialize = block(unions, "impl<'de> Deserialize<'de> for RepeatSignUpDetailsOneOf {");
      expect(deserialize).toContain('            _ => return Ok(Self::Unknown(value)),');
      expect(unions).not.toContain('#[serde(tag = "control")]');
      expect(unions).not.toContain('#[serde(tag = "matched_on")]');
    });

    it('writes the enum of the second base, which a variant of the first base refers to', () => {
      expect(unions).toContain(
        [
          'pub enum RepeatSignUpDetailsOneOf {',
          '    RepeatSignUpDetailsEmail(RepeatSignUpDetailsEmail),',
          '    NormalizedEmail(NormalizedEmail),',
        ].join('\n'),
      );
      expect(unions).toContain(
        '            Some("email") => serde_json::from_value(value).map(Self::RepeatSignUpDetailsEmail),',
      );
    });

    it('names no base struct', () => {
      expect(unions).not.toMatch(/\(Evidence\)|\(RepeatSignUpDetails\)/);
    });
  });

  describe('in an operation', () => {
    const { resources, client } = emit();
    const radar = content(resources, 'src/resources/radar.rs');

    it('returns the enum of the variants from the method and from its `_with_options` variant', () => {
      expect(radar).toContain('    pub async fn get_evidence(&self, id: &str) -> Result<EvidenceOneOf, Error> {');
      const withOptions = radar.slice(radar.indexOf('pub async fn get_evidence_with_options('));
      expect(withOptions.slice(0, withOptions.indexOf('{'))).toContain(') -> Result<EvidenceOneOf, Error> ');
    });

    it('returns a list of the enum for an array response', () => {
      expect(radar).toContain('    pub async fn all_evidence(&self) -> Result<Vec<EvidenceOneOf>, Error> {');
    });

    it('gives the page of an inline list envelope the enum as its item', () => {
      expect(radar).toContain(') -> Result<crate::pagination::Page<EvidenceOneOf>, Error> {');
    });

    it('gives the auto-paging stream the enum as its item, for an inline envelope and for a list model', () => {
      for (const method of ['list_evidence_auto_paging', 'list_evidence_pages_auto_paging']) {
        const from = radar.indexOf(`pub fn ${method}(`);
        expect(radar.slice(from, radar.indexOf('{', from))).toContain(
          ") -> impl futures_util::Stream<Item = Result<EvidenceOneOf, Error>> + '_ ",
        );
      }
      // The type of the stream item is the type of `data` in the list model.
      expect(content(emit().models, 'src/models/evidence_list.rs')).toContain('pub data: Vec<EvidenceOneOf>,');
    });

    it('names no base struct', () => {
      expect(radar).not.toMatch(/\bEvidence\b/);
    });

    it('registers the enum of a base that only a response refers to', () => {
      const responseOnly = emit(
        [evidence, botDetection, botDetails, repeatSignUp, repeatSignUpDetails],
        [{ name: 'Radar', operations: [getEvidence] }],
      );
      expect(content(responseOnly.resources, 'src/resources/radar.rs')).toContain('Result<EvidenceOneOf, Error>');
      expect(content(responseOnly.client, 'src/models/_unions.rs')).toContain('pub enum EvidenceOneOf {');
      expect(content(client, 'src/models/_unions.rs')).toContain('pub enum EvidenceOneOf {');
    });

    it('returns the enum from a wrapper method whose response model is the base', () => {
      const wrapped: Service[] = [{ name: 'Radar', operations: [getDetection] }];
      const spec = makeSpec(models, wrapped);
      const ctx = makeCtx(spec, (resolved) => ({
        ...resolved,
        wrappers: [
          {
            name: 'get_evidence_of_detection',
            targetVariant: 'evidence',
            defaults: {},
            inferFromClient: [],
            exposedParams: [],
            optionalParams: [],
            responseModelName: 'Evidence',
          },
        ],
      }));
      const files = emit(models, wrapped, ctx);
      const resource = content(files.resources, 'src/resources/radar.rs');
      expect(resource).toContain('pub async fn get_evidence_of_detection(');
      expect(resource).toContain(') -> Result<EvidenceOneOf, Error> {');
      expect(resource).not.toMatch(/\bEvidence\b/);
      // The mock of the wrapper test has the body of the first variant.
      expect(content(files.tests, 'tests/radar_test.rs')).toContain(
        '.set_body_string("{\\"summary\\":\\"test_summary\\",\\"control\\":\\"bot_detection\\",\\"details\\":{\\"score\\":0}}")',
      );
    });
  });

  describe('in the tests and the fixtures', () => {
    const files = emit().tests;
    const variantSample = { summary: 'test_summary', control: 'bot_detection', details: { score: 0 } };

    it('writes the fixture of a field with the fields of the first variant', () => {
      const fixture = JSON.parse(content(files, 'tests/fixtures/detection.json'));
      expect(fixture.evidence).toEqual(variantSample);
      expect(JSON.parse(content(files, 'tests/fixtures/evidence_list.json')).data).toEqual([variantSample]);
    });

    it('writes the fixture of a variant with the first variant of the second base', () => {
      expect(JSON.parse(content(files, 'tests/fixtures/repeat_sign_up.json'))).toEqual({
        summary: 'test_summary',
        control: 'repeat_sign_up',
        details: { matched_on: 'email', prior_sign_ups: 0 },
      });
    });

    it('writes no fixture for the base', () => {
      const paths = files.map((f) => f.path);
      expect(paths).toContain('tests/fixtures/bot_detection.json');
      expect(paths).not.toContain('tests/fixtures/evidence.json');
      expect(paths).not.toContain('tests/fixtures/repeat_sign_up_details.json');
    });

    it('gives the mock of a response the body of the first variant', () => {
      const test = content(files, 'tests/radar_test.rs');
      expect(test).toContain(
        '.set_body_string("{\\"summary\\":\\"test_summary\\",\\"control\\":\\"bot_detection\\",\\"details\\":{\\"score\\":0}}")',
      );
      expect(test).not.toContain('fixtures/evidence.json');
    });

    it('tests that each discriminator value selects its variant and keeps each key', () => {
      const test = content(files, 'tests/radar_test.rs');
      const reads = block(test, 'fn evidence_one_of_reads_each_variant() {');
      expect(reads).toContain('    type Union = workos::models::EvidenceOneOf;');
      expect(reads).toContain(
        '    let variant = read("bot_detection", "{\\"summary\\":\\"test_summary\\",\\"control\\":\\"bot_detection\\",\\"details\\":{\\"score\\":0}}");',
      );
      expect(reads).toContain(
        '    assert!(matches!(variant, Union::BotDetection(_)), "expected BotDetection, got {variant:?}");',
      );
      // The sample of the second variant has the first variant of the second base.
      expect(reads).toContain(
        '    let variant = read("repeat_sign_up", "{\\"summary\\":\\"test_summary\\",\\"control\\":\\"repeat_sign_up\\",\\"details\\":{\\"matched_on\\":\\"email\\",\\"prior_sign_ups\\":0}}");',
      );
      expect(reads).toContain('    assert!(matches!(variant, Union::RepeatSignUp(_)),');
      // The write must keep each key of the sample, and the discriminator.
      expect(reads).toContain('        assert!(has_each_key(&sample, &written),');
      expect(reads).toContain('        assert_eq!(written.get("control"), sample.get("control"),');
    });

    it('tests each base that the operations reach, also through a variant', () => {
      const test = content(files, 'tests/radar_test.rs');
      const reads = block(test, 'fn repeat_sign_up_details_one_of_reads_each_variant() {');
      expect(reads).toContain(
        '    let variant = read("normalized_email", "{\\"matched_on\\":\\"normalized_email\\",\\"matched_user_id\\":\\"test_matched_user_id\\"}");',
      );
      expect(reads).toContain('    assert!(matches!(variant, Union::NormalizedEmail(_)),');
      // One helper and one pair of tests for each base, whatever the number of references.
      expect(test.match(/^fn has_each_key\(/gm)).toHaveLength(1);
      expect(test.match(/^fn evidence_one_of_reads_each_variant\(/gm)).toHaveLength(1);
    });

    it('writes the helper only for a test that calls it', () => {
      // A `--services` run gives the test generator the models of its own
      // surface. Without the variant models there is no sample to read, and
      // the SDK refuses a function that no test calls.
      const spec = makeSpec(models, services);
      const narrow = makeSpec([detection], services);
      const test = content(rustEmitter.generateTests(narrow, makeCtx(spec)), 'tests/radar_test.rs');
      expect(test).toContain('fn evidence_one_of_keeps_an_unknown_value() {');
      expect(test).not.toContain('fn evidence_one_of_reads_each_variant() {');
      expect(test).not.toContain('has_each_key');
    });

    it('tests that an unknown discriminator value stays as it is', () => {
      const test = content(files, 'tests/radar_test.rs');
      const keeps = block(test, 'fn evidence_one_of_keeps_an_unknown_value() {');
      expect(keeps).toContain(
        'serde_json::from_str("{\\"control\\":\\"oagen_unknown_value\\",\\"oagen_unknown_key\\":1}")',
      );
      expect(keeps).toContain(
        '    assert!(matches!(read, Union::Unknown(_)), "expected the fallback arm, got {read:?}");',
      );
      expect(keeps).toContain(
        '    assert_eq!(serde_json::to_value(&read).expect("write the value"), sample, "expected the value as the API sent it");',
      );
    });
  });
});

describe('rust: a lossy discriminated base that a request still names', () => {
  // The rewrite does not change a request body or a parameter. The struct of
  // the base stays, so that the type of the request exists.
  const report = makeOp({
    name: 'report_evidence',
    httpMethod: 'post',
    path: '/radar/evidence',
    requestBody: ref('Evidence'),
    response: ref('Detection'),
  });
  const files = emit(models, [{ name: 'Radar', operations: [report] }]);

  it('keeps the struct of the base', () => {
    expect(content(files.models, 'src/models/evidence.rs')).toContain('pub struct Evidence {');
    expect(content(files.models, 'src/models/mod.rs')).toContain('mod evidence;');
    expect(content(files.resources, 'src/resources/radar.rs')).toContain('pub body: Evidence,');
  });

  it('decodes each reference in a model to the enum of the variants', () => {
    expect(content(files.models, 'src/models/detection.rs')).toContain('pub evidence: Option<EvidenceOneOf>,');
  });

  it('drops the base that no request names', () => {
    expect(files.models.map((f) => f.path)).not.toContain('src/models/repeat_sign_up_details.rs');
  });
});

describe('rust: a lossy discriminated base that an operation returns', () => {
  it('gets no struct, with the content entry that the parser gives', () => {
    // The parser gives `response` and its entry of `responseContents` the same
    // object. The rewrite replaces that type, so no type names the base.
    const response = ref('Evidence');
    const parsed = makeOp({
      ...getEvidence,
      response,
      responseContents: [{ contentType: 'application/json', type: response }],
    });
    const files = emit(models, [{ name: 'Radar', operations: [getDetection, parsed] }]);
    expect(files.models.map((f) => f.path)).not.toContain('src/models/evidence.rs');
    expect(content(files.resources, 'src/resources/radar.rs')).toContain(
      '    pub async fn get_evidence(&self, id: &str) -> Result<EvidenceOneOf, Error> {',
    );
  });
});

describe('rust: a discriminated base that is not lossy', () => {
  it('keeps its struct, and a reference to it', () => {
    const { models: files, resources } = emit();
    expect(content(files, 'src/models/event.rs')).toContain('pub struct Event {');
    expect(content(resources, 'src/resources/radar.rs')).toContain(
      'pub async fn get_event(&self, id: &str) -> Result<Event, Error> {',
    );
  });

  it('gives the same output as the generators with no rewrite', () => {
    // `ApiKey.owner` is a discriminated union of the IR: its enum stays
    // `#[serde(tag = ...)]`, and its variants keep the relaxed tag field.
    const owner = (name: string): Model => ({
      name,
      fields: [
        { name: 'type', type: string, required: true },
        { name: 'id', type: string, required: true },
      ],
    });
    const apiKey: Model = {
      name: 'ApiKey',
      fields: [
        {
          name: 'owner',
          type: {
            kind: 'union',
            variants: [ref('ApiKeyOwner'), ref('UserApiKeyOwner')],
            discriminator: { property: 'type', mapping: { organization: 'ApiKeyOwner', user: 'UserApiKeyOwner' } },
          },
          required: true,
        },
      ],
    };
    const kept = [event, detectionCreated, apiKey, owner('ApiKeyOwner'), owner('UserApiKeyOwner')];
    const getApiKey = makeOp({
      name: 'get_api_key',
      path: '/api_keys/{id}',
      pathParams: idParam,
      response: ref('ApiKey'),
    });
    const keptServices: Service[] = [{ name: 'Radar', operations: [getEvent, getApiKey] }];
    const spec = makeSpec(kept, keptServices);
    const ctx = makeCtx(spec);
    const strip = (files: GeneratedFile[]) => files.map((f) => ({ path: f.path, content: f.content.trimEnd() }));

    const viaEmitter = emit(kept, keptServices, ctx);
    const registry = new UnionRegistry();
    expect(strip(viaEmitter.models)).toEqual(strip(generateModels(kept, ctx, registry)));
    expect(strip(viaEmitter.resources)).toEqual(strip(generateResources(keptServices, ctx, registry)));
    expect(strip(viaEmitter.client)).toEqual(strip(generateClient(spec, ctx, registry)));
    expect(strip(viaEmitter.tests)).toEqual(strip(generateTests(spec, ctx)));

    const unions = content(viaEmitter.client, 'src/models/_unions.rs');
    expect(unions).toContain('#[derive(Debug, Clone, Serialize, Deserialize)]\n#[serde(tag = "type")]');
    expect(unions).not.toContain('Unknown(serde_json::Value)');
    expect(content(viaEmitter.models, 'src/models/api_key_owner.rs')).toContain(
      '#[serde(rename = "type", default, skip_serializing)]',
    );
    expect(content(viaEmitter.tests, 'tests/radar_test.rs')).not.toContain('has_each_key');
  });
});

describe('rust: the union registry and a lossy discriminated base', () => {
  const lossy = findLossyDiscriminatedBases(models, { enrichmentReadsVariants: () => false });
  const evidenceUnion = rewriteLossyBaseRef(ref('Evidence'), lossy) as UnionType;

  it('names the enum after the base, whatever the hint', () => {
    const registry = new UnionRegistry();
    expect(registry.register(evidenceUnion, 'DetectionEvidence')).toBe('EvidenceOneOf');
    expect(registry.register(rewriteLossyBaseRef(ref('Evidence'), lossy) as UnionType, 'OtherHint')).toBe(
      'EvidenceOneOf',
    );
    expect(registry.size()).toBe(1);
    expect(registry.fallbackArmOf('EvidenceOneOf')).toBe('Unknown');
  });

  it('registers the union with a registry and no hint, and no other union', () => {
    const registry = new UnionRegistry();
    expect(mapTypeRef(evidenceUnion, { registry })).toBe('EvidenceOneOf');
    const irUnion: TypeRef = { kind: 'union', variants: [string, integer] };
    expect(mapTypeRef(irUnion, { registry })).toBe('serde_json::Value');
    expect(registry.size()).toBe(1);
  });

  it('gives a base with one variant its enum, so that an unknown value does not fail', () => {
    const single: Model[] = [
      {
        name: 'Shape',
        fields: [],
        discriminator: { property: 'kind', mapping: { circle: 'Circle' } },
      },
      {
        name: 'Circle',
        fields: [
          { name: 'kind', type: literal('circle'), required: true },
          { name: 'radius', type: integer, required: true },
        ],
      },
    ];
    const bases = findLossyDiscriminatedBases(single, { enrichmentReadsVariants: () => false });
    const registry = new UnionRegistry();
    expect(mapTypeRef(rewriteLossyBaseRef(ref('Shape'), bases), { registry })).toBe('ShapeOneOf');
    const rendered = registry.render();
    expect(rendered).toContain('pub enum ShapeOneOf {\n    Circle(Circle),');
    expect(rendered).toContain('    Unknown(serde_json::Value),');
  });

  it('accepts each discriminator value that selects one variant', () => {
    const aliased: Model[] = [
      {
        name: 'Shape',
        fields: [],
        discriminator: { property: 'kind', mapping: { circle: 'Circle', round: 'Circle', square: 'Square' } },
      },
      { name: 'Circle', fields: [{ name: 'radius', type: integer, required: true }] },
      { name: 'Square', fields: [{ name: 'side', type: integer, required: true }] },
    ];
    const bases = findLossyDiscriminatedBases(aliased, { enrichmentReadsVariants: () => false });
    const registry = new UnionRegistry();
    registry.register(rewriteLossyBaseRef(ref('Shape'), bases) as UnionType, 'Shape');
    const rendered = registry.render();
    expect(rendered).toContain('pub enum ShapeOneOf {\n    Circle(Circle),\n    Square(Square),');
    expect(rendered).toContain(
      '            Some("circle" | "round") => serde_json::from_value(value).map(Self::Circle),',
    );
    expect(rendered).toContain('            Some("square") => serde_json::from_value(value).map(Self::Square),');
  });

  it('gives the fallback arm a name that no variant has', () => {
    const clash: Model[] = [
      {
        name: 'Reason',
        fields: [],
        discriminator: { property: 'kind', mapping: { unknown: 'Unknown', other: 'Detail' } },
      },
      { name: 'Unknown', fields: [{ name: 'note', type: string, required: true }] },
      { name: 'Detail', fields: [{ name: 'text', type: string, required: true }] },
    ];
    const bases = findLossyDiscriminatedBases(clash, { enrichmentReadsVariants: () => false });
    const registry = new UnionRegistry();
    registry.register(rewriteLossyBaseRef(ref('Reason'), bases) as UnionType, 'Reason');
    expect(registry.fallbackArmOf('ReasonOneOf')).toBe('Unrecognized');
    const rendered = registry.render();
    expect(rendered).toContain('    Unknown(Unknown),\n    Detail(Detail),');
    expect(rendered).toContain('    Unrecognized(serde_json::Value),');
    expect(rendered).toContain('            _ => return Ok(Self::Unrecognized(value)),');
  });

  it('breaks a long match arm as rustfmt does', () => {
    const long: Model[] = [
      {
        name: 'Restriction',
        fields: [],
        discriminator: { property: 'type', mapping: { list: 'RadarDetectionRestrictionDetailsListEntry' } },
      },
      { name: 'RadarDetectionRestrictionDetailsListEntry', fields: [{ name: 'id', type: string, required: true }] },
    ];
    const bases = findLossyDiscriminatedBases(long, { enrichmentReadsVariants: () => false });
    const registry = new UnionRegistry();
    registry.register(rewriteLossyBaseRef(ref('Restriction'), bases) as UnionType, 'Restriction');
    expect(registry.render()).toContain(
      [
        '            Some("list") => {',
        '                serde_json::from_value(value).map(Self::RadarDetectionRestrictionDetailsListEntry)',
        '            }',
      ].join('\n'),
    );
  });

  it('has no fallback arm for a union of the IR', () => {
    const registry = new UnionRegistry();
    const irUnion: UnionType = {
      kind: 'union',
      variants: [ref('BotDetection'), ref('RepeatSignUp')],
      discriminator: {
        property: 'control',
        mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' },
      },
    };
    const name = registry.register(irUnion, 'DetectionEvidence');
    expect(name).toBe('DetectionEvidenceOneOf');
    expect(registry.fallbackArmOf(name)).toBeUndefined();
    expect(registry.readsDiscriminator(irUnion)).toBe(false);
    expect(registry.render()).toContain('#[serde(tag = "control")]\npub enum DetectionEvidenceOneOf {');
  });
});

describe('rust: a union of the IR that shares a variant with a lossy discriminated base', () => {
  // `Report.subject` is an inline discriminated `oneOf` of the two variants of
  // `Evidence`. A variant struct has its discriminator field in one form only:
  // the enum of the base needs the plain field, so the enum of `subject` reads
  // its discriminator too.
  const report: Model = {
    name: 'Report',
    fields: [
      {
        name: 'subject',
        type: {
          kind: 'union',
          variants: [ref('BotDetection'), ref('RepeatSignUp')],
          discriminator: {
            property: 'control',
            mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' },
          },
        },
        required: true,
      },
    ],
  };
  const files = emit([...models, report]);
  const unions = content(files.client, 'src/models/_unions.rs');

  it('gives the union of the IR an enum that reads its discriminator', () => {
    expect(content(files.models, 'src/models/report.rs')).toContain('pub subject: ReportSubjectOneOf,');
    expect(block(unions, '/// The variants of a union.')).toContain(
      [
        '#[derive(Debug, Clone, Serialize)]',
        '#[serde(untagged)]',
        '#[non_exhaustive]',
        '#[allow(clippy::large_enum_variant)]',
        'pub enum ReportSubjectOneOf {',
        '    BotDetection(BotDetection),',
        '    RepeatSignUp(RepeatSignUp),',
      ].join('\n'),
    );
    expect(unions).toContain("impl<'de> Deserialize<'de> for ReportSubjectOneOf {");
    expect(unions).not.toContain('#[serde(tag = "control")]');
  });

  it('keeps the enum of the base, and the plain discriminator field of the variant', () => {
    expect(unions).toContain('pub enum EvidenceOneOf {');
    expect(content(files.models, 'src/models/bot_detection.rs')).not.toContain('skip_serializing');
  });
});

describe('rust: the fixture of a reference to a lossy discriminated base', () => {
  it('sets the discriminator that selects the first variant', () => {
    // The variant has an optional discriminator field, so its own fixture has
    // no value for it. The mapping gives the value.
    const loose: Model[] = [
      {
        name: 'Shape',
        fields: [],
        discriminator: { property: 'kind', mapping: { circle: 'Circle', square: 'Square' } },
      },
      {
        name: 'Circle',
        fields: [
          { name: 'kind', type: string, required: false },
          { name: 'radius', type: integer, required: true },
        ],
      },
      { name: 'Square', fields: [{ name: 'side', type: integer, required: true }] },
    ];
    const bases = findLossyDiscriminatedBases(loose, { enrichmentReadsVariants: () => false });
    const modelMap = new Map(loose.map((m) => [m.name, m]));
    const union = rewriteLossyBaseRef(ref('Shape'), bases);
    expect(exampleFor(union, modelMap, new Map(), new Set(), 'shape')).toEqual({ radius: 0, kind: 'circle' });
    // A variant in progress gives `{}`: it gets no discriminator.
    expect(exampleFor(union, modelMap, new Map(), new Set(['Circle']), 'shape')).toEqual({});
  });

  it('does not change the example of a union of the IR', () => {
    const modelMap = new Map(models.map((m) => [m.name, m]));
    const irUnion: TypeRef = {
      kind: 'union',
      variants: [ref('BotDetails'), ref('NormalizedEmail')],
      discriminator: { property: 'kind', mapping: { bot: 'BotDetails', email: 'NormalizedEmail' } },
    };
    expect(exampleFor(irUnion, modelMap, new Map(), new Set(), 'value')).toEqual({ score: 0 });
  });
});
