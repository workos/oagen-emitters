import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSpec, EmitterContext, Model, Service } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { goEmitter } from '../../src/go/index.js';

/**
 * The generated code writes `omitzero` on optional slices and maps. A Go
 * release older than 1.24 ignores that option and encodes a nil slice as
 * `null`, so the emitter must not write into an SDK whose `go.mod` permits one.
 */

const str = { kind: 'primitive', type: 'string' } as const;

const models: Model[] = [
  {
    name: 'Blueprint',
    fields: [
      { name: 'id', type: str, required: true },
      { name: 'allowed_auth_methods', type: { kind: 'array', items: str }, required: false },
    ],
  },
];

const services: Service[] = [
  {
    name: 'Blueprints',
    operations: [
      {
        name: 'getBlueprint',
        httpMethod: 'get',
        path: '/blueprints/{id}',
        pathParams: [{ name: 'id', type: str, required: true }],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'Blueprint' },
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

let outputDir: string;

beforeEach(() => {
  outputDir = mkdtempSync(join(tmpdir(), 'oagen-go-version-'));
});
afterEach(() => {
  rmSync(outputDir, { recursive: true, force: true });
});

function ctxWith(goMod: string | null): EmitterContext {
  if (goMod !== null) writeFileSync(join(outputDir, 'go.mod'), goMod);
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec, outputDir };
}

const goMod = (directive: string) =>
  `// @oagen-ignore-file\n\nmodule github.com/workos/workos-go/v10\n\n${directive}\n`;

describe('go/minimum Go version', () => {
  it('refuses a go.mod that permits a release older than Go 1.24', () => {
    for (const directive of ['go 1.23', 'go 1.23.4', 'go 1.9', 'go 1.21\n\ntoolchain go1.26.0']) {
      const ctx = ctxWith(goMod(directive));
      expect(() => goEmitter.generateModels(models, ctx), directive).toThrow(/needs Go 1\.24 or later/);
      expect(() => goEmitter.generateResources(services, ctx), directive).toThrow(/needs Go 1\.24 or later/);
    }
  });

  it('names the directive that it found and the reason', () => {
    const ctx = ctxWith(goMod('go 1.23'));
    expect(() => goEmitter.generateModels(models, ctx)).toThrow(
      `Go emitter: go.mod in ${outputDir} has "go 1.23", and the generated code needs Go 1.24 or later.`,
    );
    expect(() => goEmitter.generateModels(models, ctx)).toThrow(/omitzero JSON tag option/);
  });

  it('refuses a go.mod with no go directive, which means Go 1.16', () => {
    const ctx = ctxWith('module github.com/workos/workos-go/v10\n');
    expect(() => goEmitter.generateModels(models, ctx)).toThrow(/has no go directive/);
  });

  it('generates into a go.mod at Go 1.24 or later', () => {
    for (const directive of ['go 1.24', 'go 1.24.0', 'go 1.24rc1', 'go 1.27.3', 'go 2.0']) {
      const ctx = ctxWith(goMod(directive));
      const content = goEmitter.generateModels(models, ctx)[0].content;
      expect(content, directive).toContain('AllowedAuthMethods []string `json:"allowed_auth_methods,omitzero"`');
      expect(() => goEmitter.generateResources(services, ctx), directive).not.toThrow();
    }
  });

  it('does not check an output directory that has no go.mod', () => {
    expect(() => goEmitter.generateModels(models, ctxWith(null))).not.toThrow();
    const noOutputDir: EmitterContext = { namespace: 'workos', namespacePascal: 'WorkOS', spec };
    expect(() => goEmitter.generateModels(models, noOutputDir)).not.toThrow();
    expect(() => goEmitter.generateResources(services, noOutputDir)).not.toThrow();
  });
});
