import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { spawnSync } from 'node:child_process';
import { generateModels } from '../../src/php/models.js';
import { generateRuntime } from '../../src/php/runtime.js';
import { generateModelFixture } from '../../src/php/fixtures.js';
import { generateTests } from '../../src/php/tests.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

/**
 * An entry of the catch-all map never takes the wire key of a named field:
 * not when the named field is set, and not when `toArray()` leaves a null
 * one out. The written object thus has no key twice, and no key that reads
 * back into another member.
 */

const hasPhp = spawnSync('php', ['--version'], { timeout: 5000 }).status === 0;

const str: TypeRef = { kind: 'primitive', type: 'string' };

const catchAll = (valueType: TypeRef): Model['fields'][number] => ({
  name: 'additionalProperties',
  type: { kind: 'map', valueType },
  required: false,
  description: CATCH_ALL_FIELD_DESCRIPTION,
});
// A property that the document itself names `additionalProperties`.
const declaredMap: Model['fields'][number] = {
  name: 'additionalProperties',
  type: { kind: 'map', valueType: str },
  required: false,
  description: 'The labels of the vault.',
};

const tagBox: Model = {
  name: 'VaultTagBox',
  fields: [
    { name: 'name', type: str, required: true },
    { name: 'label', type: str, required: false },
    { name: 'tags', type: { kind: 'array', items: str }, required: false },
    catchAll(str),
  ],
};
const declared: Model = { name: 'VaultDeclared', fields: [{ name: 'id', type: str, required: true }, declaredMap] };
// The property and the keyword in one schema: the class keeps one property per PHP name, the first.
const both: Model = {
  name: 'VaultBoth',
  fields: [{ name: 'id', type: str, required: true }, declaredMap, catchAll(str)],
};
const models = [tagBox, declared, both];

const op = (name: string, path: string, response: string): Service['operations'][number] => ({
  name,
  httpMethod: 'get',
  path,
  pathParams: [],
  queryParams: [],
  headerParams: [],
  response: { kind: 'model', name: response },
  errors: [],
  injectIdempotencyKey: false,
});
const services: Service[] = [
  {
    name: 'Vault',
    operations: [
      op('getDeclared', '/vault/v1/declared', 'VaultDeclared'),
      op('getBoth', '/vault/v1/both', 'VaultBoth'),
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

describe('php catch-all map field: an entry never takes the key of a named field', () => {
  it('takes the named keys out of the entries by a constant, which does not depend on the values', () => {
    const php = content('VaultTagBox');
    expect(php).toContain("    private const NAMED_KEYS = ['name' => true, 'label' => true, 'tags' => true];");
    // A null `label` or `tags` is left out by array_filter, and its key is in the constant all the same.
    expect(php).toContain(
      [
        '        return [',
        "            'name' => $this->name,",
        '        ] + array_filter([',
        "            'label' => $this->label,",
        "            'tags' => $this->tags,",
        '        ], fn ($v) => $v !== null) + array_diff_key($this->additionalProperties ?? [], self::NAMED_KEYS);',
      ].join('\n'),
    );
    expect(php).toContain('            additionalProperties: array_diff_key($data, self::NAMED_KEYS),');
  });

  it.skipIf(!hasPhp)('writes no entry under a named key, set or absent, and reads each key into one member', () => {
    const program = `<?php
declare(strict_types=1);
${generateRuntime(ctx)
  .map((f) => f.content)
  .join('\n')}
${files.map((f) => f.content).join('\n')}
namespace WorkOS;
use WorkOS\\Resource\\{VaultTagBox, VaultDeclared};
$entries = ['label' => 'hijack', 'tags' => 'hijack', 'name' => 'hijack', 'ok' => 'v'];
$absent = new VaultTagBox(name: 'n', additionalProperties: $entries);
$set = new VaultTagBox(name: 'n', label: 'set', tags: [], additionalProperties: $entries);
$again = VaultTagBox::fromArray(json_decode(json_encode($set), true));
$cased = VaultTagBox::fromArray(['name' => 'n', 'Name' => 'entry', 'LABEL' => 'entry']);
$declared = VaultDeclared::fromArray(['id' => 'x', 'additionalProperties' => ['a' => '1'], 'other' => 'dropped']);
echo json_encode([
    'absent' => json_encode($absent),
    'set' => json_encode($set),
    'again' => [$again->name, $again->label, $again->tags, $again->additionalProperties],
    'roundTrip' => json_encode($again),
    'cased' => [$cased->name, $cased->label, $cased->additionalProperties],
    'casedWire' => json_encode($cased),
    'declared' => $declared->additionalProperties,
    'declaredWire' => json_encode($declared),
], JSON_THROW_ON_ERROR);
`;
    const run = spawnSync('php', ['-n'], { input: program, encoding: 'utf8', timeout: 15000 });
    expect(run.stderr).toBe('');
    expect(run.status, run.stdout || run.stderr).toBe(0);
    const out = JSON.parse(run.stdout);
    // The exact text: a key that comes twice fails here. A normal entry is still written.
    expect(out.absent).toBe('{"name":"n","ok":"v"}');
    expect(out.set).toBe('{"name":"n","label":"set","tags":[],"ok":"v"}');
    // Each key reads back into the member that wrote it, and the round trip is equal.
    expect(out.again).toEqual(['n', 'set', [], { ok: 'v' }]);
    expect(out.roundTrip).toBe(out.set);
    // A key that differs from a named key by case is an entry.
    expect(out.cased).toEqual(['n', null, { Name: 'entry', LABEL: 'entry' }]);
    expect(out.casedWire).toBe('{"name":"n","Name":"entry","LABEL":"entry"}');
    // A declared property keeps its wire key, and no other key is an entry of it.
    expect(out.declared).toEqual({ a: '1' });
    expect(out.declaredWire).toBe('{"id":"x","additionalProperties":{"a":"1"}}');
  });
});

describe('php catch-all map field: a property that the document names additionalProperties', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));

  it('is a normal property with that wire key, and the class gets no catch-all code', () => {
    const php = content('VaultDeclared');
    expect(php).toContain("            additionalProperties: $data['additionalProperties'] ?? null,");
    expect(php).toContain("            'additionalProperties' => $this->additionalProperties,");
    expect(php).not.toContain('NAMED_KEYS');
    expect(php).not.toContain('array_diff_key');
    expect(php).not.toContain('array_map');
  });

  it('keeps its wire key in the fixture and gets no catch-all assertion in the test', () => {
    expect(generateModelFixture(declared, modelMap, new Map())).toEqual({
      id: '01234',
      additionalProperties: { key: 'test_value' },
    });
    const test = generateTests(spec, ctx).find((f) => f.path === 'tests/Service/VaultTest.php')!.content;
    expect(test).toContain('$this->assertInstanceOf(\\WorkOS\\Resource\\VaultDeclared::class, $result);');
    expect(test).not.toContain('array_keys($result->additionalProperties)');
    expect(test).not.toContain('assertArrayNotHasKey');
  });

  it('wins the PHP property when the schema also has the keyword, and the fixture has no entry for the map', () => {
    const php = content('VaultBoth');
    expect(php).toContain("            additionalProperties: $data['additionalProperties'] ?? null,");
    expect(php).not.toContain('NAMED_KEYS');
    expect(php).not.toContain('array_diff_key');
    // One property, one fixture key: no sample entry at the top level for a map the class does not hold.
    expect(generateModelFixture(both, modelMap, new Map())).toEqual({
      id: '01234',
      additionalProperties: { key: 'test_value' },
    });
  });
});
