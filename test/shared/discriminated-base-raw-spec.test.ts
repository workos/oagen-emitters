import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Model, TypeRef } from '@workos/oagen';
import { findLossyDiscriminatedBases } from '../../src/shared/discriminated-base.js';
import { enrichModelsFromSpec, enrichmentReadsVariants } from '../../src/shared/model-utils.js';

// The default rule of `findLossyDiscriminatedBases` reads the raw spec, as
// `enrichModelsFromSpec` does. This raw spec is small and made by hand. It has
// the three shapes that give an IR model a discriminator:
//
// - `Evidence`: `allOf [base, { discriminator, oneOf }]`. The enrichment does
//   not read the variants, so the base type drops their fields.
// - `Application`: `allOf [base, { oneOf }]` with no explicit discriminator.
//   The enrichment gives the fields of the variants to the base.
// - `Credential`: `{ discriminator, oneOf }`. The IR model has each field of
//   the variants.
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
const field = (name: string, type: TypeRef, required = false) => ({ name, type, required });

/** The models that the parser gives for `SPEC`. */
const models: Model[] = [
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

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'discriminated-base-'));
  const specPath = join(dir, 'spec.yaml');
  // `loadRawSpec` reads JSON also, because js-yaml parses JSON.
  writeFileSync(specPath, JSON.stringify(SPEC));
  process.env.OPENAPI_SPEC_PATH = specPath;
});

afterAll(() => {
  delete process.env.OPENAPI_SPEC_PATH;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('enrichmentReadsVariants', () => {
  it('is false for a schema that has an explicit discriminator', () => {
    expect(enrichmentReadsVariants('Evidence')).toBe(false);
    expect(enrichmentReadsVariants('Credential')).toBe(false);
  });

  it('is true for a schema that has a oneOf and no explicit discriminator', () => {
    expect(enrichmentReadsVariants('Application')).toBe(true);
  });

  it('is false for a name that the raw spec does not have', () => {
    expect(enrichmentReadsVariants('Bot')).toBe(false);
  });
});

describe('findLossyDiscriminatedBases with a raw spec', () => {
  it('finds only the base whose variants the enrichment does not read', () => {
    expect([...findLossyDiscriminatedBases(models).keys()]).toEqual(['Evidence']);
  });

  it('gives the same result for the models after the enrichment', () => {
    const enriched = enrichModelsFromSpec(models);
    const application = enriched.find((model) => model.name === 'Application')!;
    expect(application.fields.map((f) => f.name)).toEqual(['id', 'redirect_uri', 'organization_id']);
    expect(enriched.find((model) => model.name === 'Evidence')).toBe(models[0]);
    expect([...findLossyDiscriminatedBases(enriched).keys()]).toEqual(['Evidence']);
  });
});
