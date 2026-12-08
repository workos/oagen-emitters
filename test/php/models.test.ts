import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { spawnSync } from 'node:child_process';
import { generateModels } from '../../src/php/models.js';
import { generateRuntime } from '../../src/php/runtime.js';
import {
  constructorSurface,
  fieldsSurface,
  stringModel,
  withBaseline,
} from '../shared/constructor-baseline-fixture.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

const hasPhp = spawnSync('php', ['--version'], { timeout: 5000 }).status === 0;

const emptySpec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services: [],
  models: [],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const ctx: EmitterContext = {
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec: emptySpec,
};

/** Find the model file for a given class name (skipping the trait file). */
function findModel(result: ReturnType<typeof generateModels>, name: string) {
  return result.find((f) => f.path === `lib/Resource/${name}.php`);
}

describe('generateModels', () => {
  it('returns empty array for no models', () => {
    expect(generateModels([], ctx)).toEqual([]);
  });

  it('generates a readonly class with constructor promotion', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'slug', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Organization');
    expect(file).toBeDefined();
    expect(file!.content).toContain('readonly class Organization');
    expect(file!.content).toContain('public string $id,');
    expect(file!.content).toContain('public string $name,');
    expect(file!.content).toContain('public ?string $slug = null,');
    expect(file!.content).toContain('public static function fromArray(array $data): self');
    expect(file!.content).toContain('public function toArray(): array');
    expect(file!.content).toContain('implements \\JsonSerializable');
    expect(file!.content).toContain('use JsonSerializableTrait;');
  });

  it('generates JsonSerializableTrait file', () => {
    const models: Model[] = [
      {
        name: 'Item',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const trait = result.find((f) => f.path === 'lib/Resource/JsonSerializableTrait.php');
    expect(trait).toBeDefined();
    expect(trait!.content).toContain('trait JsonSerializableTrait');
    expect(trait!.content).toContain('return array_is_list($data) ? (object) $data : $data;');
  });

  it('handles required date-time fields without fallback', () => {
    const models: Model[] = [
      {
        name: 'Event',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Event');
    expect(file).toBeDefined();
    expect(file!.content).toContain('\\DateTimeImmutable $createdAt');
    expect(file!.content).toContain("new \\DateTimeImmutable($data['created_at'])");
    expect(file!.content).not.toContain("?? 'now'");
  });

  it('handles optional date-time fields with isset guard and no fallback', () => {
    const models: Model[] = [
      {
        name: 'Session',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'last_sign_in_at',
            type: { kind: 'primitive', type: 'string', format: 'date-time' },
            required: false,
          },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Session');
    expect(file).toBeDefined();
    expect(file!.content).toContain(
      "isset($data['last_sign_in_at']) ? new \\DateTimeImmutable($data['last_sign_in_at']) : null",
    );
    expect(file!.content).not.toContain("?? 'now'");
  });

  it('handles enum fields with ::from() not ::tryFrom()', () => {
    const models: Model[] = [
      {
        name: 'Connection',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'status', type: { kind: 'enum', name: 'ConnectionStatus' }, required: true },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Connection');
    expect(file).toBeDefined();
    expect(file!.content).toContain("ConnectionStatus::from($data['status'])");
    expect(file!.content).not.toContain('tryFrom');
  });

  it('handles model references in fromArray', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'profile', type: { kind: 'model', name: 'Profile' }, required: false },
        ],
      },
      {
        name: 'Profile',
        fields: [{ name: 'bio', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const userFile = findModel(result, 'User');
    expect(userFile).toBeDefined();
    expect(userFile!.content).toContain('Profile::fromArray');
  });

  it('handles required nullable model fields with isset guard', () => {
    const models: Model[] = [
      {
        name: 'FeatureFlag',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'owner',
            type: { kind: 'nullable', inner: { kind: 'model', name: 'Owner' } },
            required: true,
          },
        ],
      },
      {
        name: 'Owner',
        fields: [{ name: 'name', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const flagFile = findModel(result, 'FeatureFlag');
    expect(flagFile).toBeDefined();
    expect(flagFile!.content).toContain("isset($data['owner']) ? Owner::fromArray($data['owner']) : null");
  });

  it('skips list wrapper models', () => {
    const models: Model[] = [
      {
        name: 'OrganizationList',
        fields: [
          {
            name: 'data',
            type: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
            required: true,
          },
          {
            name: 'list_metadata',
            type: { kind: 'model', name: 'ListMetadata' },
            required: true,
          },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    // Only the trait file should be present — no model files
    const modelFiles = result.filter((f) => !f.path.includes('Trait'));
    expect(modelFiles).toHaveLength(0);
  });

  it('skips prefixed list metadata models like ApiKeyListListMetadata', () => {
    const models: Model[] = [
      {
        name: 'ApiKeyListListMetadata',
        fields: [
          { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'before', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    // Only the trait file should be present — no model files
    const modelFiles = result.filter((f) => !f.path.includes('Trait'));
    expect(modelFiles).toHaveLength(0);
  });

  it('generates correct namespace', () => {
    const models: Model[] = [
      {
        name: 'Item',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Item');
    expect(file).toBeDefined();
    expect(file!.content).toContain('namespace WorkOS\\Resource;');
  });

  it('adds PHPDoc @deprecated for deprecated fields', () => {
    const models: Model[] = [
      {
        name: 'Connection',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'old_field', type: { kind: 'primitive', type: 'string' }, required: false, deprecated: true },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Connection');
    expect(file).toBeDefined();
    expect(file!.content).toContain('/** @deprecated */');
    // The deprecated PHPDoc should come before the property
    const lines = file!.content.split('\n');
    const deprecatedIdx = lines.findIndex((l: string) => l.includes('@deprecated'));
    const propertyIdx = lines.findIndex((l: string) => l.includes('$oldField'));
    expect(deprecatedIdx).toBeGreaterThan(-1);
    expect(propertyIdx).toBeGreaterThan(-1);
    expect(deprecatedIdx).toBeLessThan(propertyIdx);
  });

  it('adds PHPDoc with description and @deprecated for fields', () => {
    const models: Model[] = [
      {
        name: 'Connection',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'legacy_name',
            type: { kind: 'primitive', type: 'string' },
            required: false,
            description: 'Use name instead',
            deprecated: true,
          },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Connection');
    expect(file).toBeDefined();
    expect(file!.content).toContain('Use name instead');
    expect(file!.content).toContain('@deprecated');
  });

  it('adds @var PHPDoc for array-typed properties', () => {
    const models: Model[] = [
      {
        name: 'Connection',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'domains',
            type: { kind: 'array', items: { kind: 'model', name: 'ConnectionDomain' } },
            required: true,
          },
        ],
      },
      {
        name: 'ConnectionDomain',
        fields: [{ name: 'domain', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Connection');
    expect(file).toBeDefined();
    expect(file!.content).toContain('@var array<\\WorkOS\\Resource\\ConnectionDomain>');
  });

  it('adds @var PHPDoc for nullable array-typed properties', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'roles',
            type: { kind: 'nullable', inner: { kind: 'array', items: { kind: 'primitive', type: 'string' } } },
            required: false,
          },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'User');
    expect(file).toBeDefined();
    expect(file!.content).toContain('@var array<string>|null');
  });

  it('hydrates optional array-of-model fields via array_map in fromArray', () => {
    const models: Model[] = [
      {
        name: 'DirectoryUser',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'emails',
            type: { kind: 'array', items: { kind: 'model', name: 'DirectoryUserEmail' } },
            required: false,
          },
        ],
      },
      {
        name: 'DirectoryUserEmail',
        fields: [{ name: 'value', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'DirectoryUser');
    expect(file).toBeDefined();
    // fromArray should use isset guard + array_map for optional array-of-model
    expect(file!.content).toContain(
      "isset($data['emails']) ? array_map(fn ($item) => DirectoryUserEmail::fromArray($item), $data['emails']) : null",
    );
    // toArray should call ->jsonSerialize() on each item
    expect(file!.content).toContain(
      '$this->emails !== null ? array_map(fn ($item) => $item->jsonSerialize(), $this->emails) : null',
    );
  });

  it('hydrates optional array-of-enum fields via array_map in fromArray', () => {
    const models: Model[] = [
      {
        name: 'Profile',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'roles',
            type: { kind: 'array', items: { kind: 'enum', name: 'RoleType' } },
            required: false,
          },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Profile');
    expect(file).toBeDefined();
    expect(file!.content).toContain(
      "isset($data['roles']) ? array_map(fn ($item) => RoleType::from($item), $data['roles']) : null",
    );
    expect(file!.content).toContain(
      '$this->roles !== null ? array_map(fn ($item) => $item->value, $this->roles) : null',
    );
  });

  it('uses nullsafe operator for nullable enum in toArray', () => {
    const models: Model[] = [
      {
        name: 'Connection',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'status', type: { kind: 'enum', name: 'ConnectionStatus' }, required: false },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'Connection');
    expect(file).toBeDefined();
    expect(file!.content).toContain('$this->status?->value');
    expect(file!.content).not.toContain('instanceof \\BackedEnum');
  });

  it('emits all structurally identical models as full classes', () => {
    const models: Model[] = [
      {
        name: 'FlagCreatedContextActor',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'type', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
      {
        name: 'FlagUpdatedContextActor',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'type', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
      {
        name: 'FlagDeletedContextActor',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'type', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    // PHP readonly classes cannot be aliased, so all models are emitted as full classes
    const modelFiles = result.filter((f) => !f.path.includes('Trait'));
    expect(modelFiles).toHaveLength(3);
    expect(modelFiles[0].path).toContain('FlagCreatedContextActor');
    expect(modelFiles[1].path).toContain('FlagUpdatedContextActor');
    expect(modelFiles[2].path).toContain('FlagDeletedContextActor');
  });

  it('does not produce double |null in @var for nullable optional arrays', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'tags',
            type: { kind: 'nullable', inner: { kind: 'array', items: { kind: 'primitive', type: 'string' } } },
            required: false,
          },
        ],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'User');
    expect(file).toBeDefined();
    expect(file!.content).toContain('@var array<string>|null');
    expect(file!.content).not.toContain('|null|null');
  });

  it('emits ->jsonSerialize() for polymorphic union of model variants', () => {
    const models: Model[] = [
      {
        name: 'ApiKey',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'owner',
            type: {
              kind: 'union',
              variants: [
                { kind: 'model', name: 'ApiKeyOwner' },
                { kind: 'model', name: 'UserApiKeyOwner' },
              ],
              discriminator: {
                property: 'type',
                mapping: { apiKey: 'ApiKeyOwner', user: 'UserApiKeyOwner' },
              },
            },
            required: true,
          },
        ],
      },
      {
        name: 'ApiKeyOwner',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      {
        name: 'UserApiKeyOwner',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    const result = generateModels(models, { ...ctx, spec: specWithModels });

    const file = findModel(result, 'ApiKey');
    expect(file).toBeDefined();
    // toArray must dispatch to the concrete instance, not emit the bare object.
    expect(file!.content).toContain("'owner' => $this->owner->jsonSerialize()");
    expect(file!.content).not.toMatch(/'owner' => \$this->owner,/);
    // fromArray match on discriminator must throw on unknown values, not pass through raw.
    expect(file!.content).toContain("match ($data['owner']['type'] ?? null)");
    expect(file!.content).toContain('throw new \\UnexpectedValueException');
    expect(file!.content).not.toMatch(/default => \$data\['owner'\]/);
  });

  it('throws at codegen time for heterogeneous union mixing model and scalar', () => {
    const models: Model[] = [
      {
        name: 'Thing',
        fields: [
          {
            name: 'value',
            type: {
              kind: 'union',
              variants: [
                { kind: 'model', name: 'SomeModel' },
                { kind: 'primitive', type: 'string' },
              ],
            },
            required: true,
          },
        ],
      },
      {
        name: 'SomeModel',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];

    const specWithModels = { ...emptySpec, models };
    expect(() => generateModels(models, { ...ctx, spec: specWithModels })).toThrow(
      /heterogeneous union.*model:SomeModel \| primitive/,
    );
  });
});

describe('generateModels date-time serialization', () => {
  // oagen-emitters#293: every date-time a model writes back — a required
  // field, an optional one, an array of them — goes through the one generated
  // helper, so a model never sends an offset the API rejects.
  const models: Model[] = [
    {
      name: 'Session',
      fields: [
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
        { name: 'ended_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: false },
        {
          name: 'seen_at',
          type: { kind: 'array', items: { kind: 'primitive', type: 'string', format: 'date-time' } },
          required: false,
        },
      ],
    },
  ];
  const specWithModels = { ...emptySpec, models };
  const result = generateModels(models, { ...ctx, spec: specWithModels });
  const content = findModel(result, 'Session')!.content;

  it('routes required, optional and array date-time fields through DateTimeFormat::iso8601', () => {
    expect(content).toContain("'created_at' => \\WorkOS\\Internal\\DateTimeFormat::iso8601($this->createdAt),");
    expect(content).toContain("'ended_at' => \\WorkOS\\Internal\\DateTimeFormat::iso8601($this->endedAt),");
    expect(content).toContain(
      "'seen_at' => $this->seenAt !== null ? array_map(fn ($item) => \\WorkOS\\Internal\\DateTimeFormat::iso8601($item), $this->seenAt) : null,",
    );
    expect(content).not.toContain('RFC3339_EXTENDED');
  });

  it.skipIf(!hasPhp)('serializes the model to UTC Z strings and arrays alike, omitting unset ones, in PHP', () => {
    const program = `<?php
declare(strict_types=1);
${generateRuntime({ ...ctx, spec: specWithModels })
  .map((f) => f.content)
  .join('\n')}
${result.map((f) => f.content).join('\n')}
namespace WorkOS;
$session = new \\WorkOS\\Resource\\Session(
    id: 'session_01',
    createdAt: new \\DateTimeImmutable('2025-01-01T02:00:00+02:00'),
    seenAt: [new \\DateTimeImmutable('2023-01-01T00:00:00.123456Z'), new \\DateTimeImmutable('2024-06-01T12:30:00-05:00')],
);
$roundTrip = \\WorkOS\\Resource\\Session::fromArray(['id' => 'session_02', 'created_at' => '2025-01-01T00:00:00.000Z']);
echo json_encode([$session->toArray(), $roundTrip->toArray()], JSON_THROW_ON_ERROR);
`;
    const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.stderr).toBe('');
    expect(run.status, run.stdout || run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([
      {
        id: 'session_01',
        created_at: '2025-01-01T00:00:00.000Z',
        seen_at: ['2023-01-01T00:00:00.123Z', '2024-06-01T17:30:00.000Z'],
      },
      { id: 'session_02', created_at: '2025-01-01T00:00:00.000Z' },
    ]);
  });
});

describe('generateModels omits unset optional fields that do not accept null', () => {
  // POST /audit_logs/events answers 400 invalid_audit_log ("/actor/metadata
  // must be object") when an unset optional `metadata` is sent as `null`.
  const metadata: TypeRef = { kind: 'map', valueType: { kind: 'primitive', type: 'string' } };
  const nullableString: TypeRef = { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } };
  const models: Model[] = [
    {
      name: 'Actor',
      fields: [
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'name', type: { kind: 'primitive', type: 'string' }, required: false },
        { name: 'metadata', type: metadata, required: false },
        { name: 'acs_url', type: nullableString, required: false },
        { name: 'deleted_at', type: nullableString, required: true },
        {
          name: 'label',
          type: { kind: 'union', variants: [{ kind: 'primitive', type: 'string' }, nullableString] },
          required: false,
        },
        { name: '123', domainName: 'code', type: { kind: 'primitive', type: 'string' }, required: false },
      ],
    },
    {
      name: 'Context',
      fields: [{ name: 'user_agent', type: { kind: 'primitive', type: 'string' }, required: false }],
    },
    {
      name: 'Event',
      fields: [
        { name: 'actor', type: { kind: 'model', name: 'Actor' }, required: true },
        { name: 'context', type: { kind: 'model', name: 'Context' }, required: true },
        { name: 'version', type: { kind: 'primitive', type: 'integer' }, required: false },
      ],
    },
    {
      name: 'Flag',
      fields: [{ name: 'enabled', type: { kind: 'primitive', type: 'boolean' }, required: true }],
    },
    {
      name: 'Indexed',
      fields: [
        { name: '0', domainName: 'first', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'label', type: { kind: 'primitive', type: 'string' }, required: false },
      ],
    },
  ];
  const specWithModels = { ...emptySpec, models };
  const result = generateModels(models, { ...ctx, spec: specWithModels });

  it('filters only optional fields whose type has no null, and keeps the rest in the literal', () => {
    const toArray = findModel(result, 'Actor')!.content.split('public function toArray(): array')[1];
    const [literal, filtered] = toArray.split('] + array_filter([');
    expect(literal).toContain("'id' => $this->id,");
    expect(literal).toContain("'acs_url' => $this->acsUrl,");
    expect(literal).toContain("'deleted_at' => $this->deletedAt,");
    expect(literal).toContain("'label' => $this->label,");
    expect(filtered).toContain("'name' => $this->name,");
    expect(filtered).toContain("'metadata' => $this->metadata,");
    expect(filtered).toContain("'123' => $this->code,");
    expect(filtered).toContain('], fn ($v) => $v !== null);');
    expect(filtered).not.toContain('acs_url');
  });

  it('filters an all-optional model whole, and leaves a model with nothing to omit unchanged', () => {
    const context = findModel(result, 'Context')!.content;
    expect(context).toContain('        return array_filter([');
    expect(context).not.toContain('] + array_filter([');
    expect(findModel(result, 'Indexed')!.content).toContain('] + array_filter([');
    expect(findModel(result, 'Flag')!.content).not.toContain('array_filter');
  });

  it.skipIf(!hasPhp)('sends no key for an unset optional field, keeps explicit nulls, and round-trips in PHP', () => {
    const program = `<?php
declare(strict_types=1);
${generateRuntime({ ...ctx, spec: specWithModels })
  .map((f) => f.content)
  .join('\n')}
${result.map((f) => f.content).join('\n')}
namespace WorkOS;
$event = new \\WorkOS\\Resource\\Event(
    actor: new \\WorkOS\\Resource\\Actor(id: 'user_01', deletedAt: null),
    context: new \\WorkOS\\Resource\\Context(),
);
$set = new \\WorkOS\\Resource\\Actor(id: 'user_02', deletedAt: null, metadata: [], acsUrl: null, code: 'x');
$roundTrip = \\WorkOS\\Resource\\Event::fromArray(json_decode(json_encode($event), true));
$indexed = new \\WorkOS\\Resource\\Indexed(first: 'a');
echo json_encode([$event, $set->toArray(), $roundTrip, $indexed], JSON_THROW_ON_ERROR);
`;
    const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.stderr).toBe('');
    expect(run.status, run.stdout || run.stderr).toBe(0);
    const [event, set, roundTrip, indexed] = JSON.parse(run.stdout);
    // An all-optional nested model with nothing set is `{}`, not `[]`.
    expect(event).toEqual({
      actor: { id: 'user_01', acs_url: null, deleted_at: null, label: null },
      context: {},
    });
    expect(set).toEqual({ id: 'user_02', acs_url: null, deleted_at: null, label: null, metadata: [], '123': 'x' });
    expect(roundTrip).toEqual(event);
    // Only a sequential int key left: still an object on the wire.
    expect(indexed).toEqual({ '0': 'a' });
  });
});

describe('generateModels constructor order', () => {
  /** The promoted constructor parameters in `content`, in order; `name?` has a default. */
  const constructorOf = (content: string): string[] => {
    const signature = content.slice(content.indexOf('__construct('), content.indexOf('    ) {'));
    return [...signature.matchAll(/public \S+ \$(\w+)( = null)?,/g)].map((m) => `${m[1]}${m[2] ? '?' : ''}`);
  };
  const emit = (model: Model, baseline?: EmitterContext['apiSurface']): string =>
    findModel(generateModels([model], withBaseline(ctx, baseline)), model.name)!.content;
  /** The baseline as the PHP extractor writes it: the promoted properties, in constructor order. */
  const shipped = (name: string, params: string[]) => fieldsSurface('php', name, params, { sorted: false });

  // The schema inserted the optional `x` between `a` and `b`.
  const inserted = stringModel('Token', ['id', 'a?', 'x?', 'b?']);

  it('keeps the schema order without a baseline', () => {
    expect(constructorOf(emit(inserted))).toEqual(['id', 'a?', 'x?', 'b?']);
    expect(constructorOf(emit(inserted, shipped('Other', ['id', 'a?', 'b?'])))).toEqual(['id', 'a?', 'x?', 'b?']);
  });

  it('puts an optional property that the schema inserted after the baseline parameters', () => {
    expect(constructorOf(emit(inserted, shipped('Token', ['id', 'a?', 'b?'])))).toEqual(['id', 'a?', 'b?', 'x?']);
  });

  it('keeps the shipped position of the catch-all map', () => {
    // The catch-all map is a promoted constructor parameter too. If a new
    // property took its position, a positional call would bind the map to it.
    const model: Model = {
      ...inserted,
      fields: [
        ...inserted.fields,
        {
          name: 'additionalProperties',
          type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
          required: false,
          description: CATCH_ALL_FIELD_DESCRIPTION,
        },
      ],
    };
    expect(constructorOf(emit(model))).toEqual(['id', 'a?', 'x?', 'b?', 'additionalProperties?']);
    expect(constructorOf(emit(model, shipped('Token', ['id', 'a?', 'b?', 'additionalProperties?'])))).toEqual([
      'id',
      'a?',
      'b?',
      'additionalProperties?',
      'x?',
    ]);
  });

  it('reads constructorParams when the baseline states the constructor', () => {
    const stated = constructorSurface('php', 'Token', ['id', 'b?', 'a?']);
    expect(constructorOf(emit(inserted, stated))).toEqual(['id', 'b?', 'a?', 'x?']);
  });

  it('does not read the fields of a class that has other properties as its constructor', () => {
    // A property in the class body is not a constructor parameter, and the
    // extractor then sets `fieldOptionalityUnknown`.
    const unknown = fieldsSurface('php', 'Token', ['id', 'b?', 'a?'], { sorted: false, fieldOptionalityUnknown: true });
    expect(constructorOf(emit(inserted, unknown))).toEqual(['id', 'a?', 'x?', 'b?']);
  });

  it('keeps the required group first for a new required property', () => {
    // PHP deprecates a required parameter after an optional one.
    const model = stringModel('Token', ['tenant', 'id', 'a?', 'x?']);
    expect(constructorOf(emit(model, shipped('Token', ['id', 'a?'])))).toEqual(['id', 'tenant', 'a?', 'x?']);
  });

  it('keeps a relaxed property in its slot, without a default, while a required one follows it', () => {
    // `id` was required and is optional now. `name` is still required.
    const model = stringModel('Token', ['id?', 'name', 'a?']);
    const content = emit(model, shipped('Token', ['id', 'name', 'a?']));
    expect(constructorOf(content)).toEqual(['id', 'name', 'a?']);
    expect(content).toContain('public ?string $id,');
    // `fromArray` passes each argument by name, so it does not need the default.
    expect(content).toContain("id: $data['id'] ?? null,");
  });

  it('does not change the order of the keys that toArray writes', () => {
    const keys = (content: string) =>
      [...content.split('public function toArray(): array')[1].matchAll(/'(\w+)' => /g)].map((m) => m[1]);
    expect(keys(emit(inserted, shipped('Token', ['id', 'a?', 'b?'])))).toEqual(keys(emit(inserted)));
  });

  it.skipIf(!hasPhp)('keeps the meaning of a positional call that worked against the shipped class', () => {
    // The shipped class is `Token(id, a = null, b = null)`. A caller wrote
    // `new Token('id_1', 'old_a', 'old_b')`.
    const bind = (content: string): Record<string, string | null> => {
      const program = `<?php
declare(strict_types=1);
${generateModels([inserted], ctx).find((f) => f.path.endsWith('JsonSerializableTrait.php'))!.content}
${content}
namespace Caller;
echo json_encode(get_object_vars(new \\WorkOS\\Resource\\Token('id_1', 'old_a', 'old_b')), JSON_THROW_ON_ERROR);
`;
      const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
      expect(run.stderr).toBe('');
      expect(run.status, run.stdout || run.stderr).toBe(0);
      return JSON.parse(run.stdout);
    };
    // Without the baseline, the argument for `b` binds to the new `x`.
    expect(bind(emit(inserted))).toEqual({ id: 'id_1', a: 'old_a', x: 'old_b', b: null });
    expect(bind(emit(inserted, shipped('Token', ['id', 'a?', 'b?'])))).toEqual({
      id: 'id_1',
      a: 'old_a',
      b: 'old_b',
      x: null,
    });
  });
});
