import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ApiSpec, EmitterContext, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateSerializers } from '../../src/node/models.js';
import { buildLiveSurface, emptyLiveSurface, setActiveLiveSurface } from '../../src/node/live-surface.js';

// workos-node shipped a hand-written `vault/serializers/vault-key.serializer.ts`
// (data-key helpers) at the very path the generated `deserializeVaultKey` goes
// to. The emitter replaces that file for an owned service, so a model that
// holds a `VaultKey` must call the deserializer the new file exports. It passed
// the wire value through instead, the first time the legacy file was replaced.
const legacy = [
  "import { DataKey } from '../interfaces/key.interface';",
  'export const deserializeDecryptDataKeyResponse = (key: { data_key: string; id: string }): DataKey => ({',
  '  key: key.data_key,',
  '  id: key.id,',
  '});',
].join('\n');

const models: Model[] = [
  {
    name: 'VaultKey',
    fields: [
      { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
      { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
    ],
  },
  {
    name: 'VaultKeyList',
    fields: [
      { name: 'primary', type: { kind: 'model', name: 'VaultKey' }, required: true },
      { name: 'keys', type: { kind: 'array', items: { kind: 'model', name: 'VaultKey' } }, required: true },
    ],
  },
];
const spec: ApiSpec = {
  name: 'WorkOS',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services: [
    {
      name: 'Vault',
      operations: [
        {
          name: 'listKeys',
          httpMethod: 'put',
          path: '/vault/v1/keys/list',
          pathParams: [],
          queryParams: [],
          headerParams: [],
          response: { kind: 'model', name: 'VaultKeyList' },
          errors: [],
          injectIdempotencyKey: false,
        },
      ],
    },
  ],
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};

function generate(emitterOptions: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-legacy-serializer-'));
  try {
    const dir = path.join(root, 'src', 'vault', 'serializers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'workos.ts'), '// @oagen-ignore-file\nexport class WorkOS {}\n');
    fs.writeFileSync(path.join(dir, 'vault-key.serializer.ts'), legacy);
    setActiveLiveSurface(buildLiveSurface(root));
    const ctx = {
      namespace: 'workos',
      namespacePascal: 'WorkOS',
      spec,
      outputDir: root,
      emitterOptions,
    } as EmitterContext;
    return generateSerializers(models, ctx);
  } finally {
    setActiveLiveSurface(emptyLiveSurface());
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const content = (files: { path: string; content: string }[], name: string): string =>
  files.find((f) => f.path === `src/vault/serializers/${name}.serializer.ts`)!.content;

describe('node/serializers: a nested model whose legacy serializer file this run replaces', () => {
  it('calls the deserializer the regenerated file of an owned service exports', () => {
    const files = generate({ ownedServices: ['Vault'] });
    // The legacy file is replaced by the generated one, with the deserialize half.
    expect(content(files, 'vault-key')).toContain('export const deserializeVaultKey = (');
    const list = content(files, 'vault-key-list');
    expect(list).toContain("import { deserializeVaultKey } from './vault-key.serializer';");
    expect(list).toContain('  primary: deserializeVaultKey(response.primary),');
    expect(list).toContain('  keys: response.keys.map(deserializeVaultKey),');
  });

  it('leaves the pass-through for a service that is not owned', () => {
    // `buildSerializerImports` imports nothing from a hand-written file of a
    // service that is not owned, so the body must not call the helper either.
    const files = generate({});
    const list = content(files, 'vault-key-list');
    expect(list).toContain('  primary: response.primary,');
    expect(list).not.toContain('deserializeVaultKey(');
  });
});
