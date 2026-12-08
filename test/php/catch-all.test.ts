import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { spawnSync } from 'node:child_process';
import { generateModels } from '../../src/php/models.js';
import { generateRuntime } from '../../src/php/runtime.js';
import { generateModelFixture } from '../../src/php/fixtures.js';
import { generateTests } from '../../src/php/tests.js';

const hasPhp = spawnSync('php', ['--version'], { timeout: 5000 }).status === 0;

const str: TypeRef = { kind: 'primitive', type: 'string' };
const dateTime: TypeRef = { kind: 'primitive', type: 'string', format: 'date-time' };

// oagen's `extractModel` pushes the `additionalProperties` map last: alone for
// a component that declares no properties, beside them otherwise.
const catchAll = (valueType: TypeRef): Model['fields'][number] => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: 'Additional properties not captured by named fields',
});

const vaultKey: Model = {
  name: 'VaultKey',
  fields: [
    { name: 'id', type: str, required: true },
    { name: 'ready', type: { kind: 'primitive', type: 'boolean' }, required: true },
  ],
};
const keyMap: Model = {
  name: 'VaultKeyMetadataResponse',
  description: 'The keys found for the key context, keyed by key ID.',
  fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
};
const keyBox: Model = {
  name: 'KeyBox',
  fields: [
    { name: 'name', type: str, required: true },
    { name: 'label', type: str, required: false },
    { name: 'key', type: str, required: false },
    catchAll({ kind: 'model', name: 'VaultKey' }),
  ],
};
const labels: Model = { name: 'Labels', fields: [{ name: 'name', type: str, required: false }, catchAll(str)] };
const stamps: Model = { name: 'Stamps', fields: [catchAll(dateTime)] };
const maybeKeys: Model = {
  name: 'MaybeKeys',
  fields: [catchAll({ kind: 'nullable', inner: { kind: 'model', name: 'VaultKey' } })],
};
const models = [vaultKey, keyMap, keyBox, labels, stamps, maybeKeys];

const services: Service[] = [
  {
    name: 'Vault',
    operations: [
      {
        name: 'keyMetadata',
        httpMethod: 'put',
        path: '/vault/v1/keys/metadata',
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'VaultKeyMetadataResponse' },
        errors: [],
        injectIdempotencyKey: false,
      },
      {
        name: 'getKeyBox',
        httpMethod: 'get',
        path: '/vault/v1/key_box',
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'KeyBox' },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  },
];

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: '',
  services,
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};
const ctx: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };

const files = generateModels(models, ctx);
const content = (name: string) => files.find((f) => f.path === `lib/Resource/${name}.php`)!.content;

describe('php catch-all map field: models', () => {
  it('reads the entries of a map-only model from the top level and writes them back there', () => {
    const php = content('VaultKeyMetadataResponse');
    // The property keeps its name and type.
    expect(php).toContain('        public ?array $additionalProperties = null,');
    expect(php).toContain('@var array<string, \\WorkOS\\Resource\\VaultKey>|null');
    expect(php).toContain(
      [
        '            additionalProperties: array_map(',
        '                fn ($value) => VaultKey::fromArray($value),',
        '                $data,',
        '            ),',
      ].join('\n'),
    );
    expect(php).toContain(
      [
        '        return array_map(',
        '            fn ($value) => $value->jsonSerialize(),',
        '            $this->additionalProperties ?? [],',
        '        );',
      ].join('\n'),
    );
    // The catch-all is no wire key, and a map-only model has no named key.
    expect(php).not.toContain("'additionalProperties'");
    expect(php).not.toContain('NAMED_KEYS');
  });

  it('keeps the named fields out of the entries in each direction', () => {
    const php = content('KeyBox');
    expect(php).toContain("    private const NAMED_KEYS = ['name' => true, 'label' => true, 'key' => true];");
    expect(php).toContain("            name: $data['name'],");
    expect(php).toContain(
      [
        '            additionalProperties: array_map(',
        '                fn ($value) => VaultKey::fromArray($value),',
        '                array_diff_key($data, self::NAMED_KEYS),',
        '            ),',
      ].join('\n'),
    );
    expect(php).toContain(
      [
        '        ], fn ($v) => $v !== null) + array_map(',
        '            fn ($value) => $value->jsonSerialize(),',
        '            array_diff_key($this->additionalProperties ?? [], self::NAMED_KEYS),',
        '        );',
      ].join('\n'),
    );
    expect(php).not.toContain("'additionalProperties'");
  });

  it('passes scalar values as they are and reads and writes the other kinds symmetrically', () => {
    expect(content('Labels')).toContain('            additionalProperties: array_diff_key($data, self::NAMED_KEYS),');
    expect(content('Labels')).toContain('+ array_diff_key($this->additionalProperties ?? [], self::NAMED_KEYS);');
    expect(content('Stamps')).toContain('fn ($value) => new \\DateTimeImmutable($value),');
    expect(content('Stamps')).toContain('fn ($value) => \\WorkOS\\Internal\\DateTimeFormat::iso8601($value),');
    expect(content('MaybeKeys')).toContain('fn ($value) => $value !== null ? VaultKey::fromArray($value) : null,');
    expect(content('MaybeKeys')).toContain('fn ($value) => $value?->jsonSerialize(),');
  });

  it('leaves a model with no catch-all as it was', () => {
    const php = content('VaultKey');
    expect(php).not.toContain('NAMED_KEYS');
    expect(php).not.toContain('array_diff_key');
    expect(php).toContain(
      "        return [\n            'id' => $this->id,\n            'ready' => $this->ready,\n        ];",
    );
  });

  it.skipIf(!hasPhp)('round-trips the entries at the top level in PHP', () => {
    const program = `<?php
declare(strict_types=1);
${generateRuntime(ctx)
  .map((f) => f.content)
  .join('\n')}
${files.map((f) => f.content).join('\n')}
namespace WorkOS;
use WorkOS\\Resource\\{VaultKey, VaultKeyMetadataResponse, KeyBox, Labels, Stamps, MaybeKeys};
$wire = fn ($model) => json_decode(json_encode($model, JSON_THROW_ON_ERROR), true);
$map = VaultKeyMetadataResponse::fromArray(['key_1' => ['id' => 'k1', 'ready' => true], 'additionalProperties' => ['id' => 'k2', 'ready' => false]]);
$box = KeyBox::fromArray(['name' => 'n', 'key' => 'named', 'extra_key' => ['id' => 'k1', 'ready' => true]]);
$collide = new KeyBox(name: 'n', additionalProperties: ['name' => new VaultKey(id: 'c', ready: true), 'label' => new VaultKey(id: 'c', ready: true), 'ok' => new VaultKey(id: 'k', ready: true)]);
echo json_encode([
    'mapClasses' => array_map(fn ($v) => $v::class, $map->additionalProperties),
    'map' => $wire($map),
    'emptyMap' => json_encode(new VaultKeyMetadataResponse()),
    'boxNamed' => [$box->name, $box->label, $box->key],
    'boxKeys' => array_keys($box->additionalProperties),
    'box' => $wire($box),
    'boxAgain' => $wire(KeyBox::fromArray($wire($box))),
    'collide' => $wire($collide),
    'labels' => $wire(Labels::fromArray(['name' => 'n', 'a' => '1'])),
    'stamps' => $wire(Stamps::fromArray(['a' => '2025-01-01T02:00:00+02:00'])),
    'maybe' => $wire(MaybeKeys::fromArray(['a' => ['id' => 'k', 'ready' => true], 'b' => null])),
], JSON_THROW_ON_ERROR);
`;
    const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.stderr).toBe('');
    expect(run.status, run.stdout || run.stderr).toBe(0);
    const out = JSON.parse(run.stdout);
    // Each value of the map is a model, also for a key named as the map is.
    expect(out.mapClasses).toEqual({
      key_1: 'WorkOS\\Resource\\VaultKey',
      additionalProperties: 'WorkOS\\Resource\\VaultKey',
    });
    expect(out.map).toEqual({
      key_1: { id: 'k1', ready: true },
      additionalProperties: { id: 'k2', ready: false },
    });
    // No entry is still an object on the wire.
    expect(out.emptyMap).toBe('{}');
    expect(out.boxNamed).toEqual(['n', null, 'named']);
    expect(out.boxKeys).toEqual(['extra_key']);
    expect(out.box).toEqual({ name: 'n', key: 'named', extra_key: { id: 'k1', ready: true } });
    expect(out.boxAgain).toEqual(out.box);
    // An entry never takes the key of a named field, set (`name`) or not (`label`).
    expect(out.collide).toEqual({ name: 'n', ok: { id: 'k', ready: true } });
    expect(out.labels).toEqual({ name: 'n', a: '1' });
    expect(out.stamps).toEqual({ a: '2025-01-01T00:00:00.000Z' });
    expect(out.maybe).toEqual({ a: { id: 'k', ready: true }, b: null });
  });
});

describe('php catch-all map field: fixtures and tests', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const enumMap = new Map();

  it('writes the sample entry at the top level, under a key no named field claims', () => {
    expect(generateModelFixture(keyMap, modelMap, enumMap)).toEqual({ key: { id: '01234', ready: true } });
    const fixture = generateModelFixture(keyBox, modelMap, enumMap);
    expect(Object.keys(fixture)).toEqual(['name', 'label', 'key', 'extra_key']);
    expect(fixture.extra_key).toEqual({ id: '01234', ready: true });
  });

  it('asserts the entry, the wire shape and the round trip in the response test', () => {
    const tests = generateTests(spec, ctx);
    const test = tests.find((f) => f.path === 'tests/Service/VaultTest.php')!.content;
    expect(test).toContain("$this->assertSame(['key'], array_keys($result->additionalProperties));");
    expect(test).toContain(
      "$this->assertInstanceOf(\\WorkOS\\Resource\\VaultKey::class, $result->additionalProperties['key']);",
    );
    expect(test).toContain("$this->assertArrayHasKey('key', $result->toArray());");
    expect(test).toContain("$this->assertArrayNotHasKey('additionalProperties', $result->toArray());");
    expect(test).toContain(
      '$this->assertEquals($result->additionalProperties, \\WorkOS\\Resource\\VaultKeyMetadataResponse::fromArray(json_decode(json_encode($result), true))->additionalProperties);',
    );
    // A named field `key` moves the sample entry to `extra_key`.
    expect(test).toContain("$this->assertSame(['extra_key'], array_keys($result->additionalProperties));");
    const fixture = tests.find((f) => f.path === 'tests/Fixtures/vault_key_metadata_response.json')!;
    expect(JSON.parse(fixture.content)).toEqual({ key: { id: '01234', ready: true } });
  });
});
