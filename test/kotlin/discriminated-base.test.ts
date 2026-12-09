import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, ResolvedOperation, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { kotlinEmitter } from '../../src/kotlin/index.js';

// The shapes of the Radar detection schemas, made by hand.
//
// `Evidence` is `allOf [{ summary, allowed_by }, { discriminator: control, oneOf }]`:
// its IR model has the base fields only. `RepeatSignUpDetails` is the same
// shape with no base field, and a variant of `Evidence` refers to it. The SDK
// must read a reference to one of them as the data class of the variant.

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
  description: 'Why the detection fired.',
  fields: [
    { name: 'summary', type: string, required: true, description: 'A summary for a person.' },
    { name: 'allowed_by', type: ref('AllowedBy'), required: false },
  ],
  discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' } },
};
const allowedBy: Model = { name: 'AllowedBy', fields: [{ name: 'list_id', type: string, required: true }] };
const botDetection: Model = {
  name: 'BotDetection',
  fields: [
    { name: 'summary', type: string, required: true, description: 'A summary for a person.' },
    { name: 'allowed_by', type: ref('AllowedBy'), required: false },
    { name: 'control', type: literal('bot_detection'), required: true },
    { name: 'details', type: ref('BotDetails'), required: true },
  ],
};
const botDetails: Model = { name: 'BotDetails', fields: [{ name: 'score', type: integer, required: true }] };
const repeatSignUp: Model = {
  name: 'RepeatSignUp',
  fields: [
    { name: 'summary', type: string, required: true, description: 'A summary for a person.' },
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
  ],
};
const normalizedEmail: Model = {
  name: 'NormalizedEmail',
  fields: [
    { name: 'matched_on', type: literal('normalized_email'), required: true },
    { name: 'matched_user_id', type: string, required: true },
  ],
};
/** A discriminated base that has each field of its variant: the data class of the base loses nothing. */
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
  allowedBy,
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
function op(name: string, path: string, response: TypeRef): Service['operations'][number] {
  return {
    name,
    httpMethod: 'get',
    path,
    pathParams: path.includes('{id}') ? idParam : [],
    queryParams: [],
    headerParams: [],
    response,
    errors: [],
    injectIdempotencyKey: false,
  };
}
const radarServices: Service[] = [
  {
    name: 'Radar',
    operations: [
      op('getDetection', '/radar/detections/{id}', ref('Detection')),
      op('getEvidence', '/radar/evidence/{id}', ref('Evidence')),
      op('getEvent', '/radar/events/{id}', ref('Event')),
    ],
  },
];

function makeCtx(models: Model[], services: Service[] = radarServices, extra: Partial<EmitterContext> = {}) {
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.workos.com',
    services,
    models,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  const resolvedOperations = services.flatMap((service) =>
    service.operations.map((operation) => ({
      service,
      operation,
      methodName: operation.name,
      mountOn: service.name,
    })),
  ) as ResolvedOperation[];
  const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec, resolvedOperations, ...extra };
  return { spec, ctx };
}

const MODELS_DIR = 'src/main/kotlin/com/workos/models/';

function emitModels(models: Model[], extra: Partial<EmitterContext> = {}): Map<string, string> {
  const { ctx } = makeCtx(models, radarServices, extra);
  kotlinEmitter.generateEnums([], ctx);
  return byClass(kotlinEmitter.generateModels(models, ctx));
}

function byClass(files: GeneratedFile[]): Map<string, string> {
  return new Map(
    files.filter((f) => f.path.startsWith(MODELS_DIR)).map((f) => [f.path.slice(MODELS_DIR.length, -3), f.content]),
  );
}

function emitTests(models: Model[], services: Service[] = radarServices): GeneratedFile[] {
  const { spec, ctx } = makeCtx(models, services);
  kotlinEmitter.generateEnums([], ctx);
  return kotlinEmitter.generateTests(spec, ctx);
}

/** The lines of one generated file or block, as one text. */
const text = (...lines: string[]): string => lines.join('\n');

/** The text of one generated round-trip test, from its name to the end of its block. */
function roundTripBlock(files: GeneratedFile[], cls: string): string {
  const content = files.find((f) => f.path.endsWith('GeneratedModelRoundTripTest.kt'))!.content;
  const start = content.indexOf(`  fun \`${cls} round-trips through Jackson\`() {`);
  if (start === -1) return '';
  return content.slice(start, content.indexOf('\n  }\n', start) + 5);
}

const EVIDENCE_KT = text(
  'package com.workos.models',
  '',
  'import com.fasterxml.jackson.annotation.JsonAnyGetter',
  'import com.fasterxml.jackson.annotation.JsonAnySetter',
  'import com.fasterxml.jackson.annotation.JsonIgnoreProperties',
  'import com.fasterxml.jackson.annotation.JsonProperty',
  'import com.fasterxml.jackson.annotation.JsonSubTypes',
  'import com.fasterxml.jackson.annotation.JsonTypeInfo',
  '',
  '/**',
  ' * Why the detection fired.',
  ' *',
  ' * The `control` field of the payload selects the variant. A value that this',
  ' * version of the SDK does not know gives [Unknown].',
  ' *',
  ' * Usage from Kotlin:',
  ' * ```kotlin',
  ' * when (val v: Evidence = receivedFromApi()) {',
  ' *   is BotDetection -> handle(v)',
  ' *   else -> handleOther(v)',
  ' * }',
  ' * ```',
  ' *',
  ' * Usage from Java:',
  ' * ```java',
  ' * Evidence v = receivedFromApi();',
  ' * if (v instanceof BotDetection) {',
  ' *     handle((BotDetection) v);',
  ' * }',
  ' * ```',
  ' */',
  '@JsonTypeInfo(',
  '  use = JsonTypeInfo.Id.NAME,',
  '  include = JsonTypeInfo.As.EXISTING_PROPERTY,',
  '  property = "control",',
  '  visible = true,',
  '  defaultImpl = Evidence.Unknown::class',
  ')',
  '@JsonSubTypes(',
  '  JsonSubTypes.Type(value = BotDetection::class, name = "bot_detection"),',
  '  JsonSubTypes.Type(value = RepeatSignUp::class, name = "repeat_sign_up")',
  ')',
  'sealed interface Evidence {',
  '  /** A summary for a person. */',
  '  val summary: String',
  '',
  '  /** The allowed by. */',
  '  val allowedBy: AllowedBy?',
  '',
  '  /**',
  '   * A variant that this version of the SDK does not know.',
  '   *',
  '   * [additionalProperties] holds the `control` value and each other field',
  '   * of the payload that is not a property of this class.',
  '   */',
  '  @JsonTypeInfo(use = JsonTypeInfo.Id.NONE)',
  '  @JsonIgnoreProperties("additionalProperties")',
  '  data class Unknown(',
  '    /** A summary for a person. */',
  '    @JsonProperty("summary")',
  '    override val summary: String,',
  '',
  '    /** The allowed by. */',
  '    @JsonProperty("allowed_by")',
  '    override val allowedBy: AllowedBy? = null,',
  '',
  '    /** Additional properties not captured by named fields */',
  '    @param:JsonAnySetter',
  '    @get:JsonAnyGetter',
  '    @get:JsonIgnoreProperties("summary", "allowed_by")',
  '    val additionalProperties: Map<String, Any>',
  '  ) : Evidence',
  '}',
  '',
);

const REPEAT_SIGN_UP_DETAILS_KT = text(
  'package com.workos.models',
  '',
  'import com.fasterxml.jackson.annotation.JsonAnyGetter',
  'import com.fasterxml.jackson.annotation.JsonAnySetter',
  'import com.fasterxml.jackson.annotation.JsonIgnoreProperties',
  'import com.fasterxml.jackson.annotation.JsonSubTypes',
  'import com.fasterxml.jackson.annotation.JsonTypeInfo',
  '',
  '/**',
  ' * RepeatSignUpDetails model.',
  ' *',
  ' * The `matched_on` field of the payload selects the variant. A value that this',
  ' * version of the SDK does not know gives [Unknown].',
  ' *',
  ' * Usage from Kotlin:',
  ' * ```kotlin',
  ' * when (val v: RepeatSignUpDetails = receivedFromApi()) {',
  ' *   is RepeatSignUpDetailsEmail -> handle(v)',
  ' *   else -> handleOther(v)',
  ' * }',
  ' * ```',
  ' *',
  ' * Usage from Java:',
  ' * ```java',
  ' * RepeatSignUpDetails v = receivedFromApi();',
  ' * if (v instanceof RepeatSignUpDetailsEmail) {',
  ' *     handle((RepeatSignUpDetailsEmail) v);',
  ' * }',
  ' * ```',
  ' */',
  '@JsonTypeInfo(',
  '  use = JsonTypeInfo.Id.NAME,',
  '  include = JsonTypeInfo.As.EXISTING_PROPERTY,',
  '  property = "matched_on",',
  '  visible = true,',
  '  defaultImpl = RepeatSignUpDetails.Unknown::class',
  ')',
  '@JsonSubTypes(',
  '  JsonSubTypes.Type(value = RepeatSignUpDetailsEmail::class, name = "email"),',
  '  JsonSubTypes.Type(value = NormalizedEmail::class, name = "normalized_email")',
  ')',
  'sealed interface RepeatSignUpDetails {',
  '  /**',
  '   * A variant that this version of the SDK does not know.',
  '   *',
  '   * [additionalProperties] holds the `matched_on` value and each other field',
  '   * of the payload that is not a property of this class.',
  '   */',
  '  @JsonTypeInfo(use = JsonTypeInfo.Id.NONE)',
  '  @JsonIgnoreProperties("additionalProperties")',
  '  data class Unknown(',
  '    /** Additional properties not captured by named fields */',
  '    @param:JsonAnySetter',
  '    @get:JsonAnyGetter',
  '    val additionalProperties: Map<String, Any>',
  '  ) : RepeatSignUpDetails',
  '}',
  '',
);

const BOT_DETECTION_KT = text(
  'package com.workos.models',
  '',
  'import com.fasterxml.jackson.annotation.JsonProperty',
  'import com.fasterxml.jackson.annotation.JsonTypeInfo',
  '',
  '/** BotDetection model. */',
  '@JsonTypeInfo(use = JsonTypeInfo.Id.NONE)',
  'data class BotDetection(',
  '  /** A summary for a person. */',
  '  @JsonProperty("summary")',
  '  override val summary: String,',
  '',
  '  /** The details. */',
  '  @JsonProperty("details")',
  '  val details: BotDetails,',
  '',
  '  /** The allowed by. */',
  '  @JsonProperty("allowed_by")',
  '  override val allowedBy: AllowedBy? = null,',
  '',
  '  /** Always `"bot_detection"`. */',
  '  @JsonProperty("control")',
  '  val control: String = "bot_detection"',
  ') : Evidence',
  '',
);

describe('kotlin: a lossy discriminated base', () => {
  it('writes the base as a sealed interface that reads each variant', () => {
    expect(emitModels(radarModels).get('Evidence')).toBe(EVIDENCE_KT);
  });

  it('writes a base with no field as a sealed interface', () => {
    expect(emitModels(radarModels).get('RepeatSignUpDetails')).toBe(REPEAT_SIGN_UP_DETAILS_KT);
  });

  it('makes the data class of each variant implement the interface', () => {
    const files = emitModels(radarModels);
    expect(files.get('BotDetection')).toBe(BOT_DETECTION_KT);
    expect(files.get('RepeatSignUp')).toContain(') : Evidence');
    for (const variant of ['RepeatSignUpDetailsEmail', 'NormalizedEmail']) {
      const content = files.get(variant)!;
      expect(content).toContain('@JsonTypeInfo(use = JsonTypeInfo.Id.NONE)\ndata class');
      expect(content).toContain(') : RepeatSignUpDetails');
      // The interface declares no property, so the class overrides none.
      expect(content).not.toContain('override');
    }
  });

  it('keeps the type of each reference to the base', () => {
    const files = emitModels(radarModels);
    const container = files.get('Detection')!;
    expect(container).toContain('val evidence: Evidence?');
    expect(container).toContain('val history: List<Evidence>? = null');
    expect(container).toContain('val byControl: Map<String, Evidence>? = null');
    expect(files.get('RepeatSignUp')).toContain('val details: RepeatSignUpDetails,');
  });

  it('does not change a base that has each field of its variants', () => {
    const files = emitModels(radarModels);
    const alone = emitModels([event, detectionCreated]);
    expect(files.get('Event')).toBe(alone.get('Event'));
    expect(files.get('DetectionCreated')).toBe(alone.get('DetectionCreated'));
    expect(files.get('Event')).toContain('data class Event(');
    expect(files.get('DetectionCreated')).not.toContain('JsonTypeInfo');
    expect(files.get('DetectionCreated')).not.toContain(': Event');
  });

  it('declares a property only when each variant has it with the same type', () => {
    // `note` is required in the base. One variant has it as an optional field,
    // so its property is `String?`, which cannot override a `String` property.
    const note = { name: 'note', type: string, required: true };
    const models = radarModels.map((model) => {
      if (model.name === 'Evidence' || model.name === 'BotDetection')
        return { ...model, fields: [...model.fields, note] };
      if (model.name === 'RepeatSignUp') return { ...model, fields: [...model.fields, { ...note, required: false }] };
      return model;
    });
    const files = emitModels(models);
    const base = files.get('Evidence')!;
    expect(base).toContain('  val summary: String\n');
    expect(base).not.toContain('note');
    expect(files.get('BotDetection')).toContain('  val note: String,');
    expect(files.get('RepeatSignUp')).toContain('  val note: String? = null\n');
    expect(files.get('RepeatSignUp')).not.toContain('override val note');
  });

  it('keeps the base and its variants out of the structural deduplication', () => {
    // `Twin` has the fields of a variant, and `Summary` has the fields of the
    // base. A `typealias` between them would remove the interface or the
    // supertype. Two other models of one shape still give one class.
    const twin: Model = { name: 'Twin', fields: normalizedEmail.fields };
    const summary: Model = { name: 'Summary', fields: evidence.fields };
    const pairA: Model = { name: 'PairA', fields: botDetails.fields };
    const files = emitModels([...radarModels, twin, summary, pairA]);
    expect(files.get('NormalizedEmail')).toContain('data class NormalizedEmail(');
    expect(files.get('Twin')).toContain('data class Twin(');
    expect(files.get('Twin')).not.toContain('RepeatSignUpDetails');
    expect(files.get('Evidence')).toContain('sealed interface Evidence {');
    expect(files.get('Summary')).toContain('data class Summary(');
    expect(files.get('BotDetails')).toContain('typealias BotDetails = PairA');
  });

  it('leaves the base a data class when Jackson cannot read a variant from one interface', () => {
    // A variant with a discriminator of its own.
    const nested = radarModels.map((model) =>
      model.name === 'NormalizedEmail'
        ? { ...model, discriminator: { property: 'kind', mapping: { a: 'BotDetails' } } }
        : model,
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const withNested = emitModels(nested);
    const warnings = warn.mock.calls.map((call) => String(call[0]));
    warn.mockRestore();
    expect(warnings.filter((message) => message.includes('RepeatSignUpDetails stays a data class'))).toHaveLength(1);
    expect(withNested.get('RepeatSignUpDetails')).toContain('class RepeatSignUpDetails\n');
    expect(withNested.get('RepeatSignUpDetailsEmail')).not.toContain('RepeatSignUpDetails\n');
    expect(withNested.get('Evidence')).toContain('sealed interface Evidence {');

    // A variant that the run does not have.
    const { ctx } = makeCtx(radarModels);
    const withoutVariant = byClass(
      kotlinEmitter.generateModels(
        radarModels.filter((model) => model.name !== 'NormalizedEmail'),
        ctx,
      ),
    );
    expect(withoutVariant.get('RepeatSignUpDetails')).toContain('class RepeatSignUpDetails\n');
    expect(withoutVariant.get('RepeatSignUpDetailsEmail')).not.toContain(': RepeatSignUpDetails');
  });

  describe('in a scoped run', () => {
    const basePath = `${MODELS_DIR}RepeatSignUpDetails.kt`;
    const scoped = (modelNames: string[], outputDir?: string): Partial<EmitterContext> => ({
      scopedServices: new Set(['Radar']),
      scopedModelNames: new Set(modelNames),
      priorTargetManifestPaths: new Set(radarModels.map((model) => `${MODELS_DIR}${model.name}.kt`)),
      outputDir,
    });
    const withPriorBase = (content: string, run: (outputDir: string) => void): void => {
      const outputDir = mkdtempSync(join(tmpdir(), 'oagen-kotlin-sealed-'));
      try {
        mkdirSync(dirname(join(outputDir, basePath)), { recursive: true });
        writeFileSync(join(outputDir, basePath), content);
        run(outputDir);
      } finally {
        rmSync(outputDir, { recursive: true, force: true });
      }
    };

    it('writes the interface and its variants together', () => {
      const files = emitModels(
        radarModels,
        scoped(['RepeatSignUp', 'RepeatSignUpDetails', 'RepeatSignUpDetailsEmail', 'NormalizedEmail']),
      );
      expect([...files.keys()].sort()).toEqual([
        'NormalizedEmail',
        'RepeatSignUp',
        'RepeatSignUpDetails',
        'RepeatSignUpDetailsEmail',
      ]);
      expect(files.get('RepeatSignUpDetails')).toBe(REPEAT_SIGN_UP_DETAILS_KT);
      expect(files.get('NormalizedEmail')).toContain(') : RepeatSignUpDetails');
      // The base `Evidence` is not in scope, and no file of it is on the disk.
      expect(files.get('RepeatSignUp')).not.toContain(': Evidence');
      expect(files.get('RepeatSignUp')).not.toContain('override');
    });

    it('does not name the interface in a variant when the file of the base is a data class', () => {
      // The file that an earlier version of the emitter wrote.
      withPriorBase(
        'package com.workos.models\n\n/** RepeatSignUpDetails model. */\nclass RepeatSignUpDetails\n',
        (dir) => {
          const files = emitModels(radarModels, scoped(['NormalizedEmail'], dir));
          expect([...files.keys()]).toEqual(['NormalizedEmail']);
          expect(files.get('NormalizedEmail')).not.toContain('RepeatSignUpDetails');
          expect(files.get('NormalizedEmail')).not.toContain('JsonTypeInfo');
        },
      );
    });

    it('names the interface in a variant when the file of the base is the interface', () => {
      withPriorBase(REPEAT_SIGN_UP_DETAILS_KT, (dir) => {
        const files = emitModels(radarModels, scoped(['NormalizedEmail'], dir));
        expect([...files.keys()]).toEqual(['NormalizedEmail']);
        expect(files.get('NormalizedEmail')).toContain('@JsonTypeInfo(use = JsonTypeInfo.Id.NONE)\ndata class');
        expect(files.get('NormalizedEmail')).toContain(') : RepeatSignUpDetails');
      });
    });
  });

  describe('generated tests', () => {
    it('reads each variant and an unknown discriminator through the interface', () => {
      const rewritten = (tree: string): string =>
        `mapper.readTree(mapper.writeValueAsString(mapper.treeToValue(${tree}, cls)))`;
      expect(roundTripBlock(emitTests(radarModels), 'RepeatSignUpDetails')).toBe(
        text(
          '  fun `RepeatSignUpDetails round-trips through Jackson`() {',
          '    val cls = RepeatSignUpDetails::class.java',
          '    val json1 = "{\\"matched_on\\": \\"email\\", \\"prior_sign_ups\\": 0}"',
          '    val parsed1 = mapper.readValue(json1, cls)',
          '    assertTrue(parsed1 is RepeatSignUpDetailsEmail)',
          '    val written1 = mapper.readTree(mapper.writeValueAsString(parsed1))',
          '    assertEquals("email", written1.get("matched_on").asText())',
          `    assertEquals(written1, ${rewritten('written1')})`,
          '    val json2 = "{\\"matched_on\\": \\"normalized_email\\", \\"matched_user_id\\": \\"sample\\"}"',
          '    val parsed2 = mapper.readValue(json2, cls)',
          '    assertTrue(parsed2 is NormalizedEmail)',
          '    val written2 = mapper.readTree(mapper.writeValueAsString(parsed2))',
          '    assertEquals("normalized_email", written2.get("matched_on").asText())',
          `    assertEquals(written2, ${rewritten('written2')})`,
          '    val unknownJson = "{\\"matched_on\\": \\"unknown_variant\\", \\"extra\\": true}"',
          '    val unknown = mapper.readValue(unknownJson, cls)',
          '    assertTrue(unknown is RepeatSignUpDetails.Unknown)',
          '    val unknownWritten = mapper.readTree(mapper.writeValueAsString(unknown))',
          '    assertEquals("unknown_variant", unknownWritten.get("matched_on").asText())',
          '    assertTrue(unknownWritten.get("extra").asBoolean())',
          `    assertEquals(unknownWritten, ${rewritten('unknownWritten')})`,
          '  }',
          '',
        ),
      );
    });

    it('gives a field of the type of the base the sample of a variant', () => {
      // `RepeatSignUp.details` is the nested base. Its sample selects a variant.
      const block = roundTripBlock(emitTests(radarModels), 'Evidence');
      expect(block).toContain('\\"control\\": \\"repeat_sign_up\\", \\"details\\": {\\"matched_on\\": \\"email\\"');
      expect(block).toContain('assertTrue(parsed2 is RepeatSignUp)');
      expect(block).toContain('val unknownJson = "{\\"control\\": \\"unknown_variant\\", \\"summary\\": \\"sample\\"');
      expect(block).toContain('assertTrue(unknown is Evidence.Unknown)');
    });

    it('keeps the round-trip test of each variant and of each other model', () => {
      const files = emitTests(radarModels);
      expect(roundTripBlock(files, 'NormalizedEmail')).toContain('mapper.readValue(json, NormalizedEmail::class.java)');
      expect(roundTripBlock(files, 'Event')).toContain('mapper.readValue(json, Event::class.java)');
      const alone = emitTests([event, detectionCreated], []);
      expect(roundTripBlock(files, 'Event')).toBe(roundTripBlock(alone, 'Event'));
    });

    it('asserts the properties of the interface on a response of the type of the base', () => {
      const content = emitTests(radarModels).find((f) => f.path.endsWith('RadarTest.kt'))!.content;
      const start = content.indexOf('fun `getEvidence returns a typed response`()');
      const test = content.slice(start, content.indexOf('\n  }\n', start));
      // The body is the sample of the first variant.
      expect(test).toContain('\\"control\\": \\"bot_detection\\", \\"details\\": {\\"score\\": 0}');
      expect(test).toContain('assertEquals("sample", result.summary)');
      // `control` and `details` are properties of the variant only.
      expect(test).not.toContain('result.control');
      expect(test).not.toContain('result.details');
    });

    it('writes the test of a base only when a scoped run writes the base', () => {
      const scopedTests = (modelNames: string[]): GeneratedFile[] => {
        const { spec, ctx } = makeCtx(radarModels, radarServices, {
          scopedServices: new Set(['Radar']),
          scopedModelNames: new Set(modelNames),
          priorTargetManifestPaths: new Set(radarModels.map((model) => `${MODELS_DIR}${model.name}.kt`)),
        });
        kotlinEmitter.generateEnums([], ctx);
        return kotlinEmitter.generateTests(spec, ctx);
      };
      // The file of the base on the disk can be a data class. A test that
      // names `RepeatSignUpDetails.Unknown` does not compile then.
      const variantOnly = scopedTests(['NormalizedEmail']);
      expect(roundTripBlock(variantOnly, 'NormalizedEmail')).not.toBe('');
      expect(roundTripBlock(variantOnly, 'RepeatSignUpDetails')).toBe('');

      const family = scopedTests(['RepeatSignUpDetails', 'RepeatSignUpDetailsEmail', 'NormalizedEmail']);
      expect(roundTripBlock(family, 'RepeatSignUpDetails')).toContain(
        'assertTrue(unknown is RepeatSignUpDetails.Unknown)',
      );
    });

    it('selects an unknown discriminator that the mapping does not have', () => {
      const models = radarModels.map((model) =>
        model.name === 'RepeatSignUpDetails'
          ? {
              ...model,
              discriminator: {
                property: 'matched_on',
                mapping: { ...model.discriminator!.mapping, unknown_variant: 'NormalizedEmail' },
              },
            }
          : model,
      );
      const block = roundTripBlock(emitTests(models), 'RepeatSignUpDetails');
      expect(block).toContain('val unknownJson = "{\\"matched_on\\": \\"unknown_variant_\\", \\"extra\\": true}"');
      // The sample of `NormalizedEmail` has its own constant, so the test does
      // not read it for the value `unknown_variant`.
      expect(block).not.toContain('json3');
    });
  });
});
