import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { EmitterContext, ApiSpec, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateModels } from '../../src/go/models.js';
import { generateModelFixture } from '../../src/go/fixtures.js';
import { generateTests } from '../../src/go/tests.js';
import { parseFlatGoBlocks } from '../../src/go/flat-merge.js';

const hasGo = spawnSync('go', ['version'], { timeout: 10000 }).status === 0;

const str: TypeRef = { kind: 'primitive', type: 'string' };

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
  fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
};
const keyBox: Model = {
  name: 'VaultKeyBox',
  fields: [
    { name: 'name', type: str, required: true },
    { name: 'key', type: str, required: false },
    catchAll({ kind: 'model', name: 'VaultKey' }),
  ],
};
const labels: Model = { name: 'VaultLabels', fields: [{ name: 'name', type: str, required: false }, catchAll(str)] };
const models = [vaultKey, keyMap, keyBox, labels];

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
      op('keyMetadata', '/vault/v1/keys/metadata', 'VaultKeyMetadataResponse'),
      op('getKeyBox', '/vault/v1/key_box', 'VaultKeyBox'),
    ],
  },
  { name: 'Keys', operations: [op('getKey', '/vault/v1/key', 'VaultKey')] },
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

const modelsGo = generateModels(models, ctx).find((f) => f.path === 'models.go')!.content;

describe('go catch-all map field: models', () => {
  it('keeps the map field of a map-only model out of the default encoding and reads every key into it', () => {
    expect(modelsGo).toContain('import "encoding/json"');
    // The field keeps its name and type; only the tag changes.
    expect(modelsGo).toContain('\tAdditionalProperties map[string]*VaultKey `json:"-"`');
    expect(modelsGo).not.toContain('additionalProperties');
    expect(modelsGo).toContain(
      [
        '// UnmarshalJSON reads every key of the object into AdditionalProperties.',
        'func (m *VaultKeyMetadataResponse) UnmarshalJSON(data []byte) error {',
        '\tif string(data) == "null" {',
        '\t\treturn nil',
        '\t}',
        '\tvar entries map[string]*VaultKey',
        '\tif err := json.Unmarshal(data, &entries); err != nil {',
        '\t\treturn err',
        '\t}',
        '\tm.AdditionalProperties = entries',
        '\treturn nil',
        '}',
      ].join('\n'),
    );
    expect(modelsGo).toContain(
      [
        'func (m VaultKeyMetadataResponse) MarshalJSON() ([]byte, error) {',
        '\tif m.AdditionalProperties == nil {',
        '\t\treturn []byte("{}"), nil',
        '\t}',
        '\treturn json.Marshal(m.AdditionalProperties)',
        '}',
      ].join('\n'),
    );
  });

  it('reads the named fields with the default encoding and every other key into the map', () => {
    expect(modelsGo).toContain('\tKey *string `json:"key,omitempty"`');
    expect(modelsGo).toContain('func (m *VaultKeyBox) UnmarshalJSON(data []byte) error {');
    // A local type with the same fields and no methods: no method calls itself.
    expect(modelsGo).toContain('\ttype named VaultKeyBox\n\tfields := named(*m)');
    expect(modelsGo).toContain(
      '\tfor _, key := range []string{"name", "key"} {\n\t\tif raw, ok := entries[key]; ok {\n\t\t\town[key] = raw\n\t\t\tdelete(entries, key)\n\t\t}\n\t}',
    );
    expect(modelsGo).toContain('\t\tvar value *VaultKey\n\t\tif err := json.Unmarshal(raw, &value); err != nil {');
    expect(modelsGo).toContain('\t*m = VaultKeyBox(fields)');
    expect(modelsGo).toContain('func (m VaultKeyBox) MarshalJSON() ([]byte, error) {');
    expect(modelsGo).toContain('\t\tswitch key {\n\t\tcase "name", "key":\n\t\t\tcontinue\n\t\t}');
    // A scalar value type.
    expect(modelsGo).toContain('\tAdditionalProperties map[string]string `json:"-"`');
    expect(modelsGo).toContain('\t\tvar value string\n');
  });

  it('imports encoding/json only when a model has a catch-all map', () => {
    const plain = generateModels([vaultKey], { ...ctx, spec: { ...spec, models: [vaultKey] } })[0].content;
    expect(plain).not.toContain('encoding/json');
    expect(plain).not.toContain('UnmarshalJSON');
  });

  it('keeps the methods of a struct in its block when a flat file is parsed again', () => {
    const { blocks, byName } = parseFlatGoBlocks(`// Code generated by oagen. DO NOT EDIT.\n\n${modelsGo}`);
    const box = byName.get('VaultKeyBox')!;
    expect(box.text.startsWith('// VaultKeyBox represents')).toBe(true);
    expect(box.text).toContain('func (m *VaultKeyBox) UnmarshalJSON(data []byte) error {');
    expect(box.text.trimEnd().endsWith('\treturn json.Marshal(fields)\n}')).toBe(true);
    // The doc comment of the next type stays with that type.
    expect(box.text).not.toContain('VaultLabels');
    expect(byName.get('VaultLabels')!.text.startsWith('// VaultLabels represents')).toBe(true);
    // Each struct, and the PaginationParams struct the file always has, is one block.
    expect(blocks.map((b) => b.names[0])).toEqual([
      'VaultKey',
      'VaultKeyMetadataResponse',
      'VaultKeyBox',
      'VaultLabels',
      'PaginationParams',
    ]);
    expect(byName.get('VaultKey')!.text).not.toContain('func ');
  });
});

describe('go catch-all map field: scoped run', () => {
  let outputDir: string;
  beforeEach(() => {
    outputDir = mkdtempSync(join(tmpdir(), 'oagen-go-catch-all-'));
  });
  afterEach(() => {
    rmSync(outputDir, { recursive: true, force: true });
  });

  it('keeps the methods and the import of a model that the run does not write again', () => {
    writeFileSync(join(outputDir, 'models.go'), `// Code generated by oagen. DO NOT EDIT.\n\n${modelsGo}`, 'utf-8');
    // Only the Keys service is selected: VaultKey is written from the spec,
    // each other model keeps its text from the prior file.
    const scoped: EmitterContext = {
      ...ctx,
      outputDir,
      scopedServices: new Set(['Keys']),
      scopedModelNames: new Set(['VaultKey']),
      priorTargetManifestPaths: new Set(['models.go']),
    };
    const again = generateModels(models, scoped).find((f) => f.path === 'models.go')!.content;
    expect(again).toBe(modelsGo);
    expect(again.match(/^import "encoding\/json"$/gm)).toHaveLength(1);
  });
});

describe('go catch-all map field: fixtures and tests', () => {
  const modelMap = new Map(models.map((m) => [m.name, m]));
  const enumMap = new Map();

  it('writes the sample entry at the top level, under a key no named field claims', () => {
    expect(generateModelFixture(keyMap, modelMap, enumMap)).toEqual({ key: { id: '01234', ready: true } });
    const fixture = generateModelFixture(keyBox, modelMap, enumMap);
    expect(Object.keys(fixture)).toEqual(['name', 'key', 'extra_key']);
    expect(fixture.extra_key).toEqual({ id: '01234', ready: true });
  });

  it('asserts the entry, the wire shape and the round trip in the response test', () => {
    const files = generateTests(spec, ctx);
    const test = files.find((f) => f.path === 'vault_test.go')!.content;
    // No request body in this file: the catch-all assertions bring the import.
    expect(test.match(/^\t"encoding\/json"$/gm)).toHaveLength(1);
    expect(test).not.toContain('\t"io"');
    expect(test).toContain(
      [
        '\trequire.Len(t, result.AdditionalProperties, 1)',
        '\trequire.NotNil(t, result.AdditionalProperties["key"])',
        '\tencoded, err := json.Marshal(result)',
        '\trequire.NoError(t, err)',
        '\tvar wire map[string]json.RawMessage',
        '\trequire.NoError(t, json.Unmarshal(encoded, &wire))',
        '\trequire.Contains(t, wire, "key")',
        '\trequire.NotContains(t, wire, "additionalProperties")',
        '\tvar decoded workos.VaultKeyMetadataResponse',
        '\trequire.NoError(t, json.Unmarshal(encoded, &decoded))',
        '\trequire.Equal(t, result.AdditionalProperties, decoded.AdditionalProperties)',
      ].join('\n'),
    );
    // A named field `key` moves the sample entry to `extra_key`.
    expect(test).toContain('\trequire.NotNil(t, result.AdditionalProperties["extra_key"])');
    // A file with no catch-all response and no request body imports no JSON.
    expect(files.find((f) => f.path === 'keys_test.go')!.content).not.toContain('encoding/json');
    const fixture = files.find((f) => f.path === 'testdata/vault_key_metadata_response.json')!;
    expect(JSON.parse(fixture.content)).toEqual({ key: { id: '01234', ready: true } });
  });
});

describe('go catch-all map field: behavior', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oagen-go-catch-all-run-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!hasGo)(
    'round-trips the entries at the top level in Go',
    () => {
      writeFileSync(join(dir, 'go.mod'), 'module example.com/workos\n\ngo 1.21\n');
      writeFileSync(join(dir, 'models.go'), modelsGo);
      writeFileSync(
        join(dir, 'models_test.go'),
        `package workos

import (
	"encoding/json"
	"reflect"
	"testing"
)

func same(t *testing.T, want string, got []byte) {
	t.Helper()
	var w, g interface{}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(got, &g); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(w, g) {
		t.Fatalf("want %s, got %s", want, got)
	}
}

func TestMapOnly(t *testing.T) {
	payload := \`{"key_1":{"id":"k1","ready":true},"additionalProperties":{"id":"k2","ready":false}}\`
	var m VaultKeyMetadataResponse
	if err := json.Unmarshal([]byte(payload), &m); err != nil {
		t.Fatal(err)
	}
	if len(m.AdditionalProperties) != 2 || m.AdditionalProperties["key_1"].ID != "k1" || m.AdditionalProperties["additionalProperties"].ID != "k2" {
		t.Fatalf("entries: %+v", m.AdditionalProperties)
	}
	out, err := json.Marshal(&m)
	if err != nil {
		t.Fatal(err)
	}
	same(t, payload, out)
	out, _ = json.Marshal(VaultKeyMetadataResponse{})
	same(t, "{}", out)
}

func TestNamedFieldsBesideTheMap(t *testing.T) {
	payload := \`{"name":"n","key":"named","extra_key":{"id":"k1","ready":true}}\`
	var b VaultKeyBox
	if err := json.Unmarshal([]byte(payload), &b); err != nil {
		t.Fatal(err)
	}
	if b.Name != "n" || *b.Key != "named" || len(b.AdditionalProperties) != 1 || b.AdditionalProperties["extra_key"].ID != "k1" {
		t.Fatalf("box: %+v", b)
	}
	// An entry never takes the key of a named field.
	b.AdditionalProperties["name"] = &VaultKey{ID: "collides"}
	out, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	same(t, payload, out)
	var l VaultLabels
	if err := json.Unmarshal([]byte(\`{"name":"n","a":"1"}\`), &l); err != nil || l.AdditionalProperties["a"] != "1" || len(l.AdditionalProperties) != 1 {
		t.Fatalf("labels: %v %+v", err, l)
	}
	out, _ = json.Marshal(l)
	same(t, \`{"name":"n","a":"1"}\`, out)
}
`,
      );
      const vet = spawnSync('go', ['vet', './...'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
      expect(vet.status, vet.stdout + vet.stderr).toBe(0);
      const run = spawnSync('go', ['test', './...'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
      expect(run.status, run.stdout + run.stderr).toBe(0);
    },
    300000,
  );
});
