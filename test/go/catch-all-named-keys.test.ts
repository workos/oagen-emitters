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
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

/**
 * An entry of the catch-all map never takes the wire key of a named field:
 * not when the named field is set, and not when `omitempty` or `omitzero`
 * leaves it out. A named field claims its own key and no other. The written
 * object thus has no key twice, and no key that reads back into another
 * member.
 */

// `omitzero` needs the encoding/json of Go 1.24 or later.
const goVersion = spawnSync('go', ['version'], { encoding: 'utf8', timeout: 10000 });
const goMinor = goVersion.status === 0 ? Number(/go1\.(\d+)/.exec(goVersion.stdout)?.[1] ?? 0) : 0;
const hasGo124 = goMinor >= 24;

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
// The property and the keyword in one schema: the struct keeps one field per Go name, the first.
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
const services: Service[] = [{ name: 'Vault', operations: [op('getDeclared', '/vault/v1/declared', 'VaultDeclared')] }];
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
const block = (name: string): string => {
  const start = modelsGo.indexOf(`type ${name} struct {`);
  const next = modelsGo.indexOf('\ntype ', start + 1);
  return modelsGo.slice(start, next === -1 ? undefined : next);
};

describe('go catch-all map field: an entry never takes the key of a named field', () => {
  it('leaves an entry out by the list of named keys, which does not depend on the values', () => {
    const go = block('VaultTagBox');
    // The optional fields are left out when unset, and their keys are in the list all the same.
    expect(go).toContain('\tLabel *string `json:"label,omitempty"`');
    expect(go).toContain('\tTags []string `json:"tags,omitzero"`');
    expect(go).toContain('\t\tswitch key {\n\t\tcase "name", "label", "tags":\n\t\t\tcontinue\n\t\t}');
  });

  it('gives a named field its own key and no other when it reads', () => {
    const go = block('VaultTagBox');
    expect(go).toContain(
      [
        '\tvar entries map[string]json.RawMessage',
        '\tif err := json.Unmarshal(data, &entries); err != nil {',
        '\t\treturn err',
        '\t}',
        '\t// encoding/json also gives a struct field a key that differs from its own',
        '\t// by case. Such a key is an entry, so the named fields read an object that',
        '\t// has only their own keys.',
        '\town := make(map[string]json.RawMessage)',
        '\tfor _, key := range []string{"name", "label", "tags"} {',
        '\t\tif raw, ok := entries[key]; ok {',
        '\t\t\town[key] = raw',
        '\t\t\tdelete(entries, key)',
        '\t\t}',
        '\t}',
        '\townData, err := json.Marshal(own)',
        '\tif err != nil {',
        '\t\treturn err',
        '\t}',
        '\ttype named VaultTagBox',
        '\tfields := named(*m)',
        '\tif err := json.Unmarshal(ownData, &fields); err != nil {',
        '\t\treturn err',
        '\t}',
      ].join('\n'),
    );
    // The whole payload never goes to the struct: that match is not exact.
    const unmarshal = go.slice(go.indexOf('func (m *VaultTagBox) UnmarshalJSON'), go.indexOf('// MarshalJSON'));
    expect(unmarshal).toContain('json.Unmarshal(data, &entries)');
    expect(unmarshal).not.toContain('json.Unmarshal(data, &fields)');
  });
});

describe('go catch-all map field: a property that the document names additionalProperties', () => {
  it('is a normal field with that wire key, and the struct gets no JSON method', () => {
    const go = block('VaultDeclared');
    expect(go).toContain('\tAdditionalProperties map[string]string `json:"additionalProperties,omitzero"`');
    expect(go).not.toContain('func (m');
    const alone = generateModels([declared], { ...ctx, spec: { ...spec, models: [declared] } })[0].content;
    expect(alone).not.toContain('encoding/json');
    expect(alone).not.toContain('MarshalJSON');
  });

  it('keeps its wire key in the fixture and gets no catch-all assertion in the test', () => {
    const modelMap = new Map(models.map((m) => [m.name, m]));
    expect(generateModelFixture(declared, modelMap, new Map())).toEqual({
      id: '01234',
      additionalProperties: { key: 'test_value' },
    });
    const test = generateTests(spec, ctx).find((f) => f.path === 'vault_test.go')!.content;
    expect(test).toContain('require.NotNil(t, result)');
    expect(test).not.toContain('result.AdditionalProperties');
    expect(test).not.toContain('encoding/json');
  });

  it('wins the Go field when the schema also has the keyword', () => {
    const go = block('VaultBoth');
    expect(go).toContain('\tAdditionalProperties map[string]string `json:"additionalProperties,omitzero"`');
    expect(go).not.toContain('`json:"-"`');
    expect(go).not.toContain('func (m');
    const modelMap = new Map(models.map((m) => [m.name, m]));
    expect(Object.keys(generateModelFixture(both, modelMap, new Map()))).toEqual(['id', 'additionalProperties']);
  });
});

describe('go catch-all map field: named keys, in Go', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oagen-go-named-keys-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!hasGo124)(
    'writes no entry under a named key, set or absent, and reads each key into one member',
    () => {
      writeFileSync(join(dir, 'go.mod'), 'module example.com/workos\n\ngo 1.24\n');
      writeFileSync(join(dir, 'models.go'), modelsGo);
      writeFileSync(
        join(dir, 'models_test.go'),
        `package workos

import (
	"encoding/json"
	"reflect"
	"testing"
)

func write(t *testing.T, v interface{}) string {
	t.Helper()
	out, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func entries() map[string]string {
	return map[string]string{"label": "hijack", "tags": "hijack", "name": "hijack", "ok": "v"}
}

// The exact text: a key that comes twice fails here.
func TestNamedValueAbsent(t *testing.T) {
	// A nil pointer (omitempty) and a nil slice (omitzero) are left out, and no entry takes their keys.
	got := write(t, VaultTagBox{Name: "n", AdditionalProperties: entries()})
	if got != \`{"name":"n","ok":"v"}\` {
		t.Fatalf("got %s", got)
	}
}

func TestNamedValueSet(t *testing.T) {
	label := "set"
	box := VaultTagBox{Name: "n", Label: &label, Tags: []string{}, AdditionalProperties: entries()}
	got := write(t, box)
	if got != \`{"label":"set","name":"n","ok":"v","tags":[]}\` {
		t.Fatalf("got %s", got)
	}
	// Each key reads back into the member that wrote it, and the round trip is equal.
	var again VaultTagBox
	if err := json.Unmarshal([]byte(got), &again); err != nil {
		t.Fatal(err)
	}
	want := VaultTagBox{Name: "n", Label: &label, Tags: []string{}, AdditionalProperties: map[string]string{"ok": "v"}}
	if !reflect.DeepEqual(want, again) {
		t.Fatalf("read back %+v", again)
	}
	if write(t, again) != got {
		t.Fatalf("round trip %s", write(t, again))
	}
}

func TestNamedKeysAreExact(t *testing.T) {
	// A key that differs from a named key by case is an entry, not the named field.
	var box VaultTagBox
	if err := json.Unmarshal([]byte(\`{"name":"n","Name":"entry","LABEL":"entry","Tags":"entry"}\`), &box); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"Name": "entry", "LABEL": "entry", "Tags": "entry"}
	if box.Name != "n" || box.Label != nil || box.Tags != nil || !reflect.DeepEqual(want, box.AdditionalProperties) {
		t.Fatalf("read %+v", box)
	}
	if got := write(t, box); got != \`{"LABEL":"entry","Name":"entry","Tags":"entry","name":"n"}\` {
		t.Fatalf("got %s", got)
	}
}

func TestDeclaredProperty(t *testing.T) {
	var d VaultDeclared
	if err := json.Unmarshal([]byte(\`{"id":"x","additionalProperties":{"a":"1"},"other":"dropped"}\`), &d); err != nil {
		t.Fatal(err)
	}
	if d.ID != "x" || !reflect.DeepEqual(map[string]string{"a": "1"}, d.AdditionalProperties) {
		t.Fatalf("read %+v", d)
	}
	if got := write(t, d); got != \`{"id":"x","additionalProperties":{"a":"1"}}\` {
		t.Fatalf("got %s", got)
	}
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
