import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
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
import { defaultSdkBehavior, toPascalCase, toSnakeCase } from '@workos/oagen';
import { rubyEmitter } from '../../src/ruby/index.js';
import { variantModels, variantOperation } from '../../src/ruby/discriminated-base.js';
import { lossyBaseViewOf } from '../../src/shared/discriminated-base.js';

const hasRuby = spawnSync('ruby', ['--version'], { timeout: 5000 }).status === 0;

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary, allowed_by }, { discriminator: control, oneOf }]`:
// its IR model has the base fields only. `RepeatSignUpDetails` is the same
// shape with no base field, and a variant of `Evidence` refers to it. The
// emitter must decode a reference to one of them to the class of the variant.

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const literal = (value: string): TypeRef => ({ kind: 'literal', value });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });

const detection: Model = {
  name: 'Detection',
  fields: [
    { name: 'id', type: string, required: true },
    { name: 'evidence', type: nullable(ref('Evidence')), required: true },
    { name: 'history', type: { kind: 'array', items: ref('Evidence') }, required: false },
    { name: 'by_control', type: { kind: 'map', valueType: ref('Evidence') }, required: false },
    // A discriminated union that the IR has, as `ApiKey.owner`.
    {
      name: 'owner',
      type: {
        kind: 'union',
        compositionKind: 'oneOf',
        variants: [ref('OrganizationOwner'), ref('UserOwner')],
        discriminator: { property: 'type', mapping: { organization: 'OrganizationOwner', user: 'UserOwner' } },
      },
      required: false,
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
    { name: 'email', type: string, required: true },
  ],
};
const evidence: Model = {
  name: 'Evidence',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'allowed_by', type: ref('AllowedBy'), required: false },
  ],
  discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' } },
};
const allowedBy: Model = { name: 'AllowedBy', fields: [{ name: 'list_id', type: string, required: true }] };
const botDetection: Model = {
  name: 'BotDetection',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'allowed_by', type: ref('AllowedBy'), required: false },
    { name: 'control', type: literal('bot_detection'), required: true },
    { name: 'details', type: ref('BotDetails'), required: true },
  ],
};
const botDetails: Model = { name: 'BotDetails', fields: [{ name: 'score', type: integer, required: true }] };
const repeatSignUp: Model = {
  name: 'RepeatSignUp',
  fields: [
    { name: 'summary', type: string, required: true },
    { name: 'allowed_by', type: ref('AllowedBy'), required: false },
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
/** A discriminated base that has each field of its variant: the base class loses nothing. */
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
/** A list wrapper: a page of `Evidence`. */
const evidenceList: Model = {
  name: 'EvidenceList',
  fields: [
    { name: 'data', type: { kind: 'array', items: ref('Evidence') }, required: true },
    { name: 'list_metadata', type: ref('ListMetadata'), required: true },
  ],
};
const listMetadata: Model = {
  name: 'ListMetadata',
  fields: [
    { name: 'before', type: nullable(string), required: true },
    { name: 'after', type: nullable(string), required: true },
  ],
};
const assessWithToken: Model = { name: 'AssessWithToken', fields: [{ name: 'token', type: string, required: true }] };

const models: Model[] = [
  detection,
  organizationOwner,
  userOwner,
  evidence,
  allowedBy,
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
  assessWithToken,
];

function makeOp(overrides: Partial<Operation>): Operation {
  return {
    name: 'getDetection',
    httpMethod: 'get',
    path: '/radar/detections',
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
const afterParam = [{ name: 'after', type: string, required: false }];
const cursor = { strategy: 'cursor', param: 'after', dataPath: 'data', itemType: ref('Evidence') } as const;

const assess = makeOp({
  name: 'assess',
  httpMethod: 'post',
  path: '/radar/assess',
  requestBody: ref('AssessWithToken'),
  response: ref('Evidence'),
});
const services: Service[] = [
  {
    name: 'Radar',
    operations: [
      makeOp({ name: 'getDetection', path: '/radar/detections/{id}', pathParams: idParam, response: ref('Detection') }),
      makeOp({ name: 'getEvidence', path: '/radar/evidence/{id}', pathParams: idParam, response: ref('Evidence') }),
      makeOp({
        name: 'listEvidence',
        path: '/radar/evidence',
        queryParams: afterParam,
        response: { kind: 'array', items: ref('Evidence') },
        pagination: cursor,
      }),
      makeOp({
        name: 'listEvidencePages',
        path: '/radar/evidence_pages',
        queryParams: afterParam,
        response: ref('EvidenceList'),
        pagination: cursor,
      }),
      makeOp({ name: 'allEvidence', path: '/radar/all_evidence', response: { kind: 'array', items: ref('Evidence') } }),
      assess,
      makeOp({ name: 'getEvent', path: '/radar/events/{id}', pathParams: idParam, response: ref('Event') }),
    ],
  },
];

function makeSpec(specModels: Model[], specServices: Service[]): ApiSpec {
  return {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.workos.com',
    services: specServices,
    models: specModels,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
}

function makeCtx(spec: ApiSpec): EmitterContext {
  const resolvedOperations: ResolvedOperation[] = spec.services.flatMap((service) =>
    service.operations.map((operation) => ({
      operation,
      service,
      methodName: toSnakeCase(operation.name),
      mountOn: toPascalCase(service.name),
      defaults: {},
      inferFromClient: [],
      urlBuilder: false,
      // A wrapper of `assess`, whose response is the lossy base.
      ...(operation === assess
        ? {
            wrappers: [
              {
                name: 'assess_with_token',
                targetVariant: 'AssessWithToken',
                defaults: { grant: 'token' },
                inferFromClient: [],
                exposedParams: ['token'],
                optionalParams: [],
                responseModelName: 'Evidence',
              },
            ],
          }
        : {}),
    })),
  );
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec, resolvedOperations };
}

interface Emitted {
  models: GeneratedFile[];
  resources: GeneratedFile[];
  signatures: GeneratedFile[];
  tests: GeneratedFile[];
}

function emit(specModels: Model[] = models, specServices: Service[] = services): Emitted {
  const spec = makeSpec(specModels, specServices);
  const ctx = makeCtx(spec);
  return {
    models: rubyEmitter.generateModels(specModels, ctx),
    resources: rubyEmitter.generateResources(specServices, ctx),
    signatures: rubyEmitter.generateTypeSignatures?.(spec, ctx) ?? [],
    tests: rubyEmitter.generateTests(spec, ctx),
  };
}

function content(files: GeneratedFile[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} in ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}

/** The `case` that makes a variant of `Evidence` from the Hash `hash`. */
const evidenceCase = (hash: string, discriminator: string): string =>
  `(case ${discriminator} when "bot_detection" then WorkOS::BotDetection.new(${hash}) ` +
  `when "repeat_sign_up" then WorkOS::RepeatSignUp.new(${hash}) else ${hash} end)`;
const EVIDENCE_SORBET = 'T.any(WorkOS::BotDetection, WorkOS::RepeatSignUp)';

/**
 * A stand-in for the hand-maintained runtime of the Ruby SDK that the
 * generated code builds on: `hash_provider.rb`, `types/base_model.rb`,
 * `types/list_struct.rb`, `types/api_response.rb` and `util.rb`. As in the
 * SDK, `ListStruct.from_response` gives each item with String keys.
 */
const RUNTIME = `
require "json"
module WorkOS
  module HashProvider
    def to_h
      self.class::HASH_ATTRS.each_with_object({}) do |(raw_key, attr_name), hash|
        hash[raw_key] = serialize_field(instance_variable_get(:"@#{attr_name}"))
      end
    end

    def to_json(*args)
      to_h.to_json(*args)
    end

    private

    def serialize_field(value)
      case value
      when nil then nil
      when Array then value.map { |item| serialize_field(item) }
      when Hash then value.each_with_object({}) { |(key, item), hash| hash[key] = serialize_field(item) }
      else (value.respond_to?(:to_h) && !value.is_a?(Hash)) ? value.to_h : value
      end
    end
  end

  module Util
    def self.encode_path(value)
      value.to_s
    end
  end

  module Types
    ApiResponse = Struct.new(:http_status, :http_headers, :request_id, keyword_init: true)

    class BaseModel
      include HashProvider

      attr_accessor :last_response

      def self.normalize(json)
        hash = json.is_a?(Hash) ? json : JSON.parse(json, symbolize_names: true)
        hash.transform_keys(&:to_sym)
      end
    end

    class ListStruct
      attr_accessor :data, :list_metadata, :fetch_next

      def self.from_response(response, model: nil, filters: {}, fetch_next: nil)
        parsed = JSON.parse(response.body)
        items = parsed["data"] || []
        items = items.map { |item| model.new(item) } if model
        list = new
        list.data = items
        list.list_metadata = parsed["list_metadata"]
        list.fetch_next = fetch_next
        list
      end
    end
  end
end

class FakeResponse
  attr_reader :body

  def initialize(body)
    @body = body
  end

  def code
    "200"
  end

  def each_header
    {"x-request-id" => "req_1"}.each
  end

  def [](name)
    "req_1"
  end
end

class FakeClient
  def initialize(bodies)
    @bodies = bodies
  end

  def request(method:, path:, **)
    FakeResponse.new(@bodies.fetch(path))
  end
end
`;

function runRuby(program: string): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync('ruby', [], { input: program, encoding: 'utf8', timeout: 30000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe('ruby: a reference to a lossy discriminated base', () => {
  describe('in a model', () => {
    const files = emit().models;
    const detectionClass = content(files, 'lib/workos/radar/detection.rb');

    it('makes the class of the variant for a nullable field', () => {
      expect(detectionClass).toContain(
        `      @evidence = hash[:evidence] ? ${evidenceCase('hash[:evidence]', 'self.class.normalize(hash[:evidence])[:control]')} : nil`,
      );
    });

    it('makes the class of the variant for each item of an array and each value of a map', () => {
      expect(detectionClass).toContain(
        `      @history = (hash[:history] || []).map { |item| item ? ${evidenceCase('item', 'self.class.normalize(item)[:control]')} : nil }`,
      );
      expect(detectionClass).toContain(
        `      @by_control = (hash[:by_control] || {}).transform_values { |value| value ? ${evidenceCase('value', 'self.class.normalize(value)[:control]')} : nil }`,
      );
    });

    it('makes the class of the variant for the field of a variant that refers to a second base', () => {
      expect(content(files, 'lib/workos/shared/repeat_sign_up.rb')).toContain(
        '      @details = hash[:details] ? (case self.class.normalize(hash[:details])[:matched_on] ' +
          'when "email" then WorkOS::RepeatSignUpDetailsEmail.new(hash[:details]) ' +
          'when "normalized_email" then WorkOS::NormalizedEmail.new(hash[:details]) else hash[:details] end) : nil',
      );
    });

    it('keeps the direct read of the discriminator for a union that the IR has', () => {
      expect(detectionClass).toContain(
        '      @owner = hash[:owner] ? (case hash[:owner][:type] when "organization" then WorkOS::OrganizationOwner.new(hash[:owner]) ' +
          'when "user" then WorkOS::UserOwner.new(hash[:owner]) else hash[:owner] end) : nil',
      );
    });

    it('writes a class for each variant and no class for the base', () => {
      const paths = files.map((f) => f.path);
      expect(paths).toContain('lib/workos/shared/bot_detection.rb');
      expect(paths).toContain('lib/workos/shared/repeat_sign_up.rb');
      expect(paths).toContain('lib/workos/shared/repeat_sign_up_details_email.rb');
      expect(paths).toContain('lib/workos/shared/normalized_email.rb');
      expect(paths.filter((path) => /\/(evidence|repeat_sign_up_details)\.rb$/.test(path))).toEqual([]);
      expect(files.map((f) => f.content).join('\n')).not.toMatch(/WorkOS::(Evidence|RepeatSignUpDetails)\b/);
    });

    it('keeps each model in the folder that it had', () => {
      // `AllowedBy` is a field of the base, so the Radar service reaches it.
      // No operation reached the variants before, and they stay in `shared/`.
      const paths = files.map((f) => f.path);
      expect(paths).toContain('lib/workos/radar/allowed_by.rb');
      expect(paths).toContain('lib/workos/radar/detection.rb');
      expect(paths).toContain('lib/workos/shared/bot_details.rb');
    });

    it('keeps each field of the variant in its class', () => {
      const botDetectionClass = content(files, 'lib/workos/shared/bot_detection.rb');
      expect(botDetectionClass).toContain('      @control = hash[:control]');
      expect(botDetectionClass).toContain(
        '      @details = hash[:details] ? WorkOS::BotDetails.new(hash[:details]) : nil',
      );
    });

    it.skipIf(!hasRuby)('decodes each level to the class of the variant in Ruby, and keeps the data', () => {
      const repeat = {
        summary: 'Repeat sign-up',
        allowed_by: null,
        control: 'repeat_sign_up',
        details: { matched_on: 'email', prior_sign_ups: 3, window_days: 7 },
      };
      const bot = {
        summary: 'Bot',
        allowed_by: { list_id: 'list_1' },
        control: 'bot_detection',
        details: { score: 9 },
      };
      const unknown = { summary: 'New', control: 'a_new_control', details: { level: 'high' } };
      const payload = {
        id: 'det_1',
        evidence: repeat,
        history: [bot, unknown],
        by_control: { first: bot },
        owner: { type: 'user', email: 'a@example.com' },
      };
      const program = `${RUNTIME}
${files.map((f) => f.content).join('\n')}
json = ${JSON.stringify(JSON.stringify(payload))}
from_json = WorkOS::Detection.new(json)
from_hash = WorkOS::Detection.new(JSON.parse(json))
classes = lambda do |model|
  {
    evidence: model.evidence.class.name,
    details: model.evidence.details.class.name,
    history: model.history.map { |item| item.class.name },
    nested: model.history.first.details.class.name,
    by_control: model.by_control.values.map { |value| value.class.name }
  }
end
puts JSON.generate({
  from_json: classes.call(from_json),
  from_hash: classes.call(from_hash),
  details: [from_json.evidence.control, from_json.evidence.details.matched_on, from_json.evidence.details.prior_sign_ups, from_json.evidence.details.window_days],
  unknown: from_json.history.last,
  round_trip: JSON.parse(from_json.to_json),
  round_trip_from_hash: JSON.parse(from_hash.to_json),
  no_evidence: WorkOS::Detection.new('{"id":"det_2","evidence":null}').evidence,
  unknown_details: WorkOS::RepeatSignUp.new('{"control":"repeat_sign_up","details":{"matched_on":"phone","n":1}}').details
})
`;
      const run = runRuby(program);
      expect(run.status, run.stderr).toBe(0);
      const out = JSON.parse(run.stdout);
      const classes = {
        evidence: 'WorkOS::RepeatSignUp',
        details: 'WorkOS::RepeatSignUpDetailsEmail',
        history: ['WorkOS::BotDetection', 'Hash'],
        nested: 'WorkOS::BotDetails',
        by_control: ['WorkOS::BotDetection'],
      };
      expect(out.from_json).toEqual(classes);
      // A Hash that has String keys, as an item of a page has them.
      expect(out.from_hash).toEqual(classes);
      expect(out.details).toEqual(['repeat_sign_up', 'email', 3, 7]);
      // An unknown value of the discriminator gives the Hash, with each key.
      expect(out.unknown).toEqual(unknown);
      expect(out.unknown_details).toEqual({ matched_on: 'phone', n: 1 });
      expect(out.no_evidence).toBeNull();
      // `to_h` writes each field of each variant.
      expect(out.round_trip).toEqual(payload);
      expect(out.round_trip_from_hash).toEqual(payload);
    });
  });

  describe('in an operation', () => {
    const emitted = emit();
    const radar = content(emitted.resources, 'lib/workos/radar.rb');
    const method = (name: string): string => radar.slice(radar.indexOf(`    def ${name}(`)).split('\n    end\n')[0]!;

    it('makes the class of the variant from the response', () => {
      const getEvidence = method('get_evidence');
      expect(getEvidence).toContain('      parsed = JSON.parse(response.body, symbolize_names: true)');
      expect(getEvidence).toContain(
        `      result = parsed.is_a?(Hash) ? ${evidenceCase('parsed', 'parsed[:control]')} : parsed`,
      );
      // The Hash of an unknown variant has no `last_response`.
      expect(getEvidence).toMatch(
        /result\.last_response = WorkOS::Types::ApiResponse\.new\(.*\) if result\.is_a\?\(WorkOS::Types::BaseModel\)\n {6}result$/,
      );
      expect(radar).toContain('    # @return [WorkOS::BotDetection, WorkOS::RepeatSignUp]');
    });

    it('makes the class of the variant from each item of a page', () => {
      const pageLines = [
        '      list = WorkOS::Types::ListStruct.from_response(response, fetch_next: fetch_next)',
        `      list.data = list.data.map { |item| item.is_a?(Hash) ? ${evidenceCase('item', 'WorkOS::Types::BaseModel.normalize(item)[:control]')} : item }`,
        '      list',
      ].join('\n');
      // A paginated array, and a list wrapper.
      expect(method('list_evidence')).toContain(pageLines);
      expect(method('list_evidence_pages')).toContain(pageLines);
      expect(radar).toContain('    # @return [WorkOS::Types::ListStruct<WorkOS::BotDetection, WorkOS::RepeatSignUp>]');
    });

    it('makes the class of the variant from each item of an array', () => {
      expect(method('all_evidence')).toContain(
        [
          '      parsed = JSON.parse(response.body, symbolize_names: true)',
          `      (parsed || []).map { |item| item.is_a?(Hash) ? ${evidenceCase('item', 'item[:control]')} : item }`,
        ].join('\n'),
      );
    });

    it('makes the class of the variant from the response of a wrapper', () => {
      const wrapper = method('assess_with_token');
      expect(radar).toContain('    # @return [WorkOS::BotDetection, WorkOS::RepeatSignUp]\n    def assess_with_token(');
      expect(wrapper).toContain(
        [
          '      parsed = JSON.parse(response.body, symbolize_names: true)',
          `      parsed.is_a?(Hash) ? ${evidenceCase('parsed', 'parsed[:control]')} : parsed`,
        ].join('\n'),
      );
    });

    it('names no base class', () => {
      expect(radar).not.toMatch(/WorkOS::(Evidence|RepeatSignUpDetails)\b/);
    });

    it.skipIf(!hasRuby)('returns the class of the variant in Ruby', () => {
      const bot = { summary: 'Bot', control: 'bot_detection', details: { score: 9 } };
      const repeat = {
        summary: 'Repeat',
        control: 'repeat_sign_up',
        details: { matched_on: 'normalized_email', matched_user_id: 'user_1' },
      };
      const unknown = { summary: 'New', control: 'a_new_control' };
      const bodies = {
        '/radar/evidence/bot': bot,
        '/radar/evidence/unknown': unknown,
        '/radar/evidence': { data: [bot, repeat, unknown], list_metadata: { before: null, after: null } },
        '/radar/evidence_pages': { data: [repeat], list_metadata: { before: null, after: null } },
        '/radar/all_evidence': [repeat, unknown],
        '/radar/assess': repeat,
      };
      const program = `${RUNTIME}
${emitted.models.map((f) => f.content).join('\n')}
${radar}
bodies = JSON.parse(${JSON.stringify(JSON.stringify(bodies))}).transform_values(&:to_json)
radar = WorkOS::Radar.new(FakeClient.new(bodies))
names = ->(items) { items.map { |item| item.class.name } }
one = radar.get_evidence(id: "bot")
other = radar.get_evidence(id: "unknown")
page = radar.list_evidence
puts JSON.generate({
  one: [one.class.name, one.details.class.name, one.last_response.request_id],
  other: other,
  page: names.call(page.data),
  page_details: page.data[1].details.class.name,
  page_unknown: page.data.last,
  wrapper_page: names.call(radar.list_evidence_pages.data),
  array: names.call(radar.all_evidence),
  wrapper: radar.assess_with_token(token: "t").class.name
})
`;
      const run = runRuby(program);
      expect(run.status, run.stderr).toBe(0);
      const out = JSON.parse(run.stdout);
      expect(out.one).toEqual(['WorkOS::BotDetection', 'WorkOS::BotDetails', 'req_1']);
      expect(out.other).toEqual(unknown);
      expect(out.page).toEqual(['WorkOS::BotDetection', 'WorkOS::RepeatSignUp', 'Hash']);
      expect(out.page_details).toBe('WorkOS::NormalizedEmail');
      expect(out.page_unknown).toEqual(unknown);
      expect(out.wrapper_page).toEqual(['WorkOS::RepeatSignUp']);
      expect(out.array).toEqual(['WorkOS::RepeatSignUp', 'Hash']);
      expect(out.wrapper).toBe('WorkOS::RepeatSignUp');
    });
  });

  describe('in the type signatures', () => {
    const files = emit().signatures;

    it('gives a field the classes of the variants', () => {
      const rbi = content(files, 'rbi/workos/detection.rbi');
      expect(rbi).toContain(`    sig { returns(T.nilable(${EVIDENCE_SORBET})) }\n    def evidence; end`);
      expect(rbi).toContain(`    sig { returns(T.nilable(T::Array[${EVIDENCE_SORBET}])) }\n    def history; end`);
      expect(rbi).toContain(
        `    sig { returns(T.nilable(T::Hash[String, ${EVIDENCE_SORBET}])) }\n    def by_control; end`,
      );
      expect(content(files, 'rbi/workos/repeat_sign_up.rbi')).toContain(
        '    sig { returns(T.any(WorkOS::RepeatSignUpDetailsEmail, WorkOS::NormalizedEmail)) }\n    def details; end',
      );
    });

    it('gives a method the classes of the variants', () => {
      const rbi = content(files, 'rbi/workos/radar.rbi');
      expect(rbi).toContain(`      ).returns(${EVIDENCE_SORBET})\n    end\n    def get_evidence(`);
      expect(rbi).toContain(`      ).returns(T::Array[${EVIDENCE_SORBET}])\n    end\n    def all_evidence(`);
      expect(rbi).toContain('      ).returns(WorkOS::Types::ListStruct)\n    end\n    def list_evidence(');
    });

    it('writes no signature for the base, as the model pass writes no class', () => {
      const paths = files.map((f) => f.path);
      expect(paths).toContain('rbi/workos/bot_detection.rbi');
      expect(paths).not.toContain('rbi/workos/evidence.rbi');
      expect(paths).not.toContain('rbi/workos/repeat_sign_up_details.rbi');
      expect(files.map((f) => f.content).join('\n')).not.toMatch(/WorkOS::(Evidence|RepeatSignUpDetails)\b/);
    });
  });

  describe('in the generated tests', () => {
    const emitted = emit();
    const roundTrip = (dir: string): string => content(emitted.tests, `test/workos/test_${dir}_model_round_trip.rb`);
    const testMethod = (file: string, name: string): string =>
      file.slice(file.indexOf(`  def test_${name}`)).split('\n  end\n')[0]!;

    it('gives a field the discriminator of a variant, and checks the class', () => {
      const test = testMethod(roundTrip('radar'), 'detection_round_trip');
      expect(test).toContain('    "evidence" => { "control" => "bot_detection" },');
      expect(test).toContain('    assert_kind_of WorkOS::BotDetection, model.evidence');
      // From a Hash that has String keys also.
      expect(test).toContain('    assert_kind_of WorkOS::BotDetection, WorkOS::Detection.new(fixture).evidence');
      expect(test).toContain(
        '    assert_equal fixture["evidence"], json[:evidence].slice(:control).transform_keys(&:to_s)',
      );
      // A union that the IR has keeps its test.
      expect(test).toContain('    "owner" => {},');
      expect(test).not.toContain('model.owner');
    });

    it('gives the field of a variant the discriminator of the second base', () => {
      const test = testMethod(roundTrip('shared'), 'repeat_sign_up_round_trip');
      expect(test).toContain('    "details" => { "matched_on" => "email" },');
      expect(test).toContain('    assert_kind_of WorkOS::RepeatSignUpDetailsEmail, model.details');
    });

    it('writes no round-trip test for the base', () => {
      const all = roundTrip('radar') + roundTrip('shared');
      expect(all).toContain('  def test_bot_detection_round_trip');
      expect(all).not.toContain('  def test_evidence_round_trip');
      expect(all).not.toContain('  def test_repeat_sign_up_details_round_trip');
      expect(all).not.toMatch(/WorkOS::(Evidence|RepeatSignUpDetails)\b/);
    });

    it('checks the class of the variant that a method returns', () => {
      const tests = content(emitted.tests, 'test/workos/test_radar.rb');
      const one = testMethod(tests, 'get_evidence_returns_expected_result');
      expect(one).toContain(`      .to_return(body: '{"control":"bot_detection"}', status: 200)`);
      expect(one).toContain('    assert_kind_of WorkOS::BotDetection, result');
      const page = testMethod(tests, 'list_evidence_returns_expected_result');
      expect(page).toContain(
        `      .to_return(body: '{"data": [{"control":"bot_detection"}], "list_metadata": {}}', status: 200)`,
      );
      expect(page).toContain('    assert_kind_of WorkOS::Types::ListStruct, result');
      expect(page).toContain('    assert_kind_of WorkOS::BotDetection, result.data.first');
      const array = testMethod(tests, 'all_evidence_returns_expected_result');
      expect(array).toContain(`      .to_return(body: '[{"control":"bot_detection"}]', status: 200)`);
      expect(array).toContain('    assert_kind_of WorkOS::BotDetection, result.first');
      // A response that is one model keeps its test.
      const plain = testMethod(tests, 'get_event_returns_expected_result');
      expect(plain).toContain('      .to_return(body: "{}", status: 200)');
      expect(plain).toContain('    refute_nil result');
    });

    it.skipIf(!hasRuby)('passes in Ruby against the generated models', () => {
      const tests = [roundTrip('radar'), roundTrip('shared')].map((file) => file.replace("require 'test_helper'", ''));
      const program = `${RUNTIME}
require "minitest/autorun"
${emitted.models.map((f) => f.content).join('\n')}
${tests.join('\n')}
`;
      const run = runRuby(program);
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const count = tests.join('\n').match(/^ {2}def test_/gm)!.length;
      expect(run.stdout).toMatch(new RegExp(`${count} runs, \\d+ assertions, 0 failures, 0 errors, 0 skips`));
    });
  });
});

describe('ruby: a lossy discriminated base that an operation still refers to', () => {
  // The rewrite does not change a request body. The method of this operation
  // takes the fields of the base as keywords, and its signature can name the
  // class, so the class stays.
  const withBody: Service[] = [
    {
      name: 'Radar',
      operations: [
        ...services[0]!.operations,
        makeOp({
          name: 'reportEvidence',
          httpMethod: 'post',
          path: '/radar/reports',
          requestBody: ref('Evidence'),
          response: ref('Detection'),
        }),
      ],
    },
  ];
  const emitted = emit(models, withBody);

  it('keeps the class and the signature of that base', () => {
    expect(emitted.models.map((f) => f.path)).toContain('lib/workos/radar/evidence.rb');
    expect(emitted.signatures.map((f) => f.path)).toContain('rbi/workos/evidence.rbi');
    expect(content(emitted.resources, 'lib/workos/radar.rb')).toContain(
      '    def report_evidence(\n      summary:,\n      allowed_by: nil,',
    );
  });

  it('decodes a reference to the base to the class of the variant', () => {
    expect(content(emitted.models, 'lib/workos/radar/detection.rb')).toContain(
      `      @evidence = hash[:evidence] ? ${evidenceCase('hash[:evidence]', 'self.class.normalize(hash[:evidence])[:control]')} : nil`,
    );
  });

  it('writes no class for a base that no operation refers to', () => {
    expect(emitted.models.map((f) => f.path).filter((path) => path.endsWith('/repeat_sign_up_details.rb'))).toEqual([]);
  });
});

describe('ruby: a lossy discriminated base that an operation returns', () => {
  it('gets no class, with the content entry that the parser gives', () => {
    // The parser gives `response` and its entry of `responseContents` the same
    // object. The rewrite replaces that type, so no type names the base.
    const response = ref('Evidence');
    const parsed = makeOp({
      name: 'getEvidence',
      path: '/radar/evidence/{id}',
      pathParams: idParam,
      response,
      responseContents: [{ contentType: 'application/json', type: response }],
    });
    const emitted = emit(models, [{ name: 'Radar', operations: [services[0]!.operations[0]!, parsed] }]);
    expect(emitted.models.map((f) => f.path).filter((path) => path.endsWith('/evidence.rb'))).toEqual([]);
    expect(emitted.signatures.map((f) => f.path)).not.toContain('rbi/workos/evidence.rbi');
    expect(content(emitted.resources, 'lib/workos/radar.rb')).toContain(
      '    # @return [WorkOS::BotDetection, WorkOS::RepeatSignUp]',
    );
  });
});

describe('ruby: two models that refer to two different lossy bases', () => {
  // The two bases have no field, so `Left` and `Right` had the same shape,
  // and `Right` was an alias of `Left`. They decode to different classes.
  const pair: Model[] = [
    { name: 'Left', fields: [{ name: 'value', type: ref('LeftBase'), required: true }] },
    { name: 'Right', fields: [{ name: 'value', type: ref('RightBase'), required: true }] },
    { name: 'LeftBase', fields: [], discriminator: { property: 'kind', mapping: { number: 'LeftNumber' } } },
    { name: 'RightBase', fields: [], discriminator: { property: 'kind', mapping: { text: 'RightText' } } },
    {
      name: 'LeftNumber',
      fields: [
        { name: 'kind', type: literal('number'), required: true },
        { name: 'number', type: integer, required: true },
      ],
    },
    {
      name: 'RightText',
      fields: [
        { name: 'kind', type: literal('text'), required: true },
        { name: 'text', type: string, required: true },
      ],
    },
  ];
  const pairServices: Service[] = [
    {
      name: 'Pairs',
      operations: [
        makeOp({ name: 'getLeft', path: '/left', response: ref('Left') }),
        makeOp({ name: 'getRight', path: '/right', response: ref('Right') }),
      ],
    },
  ];
  const emitted = emit(pair, pairServices);

  it('writes a class for each of them, in lib/ and in rbi/', () => {
    const left = content(emitted.models, 'lib/workos/pairs/left.rb');
    const right = content(emitted.models, 'lib/workos/pairs/right.rb');
    expect(left).toContain('when "number" then WorkOS::LeftNumber.new(hash[:value])');
    expect(right).toContain('  class Right < WorkOS::Types::BaseModel');
    expect(right).toContain('when "text" then WorkOS::RightText.new(hash[:value])');
    expect(content(emitted.signatures, 'rbi/workos/right.rbi')).toContain('  class Right\n');
  });
});

describe('ruby: a webhook event whose data is a lossy discriminated base', () => {
  const user: Model = { name: 'User', fields: [{ name: 'id', type: string, required: true }] };
  const envelope = (name: string, eventName: string, data: string): Model => ({
    name,
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'event', type: literal(eventName), required: true },
      { name: 'created_at', type: string, required: true },
      { name: 'data', type: ref(data), required: true },
    ],
  });
  const eventModels = [
    ...models,
    user,
    envelope('UserCreated', 'user.created', 'User'),
    envelope('EvidenceCreated', 'evidence.created', 'Evidence'),
  ];

  it('leaves the event out of the map: the map has one class for each event, and the Hash has each field', () => {
    const map = content(emit(eventModels).models, 'lib/workos/webhook_event_data_models.rb');
    expect(map).toContain('      "user.created" => "WorkOS::User"');
    expect(map).not.toContain('evidence.created');
    expect(map).not.toContain('WorkOS::Evidence');
  });
});

describe('ruby: a discriminated base that is not lossy', () => {
  it('keeps its class, and the plain decode of a reference to it', () => {
    const emitted = emit();
    expect(emitted.models.map((f) => f.path)).toContain('lib/workos/radar/event.rb');
    expect(emitted.signatures.map((f) => f.path)).toContain('rbi/workos/event.rbi');
    expect(content(emitted.resources, 'lib/workos/radar.rb')).toContain(
      '      result = WorkOS::Event.new(response.body)',
    );
  });

  it('changes nothing for a spec that has no lossy base', () => {
    const kept = [event, detectionCreated, botDetails, organizationOwner, userOwner];
    const getEvent = services[0]!.operations.at(-1)!;
    const ctx = makeCtx(makeSpec(kept, [{ name: 'Radar', operations: [getEvent] }]));
    // The generators get the same objects, so they write the same files.
    expect(variantModels(kept, ctx)).toBe(kept);
    expect(variantOperation(getEvent, ctx)).toBe(getEvent);
    expect(lossyBaseViewOf(ctx).unreferenced.size).toBe(0);
  });
});
