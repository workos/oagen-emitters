import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSpec, EmitterContext, GeneratedFile, Model, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { rubyEmitter } from '../../src/ruby/index.js';

// The emitter finds the lossy bases with the raw spec, as the enrichment
// reads it. This raw spec is small and made by hand. It has the three shapes
// that give an IR model a discriminator:
//
// - `Evidence`: `allOf [base, { discriminator, oneOf }]`. The base class drops
//   the fields of the variants, so a reference decodes to the variant.
// - `Application`: `allOf [base, { oneOf }]` with no explicit discriminator
//   (`ConnectApplication`). The enrichment gives the fields of the variants
//   to the base class.
// - `Credential`: `{ discriminator, oneOf }` (`DataIntegrationVendedCredential`).
//   The IR model has each field of the variants.
//
// The output for `Application` and `Credential` must not change.
const SPEC = {
  openapi: '3.1.0',
  info: { title: 'fixture', version: '1.0.0' },
  paths: {},
  components: {
    schemas: {
      Evidence: {
        allOf: [
          { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
          {
            discriminator: { propertyName: 'control' },
            oneOf: [
              { type: 'object', properties: { control: { type: 'string', const: 'bot' }, score: { type: 'integer' } } },
              {
                type: 'object',
                properties: { control: { type: 'string', const: 'brute' }, tries: { type: 'integer' } },
              },
            ],
          },
        ],
      },
      Application: {
        allOf: [
          { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          {
            oneOf: [
              { type: 'object', properties: { redirect_uri: { type: 'string' } } },
              { type: 'object', properties: { organization_id: { type: 'string' } } },
            ],
          },
        ],
      },
      Credential: {
        discriminator: { propertyName: 'auth_method' },
        oneOf: [
          {
            type: 'object',
            properties: { auth_method: { type: 'string', const: 'oauth' }, value: { type: 'string' } },
          },
          {
            type: 'object',
            properties: { auth_method: { type: 'string', const: 'api_key' }, value: { type: 'string' } },
          },
        ],
      },
    },
  },
};

const string: TypeRef = { kind: 'primitive', type: 'string' };
const integer: TypeRef = { kind: 'primitive', type: 'integer' };
const ref = (name: string): TypeRef => ({ kind: 'model', name });
const field = (name: string, type: TypeRef, required = false) => ({ name, type, required });

/** The models that the parser gives for `SPEC`, and one model that refers to each base. */
const models: Model[] = [
  {
    name: 'Holder',
    fields: [
      field('evidence', ref('Evidence'), true),
      field('application', ref('Application'), true),
      field('credential', ref('Credential'), true),
    ],
  },
  {
    name: 'Evidence',
    fields: [field('summary', string, true)],
    discriminator: { property: 'control', mapping: { bot: 'Bot', brute: 'Brute' } },
  },
  {
    name: 'Bot',
    fields: [
      field('summary', string, true),
      field('control', { kind: 'literal', value: 'bot' }),
      field('score', integer),
    ],
  },
  {
    name: 'Brute',
    fields: [
      field('summary', string, true),
      field('control', { kind: 'literal', value: 'brute' }),
      field('tries', integer),
    ],
  },
  {
    name: 'Application',
    fields: [field('id', string, true)],
    discriminator: { property: 'application_type', mapping: { oauth: 'OAuthApplication', m2m: 'M2MApplication' } },
  },
  { name: 'OAuthApplication', fields: [field('id', string, true), field('redirect_uri', string)] },
  { name: 'M2MApplication', fields: [field('id', string, true), field('organization_id', string)] },
  {
    name: 'Credential',
    fields: [field('auth_method', string), field('value', string)],
    discriminator: { property: 'auth_method', mapping: { oauth: 'OAuthCredential', api_key: 'ApiKeyCredential' } },
  },
  {
    name: 'OAuthCredential',
    fields: [field('auth_method', { kind: 'literal', value: 'oauth' }, true), field('value', string, true)],
  },
  {
    name: 'ApiKeyCredential',
    fields: [field('auth_method', { kind: 'literal', value: 'api_key' }, true), field('value', string, true)],
  },
];

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services: [],
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

let dir: string;
let modelFiles: GeneratedFile[];
let signatureFiles: GeneratedFile[];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ruby-discriminated-base-'));
  const specPath = join(dir, 'spec.yaml');
  // `loadRawSpec` reads JSON also, because js-yaml parses JSON.
  writeFileSync(specPath, JSON.stringify(SPEC));
  process.env.OPENAPI_SPEC_PATH = specPath;
  modelFiles = rubyEmitter.generateModels(models, ctx);
  signatureFiles = rubyEmitter.generateTypeSignatures?.(spec, ctx) ?? [];
});

afterAll(() => {
  delete process.env.OPENAPI_SPEC_PATH;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const model = (name: string): string | undefined => modelFiles.find((f) => f.path.endsWith(`/${name}.rb`))?.content;
const signature = (name: string): string | undefined =>
  signatureFiles.find((f) => f.path === `rbi/workos/${name}.rbi`)?.content;

describe('ruby: the three shapes of a discriminated base, with a raw spec', () => {
  it('decodes a reference to the lossy base to the class of the variant', () => {
    expect(model('holder')).toContain(
      '      @evidence = hash[:evidence] ? (case self.class.normalize(hash[:evidence])[:control] ' +
        'when "bot" then WorkOS::Bot.new(hash[:evidence]) when "brute" then WorkOS::Brute.new(hash[:evidence]) ' +
        'else hash[:evidence] end) : nil',
    );
    expect(signature('holder')).toContain(
      '    sig { returns(T.any(WorkOS::Bot, WorkOS::Brute)) }\n    def evidence; end',
    );
    expect(model('evidence')).toBeUndefined();
    expect(signature('evidence')).toBeUndefined();
  });

  it('keeps the class of a base that the enrichment gives the fields of the variants', () => {
    expect(model('holder')).toContain(
      '      @application = hash[:application] ? WorkOS::Application.new(hash[:application]) : nil',
    );
    const application = model('application')!;
    expect(application).toContain('      @id = hash[:id]');
    expect(application).toContain('      @redirect_uri = hash[:redirect_uri]');
    expect(application).toContain('      @organization_id = hash[:organization_id]');
    expect(signature('holder')).toContain('    sig { returns(WorkOS::Application) }\n    def application; end');
    expect(signature('application')).toContain('    def redirect_uri; end');
  });

  it('keeps the class of a base whose IR model has each field of the variants', () => {
    expect(model('holder')).toContain(
      '      @credential = hash[:credential] ? WorkOS::Credential.new(hash[:credential]) : nil',
    );
    const credential = model('credential')!;
    expect(credential).toContain('      @auth_method = hash[:auth_method]');
    expect(credential).toContain('      @value = hash[:value]');
    expect(signature('holder')).toContain('    sig { returns(WorkOS::Credential) }\n    def credential; end');
  });
});
