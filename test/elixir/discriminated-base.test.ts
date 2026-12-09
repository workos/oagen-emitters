import { describe, it, expect } from 'vitest';
import type { GeneratedFile, Model, Service, TypeRef } from '@workos/oagen';
import { elixirEmitter } from '../../src/elixir/index.js';
import { generateModels } from '../../src/elixir/models.js';
import { generateResources } from '../../src/elixir/resources.js';
import { generateTests } from '../../src/elixir/tests.js';
import { makeSpec, makeCtx, makeOp } from './helpers.js';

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
];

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
      makeOp({ name: 'getEvent', path: '/radar/events/{id}', pathParams: idParam, response: ref('Event') }),
    ],
  },
];

const EVIDENCE_CAST =
  '"control", %{"bot_detection" => &Acme.BotDetection.from_map/1, "repeat_sign_up" => &Acme.RepeatSignUp.from_map/1})';
const EVIDENCE_TYPE = 'Acme.BotDetection.t() | Acme.RepeatSignUp.t()';
const EVIDENCE_DUMP = [
  'fn',
  '%Acme.BotDetection{} = variant -> Acme.BotDetection.to_map(variant)',
  '%Acme.RepeatSignUp{} = variant -> Acme.RepeatSignUp.to_map(variant)',
  'end',
].join('\n');

function emit(
  specModels: Model[] = models,
  specServices: Service[] = services,
): { models: GeneratedFile[]; resources: GeneratedFile[]; tests: GeneratedFile[] } {
  const spec = makeSpec({ models: specModels, services: specServices });
  const ctx = makeCtx(spec);
  return {
    models: elixirEmitter.generateModels(specModels, ctx),
    resources: elixirEmitter.generateResources(specServices, ctx),
    tests: elixirEmitter.generateTests(spec, ctx),
  };
}

function content(files: GeneratedFile[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} in ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}

describe('elixir: a reference to a lossy discriminated base', () => {
  describe('in a model', () => {
    const files = emit().models;
    const detectionModule = content(files, 'lib/acme/detection.ex');

    it('casts a nullable field to the struct of the variant', () => {
      expect(detectionModule).toContain(`evidence: Acme.Cast.discriminated(map["evidence"], ${EVIDENCE_CAST},`);
    });

    it('casts each item of an array and each value of a map', () => {
      expect(detectionModule).toContain(
        `history: Acme.Cast.list(map["history"], fn value -> Acme.Cast.discriminated(value, ${EVIDENCE_CAST} end),`,
      );
      expect(detectionModule).toContain(
        `by_control: Acme.Cast.map_values(map["by_control"], fn value -> Acme.Cast.discriminated(value, ${EVIDENCE_CAST} end)`,
      );
    });

    it('gives the field the type of the variants', () => {
      expect(detectionModule).toContain(`evidence: ${EVIDENCE_TYPE} | nil,`);
      expect(detectionModule).toContain(`history: [${EVIDENCE_TYPE}] | nil,`);
      expect(detectionModule).toContain(`by_control: %{optional(String.t()) => ${EVIDENCE_TYPE}} | nil`);
      expect(detectionModule).not.toContain('Acme.Evidence');
    });

    it('dumps the struct of the variant in to_map/1', () => {
      expect(detectionModule).toContain(`"evidence" => Acme.Cast.dump_struct(struct.evidence, ${EVIDENCE_DUMP}),`);
      expect(detectionModule).toContain(
        `"history" => Acme.Cast.list(struct.history, fn item -> Acme.Cast.dump_struct(item, ${EVIDENCE_DUMP}) end),`,
      );
      expect(detectionModule).toContain(
        `"by_control" => Acme.Cast.map_values(struct.by_control, fn item -> Acme.Cast.dump_struct(item, ${EVIDENCE_DUMP}) end)`,
      );
    });

    it('casts the field of a variant that refers to a second base', () => {
      const repeatSignUpModule = content(files, 'lib/acme/repeat_sign_up.ex');
      expect(repeatSignUpModule).toContain(
        'details: Acme.Cast.discriminated(map["details"], "matched_on", %{"email" => &Acme.RepeatSignUpDetailsEmail.from_map/1, "normalized_email" => &Acme.NormalizedEmail.from_map/1})',
      );
      expect(repeatSignUpModule).toContain('details: Acme.RepeatSignUpDetailsEmail.t() | Acme.NormalizedEmail.t()');
    });

    it('writes a module for each variant and no module for the base', () => {
      const paths = files.map((f) => f.path);
      expect(paths).toContain('lib/acme/bot_detection.ex');
      expect(paths).toContain('lib/acme/repeat_sign_up.ex');
      expect(paths).toContain('lib/acme/repeat_sign_up_details_email.ex');
      expect(paths).toContain('lib/acme/normalized_email.ex');
      expect(paths).not.toContain('lib/acme/evidence.ex');
      expect(paths).not.toContain('lib/acme/repeat_sign_up_details.ex');
    });

    it('keeps each field of the variant in its module', () => {
      const botDetectionModule = content(files, 'lib/acme/bot_detection.ex');
      expect(botDetectionModule).toContain('control: map["control"],');
      expect(botDetectionModule).toContain('details: Acme.Cast.nested(map["details"], &Acme.BotDetails.from_map/1)');
    });
  });

  describe('in an operation', () => {
    const radar = content(emit().resources, 'lib/acme/radar.ex');

    it('casts the response to the struct of the variant', () => {
      expect(radar).toContain(`{:ok, Acme.Cast.discriminated(body, ${EVIDENCE_CAST}}`);
      expect(radar).toContain(`{:ok, ${EVIDENCE_TYPE}} | {:error, Acme.Error.error()}`);
    });

    it('casts each item of a page', () => {
      expect(radar).toContain(
        `Acme.Page.from_map(body, "data", fn value -> Acme.Cast.discriminated(value, ${EVIDENCE_CAST} end, fetch_next)`,
      );
      expect(radar).toContain(`{:ok, Acme.Page.t(${EVIDENCE_TYPE})} | {:error, Acme.Error.error()}`);
    });

    it('names no base module', () => {
      expect(radar).not.toContain('Acme.Evidence');
    });
  });

  describe('in the tests and the fixtures', () => {
    const files = emit().tests;
    const variantSample = { summary: 'summary', control: 'bot_detection', details: { score: 1 } };

    it('writes the fixture of a field with the fields of the first variant', () => {
      const fixture = JSON.parse(content(files, 'test/support/fixtures/radar/get_detection.json'));
      expect(fixture.evidence).toEqual(variantSample);
      expect(fixture.history).toEqual([variantSample]);
    });

    it('writes the fixture of a response and of a page item with the fields of the first variant', () => {
      expect(JSON.parse(content(files, 'test/support/fixtures/radar/get_evidence.json'))).toEqual(variantSample);
      const page = JSON.parse(content(files, 'test/support/fixtures/radar/list_evidence.json'));
      expect(page.data).toEqual([variantSample]);
    });

    it('matches the struct of the variant that the fixture shows', () => {
      const test = content(files, 'test/acme/radar_test.exs');
      expect(test).toContain(
        'assert {:ok, %Acme.BotDetection{summary: "summary", control: "bot_detection"}} = Acme.Radar.get_evidence(client, "test_id")',
      );
      expect(test).toContain(
        'assert {:ok, %Acme.Page{data: [%Acme.BotDetection{summary: "summary", control: "bot_detection"} | _]}} = Acme.Radar.list_evidence(client)',
      );
    });

    it('keeps the union in the round-trip sample of the model that has it', () => {
      const roundTrip = content(files, 'test/acme/radar_round_trip_test.exs');
      const sample = '%{"summary" => "summary", "control" => "bot_detection", "details" => %{"score" => 1}}';
      expect(roundTrip).toContain(
        `data = %{"id" => "id", "evidence" => ${sample}, "history" => [${sample}], "by_control" => %{}}`,
      );
      expect(roundTrip).toContain('serialized = data |> Acme.Detection.from_map() |> Acme.Detection.to_map()');
    });

    it('writes a round-trip test for each variant of a response, with the union of the next level', () => {
      const roundTrip = content(files, 'test/acme/radar_round_trip_test.exs');
      expect(roundTrip).toContain('test "BotDetection round-trips between wire and struct" do');
      expect(roundTrip).toContain('test "RepeatSignUp round-trips between wire and struct" do');
      expect(roundTrip).toContain(
        'data = %{"summary" => "summary", "control" => "repeat_sign_up", "details" => %{"matched_on" => "email", "prior_sign_ups" => 1}}',
      );
      expect(roundTrip).not.toContain('Acme.Evidence');
    });
  });
});

describe('elixir: a lossy discriminated base that a request still names', () => {
  // The rewrite does not change a request body. The module of that base
  // stays, as before. The module of a base that no type names does not.
  const report = makeOp({
    name: 'reportEvidence',
    httpMethod: 'post',
    path: '/radar/reports',
    requestBody: ref('Evidence'),
    response: ref('Detection'),
  });
  const files = emit(models, [{ name: 'Radar', operations: [...services[0]!.operations, report] }]);
  const paths = files.models.map((f) => f.path);

  it('keeps the module of that base', () => {
    expect(paths).toContain('lib/acme/evidence.ex');
    expect(content(files.models, 'lib/acme/evidence.ex')).toContain('defmodule Acme.Evidence do');
  });

  it('casts each reference to the base to the struct of the variant', () => {
    expect(content(files.models, 'lib/acme/detection.ex')).toContain(
      `evidence: Acme.Cast.discriminated(map["evidence"], ${EVIDENCE_CAST},`,
    );
    expect(content(files.resources, 'lib/acme/radar.ex')).toContain(
      `{:ok, Acme.Cast.discriminated(body, ${EVIDENCE_CAST}}`,
    );
  });

  it('writes no module for a base that no type names', () => {
    expect(paths).not.toContain('lib/acme/repeat_sign_up_details.ex');
  });
});

describe('elixir: a lossy discriminated base that an operation returns', () => {
  it('gets no module, with the content entry that the parser gives', () => {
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
    const files = emit(models, [{ name: 'Radar', operations: [parsed] }]);
    expect(files.models.map((f) => f.path)).not.toContain('lib/acme/evidence.ex');
    expect(content(files.resources, 'lib/acme/radar.ex')).toContain(
      `{:ok, Acme.Cast.discriminated(body, ${EVIDENCE_CAST}}`,
    );
  });
});

describe('elixir: a discriminated base that is not lossy', () => {
  it('keeps its module and the plain cast of a reference to it', () => {
    const { models: files, resources } = emit();
    expect(files.map((f) => f.path)).toContain('lib/acme/event.ex');
    expect(content(resources, 'lib/acme/radar.ex')).toContain('{:ok, Acme.Cast.nested(body, &Acme.Event.from_map/1)}');
  });

  it('gives the same output as the generators with no rewrite', () => {
    const kept = [event, detectionCreated, botDetails];
    const keptServices: Service[] = [{ name: 'Radar', operations: [services[0]!.operations[3]!] }];
    const spec = makeSpec({ models: kept, services: keptServices });
    const ctx = makeCtx(spec);
    const strip = (files: GeneratedFile[]) => files.map((f) => ({ path: f.path, content: f.content.trimEnd() }));
    expect(strip(elixirEmitter.generateModels(kept, ctx))).toEqual(strip(generateModels(kept, ctx)));
    expect(strip(elixirEmitter.generateResources(keptServices, ctx))).toEqual(
      strip(generateResources(keptServices, ctx)),
    );
    expect(strip(elixirEmitter.generateTests(spec, ctx))).toEqual(strip(generateTests(spec, ctx)));
  });
});
