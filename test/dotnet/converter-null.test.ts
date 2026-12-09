import { describe, it, expect, beforeEach } from 'vitest';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { dotnetEmitter } from '../../src/dotnet/index.js';
import { discriminatedUnions } from '../../src/dotnet/type-map.js';

// Newtonsoft.Json calls `ReadJson` of a converter for a JSON `null` also: for
// an item of a list, a value of a dictionary and a response body, and for a
// property when the serializer does not ignore a null value. `JObject.Load`
// throws for a null token. Thus each converter that loads an object must
// return `null` for a null token first.

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const literal = (value: string): TypeRef => ({ kind: 'literal', value });
const nullable = (inner: TypeRef): TypeRef => ({ kind: 'nullable', inner });

/** An inline discriminated `oneOf`, as the IR has it for `ApiKey.owner`. */
const owner: TypeRef = {
  kind: 'union',
  compositionKind: 'oneOf',
  variants: [ref('OrganizationOwner'), ref('UserOwner')],
  discriminator: { property: 'type', mapping: { organization: 'OrganizationOwner', user: 'UserOwner' } },
};

const models: Model[] = [
  {
    name: 'Detection',
    fields: [
      { name: 'id', type: string, required: true },
      { name: 'evidence', type: nullable(ref('Evidence')), required: true },
      { name: 'history', type: { kind: 'array', items: nullable(ref('Evidence')) }, required: true },
      { name: 'by_control', type: { kind: 'map', valueType: nullable(ref('Evidence')) }, required: true },
      { name: 'owner', type: nullable(owner), required: true },
    ],
  },
  {
    name: 'Evidence',
    fields: [{ name: 'summary', type: string, required: true }],
    discriminator: { property: 'control', mapping: { bot_detection: 'BotDetection', repeat_sign_up: 'RepeatSignUp' } },
  },
  {
    name: 'BotDetection',
    fields: [
      { name: 'summary', type: string, required: true },
      { name: 'control', type: literal('bot_detection'), required: true },
      { name: 'score', type: integer, required: true },
    ],
  },
  {
    name: 'RepeatSignUp',
    fields: [
      { name: 'summary', type: string, required: true },
      { name: 'control', type: literal('repeat_sign_up'), required: true },
      { name: 'prior_sign_ups', type: integer, required: true },
    ],
  },
  {
    name: 'OrganizationOwner',
    fields: [
      { name: 'type', type: literal('organization'), required: true },
      { name: 'organization_id', type: string, required: true },
    ],
  },
  {
    name: 'UserOwner',
    fields: [
      { name: 'type', type: literal('user'), required: true },
      { name: 'user_id', type: string, required: true },
    ],
  },
];

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: 'https://api.example.com',
  services: [],
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

const ENTITIES = 'src/WorkOS.net/Entities';
const UTILITIES = 'src/WorkOS.net/Client/Utilities';

function content(files: GeneratedFile[], path: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} in ${files.map((f) => f.path).join(', ')}`);
  return file.content;
}

/** The first statements of `ReadJson`: the null token returns before the object loads. */
const READS_NULL_FIRST = [
  '        {',
  '            if (reader.TokenType == JsonToken.Null)',
  '            {',
  '                return null;',
  '            }',
  '',
  '            var jObject = JObject.Load(reader);',
].join('\n');

describe('dotnet: a JSON null at a reference to a discriminated type', () => {
  beforeEach(() => {
    // The registry of union converters is a module global.
    discriminatedUnions.clear();
  });

  it('keeps the nullable type in each position that the converter of the base class reads', () => {
    const detectionClass = content(dotnetEmitter.generateModels(models, ctx), `${ENTITIES}/Detection.cs`);
    expect(detectionClass).toContain('public Evidence? Evidence { get; set; }');
    expect(detectionClass).toContain('public List<Evidence?> History { get; set; } = default!;');
    expect(detectionClass).toContain('public Dictionary<string, Evidence?> ByControl { get; set; } = default!;');
  });

  it('returns null from the converter of a discriminated base, before the converter loads an object', () => {
    const converter = content(
      dotnetEmitter.generateModels(models, ctx),
      `${UTILITIES}/EvidenceDiscriminatorConverter.cs`,
    );
    expect(converter).toContain(READS_NULL_FIRST);
    // A value that is not null still decodes to the class of its variant.
    expect(converter).toContain('case "bot_detection": target = new BotDetection(); break;');
    expect(converter).toContain('serializer.Populate(jObject.CreateReader(), target);');
  });

  it('returns null from the converter of a union field, before the converter loads an object', () => {
    const files = dotnetEmitter.generateModels(models, ctx);
    expect(content(files, `${ENTITIES}/Detection.cs`)).toContain(
      '[Newtonsoft.Json.JsonConverter(typeof(OrganizationOwnerDiscriminatorConverter))]\n        public object? Owner { get; set; }',
    );
    const converter = content(files, `${UTILITIES}/OrganizationOwnerDiscriminatorConverter.cs`);
    expect(converter).toContain(READS_NULL_FIRST);
    expect(converter).toContain('case "organization": return jObject.ToObject<OrganizationOwner>(serializer);');
  });
});
