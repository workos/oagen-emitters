import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/rust/models.js';
import { generateClient } from '../../src/rust/client.js';
import { UnionRegistry } from '../../src/rust/type-map.js';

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

describe('rust/models', () => {
  it('passes sensitivity markers and sibling descriptions through model rendering', () => {
    const model: Model = {
      name: 'SensitivePayload',
      fields: [
        { name: 'value', type: { kind: 'primitive', type: 'string', format: 'password' }, required: false },
        {
          name: 'uri',
          type: { kind: 'primitive', type: 'string' },
          required: true,
          description: 'A URI containing the value.',
        },
        {
          name: 'token_url',
          type: { kind: 'primitive', type: 'string' },
          required: true,
          description: 'The provider token endpoint.',
        },
        { name: 'user_code', type: { kind: 'primitive', type: 'string', format: 'password' }, required: true },
        {
          name: 'verification_uri_complete',
          type: { kind: 'primitive', type: 'string', format: 'uri' },
          required: true,
          description: 'Verification URI that includes the user code.',
        },
        {
          name: 'verification_uri',
          type: { kind: 'primitive', type: 'string', format: 'uri' },
          required: true,
          description: 'The end-user verification URI.',
        },
      ],
    };
    const file = generateModels([model], ctx, new UnionRegistry()).find(
      (f) => f.path === 'src/models/sensitive_payload.rs',
    )!;
    expect(file.content).toContain('pub value: Option<crate::SecretString>');
    expect(file.content).toContain('pub uri: crate::SecretString');
    expect(file.content).toContain('pub token_url: String');
    expect(file.content).toContain('pub user_code: crate::SecretString');
    expect(file.content).toContain('pub verification_uri_complete: crate::SecretString');
    expect(file.content).toContain('pub verification_uri: String');
  });

  it('derives the #[deprecated] note for a deprecated field from its description', () => {
    const model: Model = {
      name: 'Org',
      fields: [
        {
          name: 'domains',
          type: { kind: 'primitive', type: 'string' },
          required: false,
          deprecated: true,
          description: 'Deprecated. Use `domain_data` instead.',
        },
        { name: 'legacy', type: { kind: 'primitive', type: 'string' }, required: false, deprecated: true },
      ],
    };
    const file = generateModels([model], ctx, new UnionRegistry()).find((f) => f.path === 'src/models/org.rs')!;
    expect(file.content).toContain(
      '    #[deprecated(note = "Deprecated. Use `domain_data` instead.")]\n    pub domains: Option<String>,',
    );
    expect(file.content).toContain(
      '    #[deprecated(note = "This field is deprecated.")]\n    pub legacy: Option<String>,',
    );
  });

  it('emits only an empty barrel when no models', () => {
    const files = generateModels([], ctx, new UnionRegistry());
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe('src/models/mod.rs');
  });

  it('generates a struct with required and optional fields', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'metadata',
            type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
            required: false,
          },
        ],
      },
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    expect(files.length).toBeGreaterThanOrEqual(2); // model + barrel
    const orgFile = files.find((f) => f.path === 'src/models/organization.rs')!;
    expect(orgFile).toBeDefined();
    const content = orgFile.content;
    expect(content).toContain('use serde::{Deserialize, Serialize};');
    expect(content).toContain('pub struct Organization {');
    expect(content).toContain('pub id: String,');
    expect(content).toContain('pub name: String,');
    expect(content).toContain('pub metadata: Option<std::collections::HashMap<String, String>>,');
    expect(content).toContain('#[derive(Debug, Clone, Serialize, Deserialize)]');
  });

  it('renames struct fields when serde wire name differs', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [{ name: 'userId', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    const userFile = files.find((f) => f.path === 'src/models/user.rs')!;
    expect(userFile.content).toContain('#[serde(rename = "userId")]');
    expect(userFile.content).toContain('pub user_id: String,');
  });

  it('skips serializing None for optional fields', () => {
    const models: Model[] = [
      {
        name: 'Maybe',
        fields: [{ name: 'value', type: { kind: 'primitive', type: 'string' }, required: false }],
      },
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    const f = files.find((x) => x.path === 'src/models/maybe.rs')!;
    expect(f.content).toContain('#[serde(skip_serializing_if = "Option::is_none", default)]');
    expect(f.content).toContain('pub value: Option<String>,');
  });

  it('synthesises a _unions module when a model has an inline union field', () => {
    const models: Model[] = [
      {
        name: 'Event',
        fields: [
          {
            name: 'payload',
            type: {
              kind: 'union',
              variants: [
                { kind: 'model', name: 'UserCreated' },
                { kind: 'model', name: 'UserDeleted' },
              ],
              discriminator: {
                property: 'event',
                mapping: { 'user.created': 'UserCreated', 'user.deleted': 'UserDeleted' },
              },
            },
            required: true,
          },
        ],
      },
    ];
    const registry = new UnionRegistry();
    const files = generateModels(models, ctx, registry);
    const event = files.find((f) => f.path === 'src/models/event.rs')!;
    expect(event.content).toContain('pub payload: EventPayloadOneOf,');
    const barrel = files.find((f) => f.path === 'src/models/mod.rs')!;
    expect(barrel.content).toContain('mod _unions;');
    // The _unions.rs file is rendered by generateClient (the final structural
    // pass) so resource-side body unions can join the same registry.
    const clientFiles = generateClient(emptySpec, ctx, registry);
    const unions = clientFiles.find((f) => f.path === 'src/models/_unions.rs')!;
    expect(unions.content).toContain('#[serde(tag = "event")]');
    expect(unions.content).toContain('pub enum EventPayloadOneOf {');
  });

  it('relaxes the discriminator field on internally-tagged union variants', () => {
    // Mirrors the ApiKey `owner` union: serde's `#[serde(tag = "type")]`
    // consumes `type` as the enum tag and strips it from the variant body, so
    // a *required* `type` field on the variant struct can never be satisfied
    // ("missing field `type`"). The emitter must mark it default+skip_serializing.
    const owner = (name: string, extra: Model['fields'] = []): Model => ({
      name,
      fields: [
        { name: 'type', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        ...extra,
      ],
    });
    const models: Model[] = [
      {
        name: 'ApiKey',
        fields: [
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
                mapping: { organization: 'ApiKeyOwner', user: 'UserApiKeyOwner' },
              },
            },
            required: true,
          },
        ],
      },
      owner('ApiKeyOwner'),
      owner('UserApiKeyOwner', [
        { name: 'organization_id', type: { kind: 'primitive', type: 'string' }, required: true },
      ]),
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    for (const mod of ['api_key_owner', 'user_api_key_owner']) {
      const f = files.find((x) => x.path === `src/models/${mod}.rs`)!;
      expect(f.content).toContain('#[serde(rename = "type", default, skip_serializing)]');
      expect(f.content).toContain('pub type_: String,');
      // The non-discriminator field is untouched.
      expect(f.content).toContain('pub id: String,');
    }
  });

  it('documents Field.default as a "Defaults to" doc comment', () => {
    const models: Model[] = [
      {
        name: 'Pagination',
        fields: [
          {
            name: 'limit',
            type: { kind: 'primitive', type: 'integer' },
            required: false,
            description: 'Page size.',
            default: 10,
          },
          {
            name: 'order',
            type: { kind: 'primitive', type: 'string' },
            required: false,
            default: 'desc',
          },
          {
            name: 'verbose',
            type: { kind: 'primitive', type: 'boolean' },
            required: false,
            default: true,
          },
        ],
      },
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    const f = files.find((x) => x.path === 'src/models/pagination.rs')!;
    // Number default with description: description first, blank `///`, then defaults.
    expect(f.content).toContain('/// Page size.');
    expect(f.content).toContain('/// Defaults to `10`.');
    // String default renders bare (no JSON quotes).
    expect(f.content).toContain('/// Defaults to `desc`.');
    // Boolean default uses JSON encoding (`true`, not `"true"`).
    expect(f.content).toContain('/// Defaults to `true`.');
  });

  it('preserves paragraph breaks in field docs so clippy does not see a lazy list continuation', () => {
    const models: Model[] = [
      {
        name: 'ConnectedAccount',
        description: 'A connected account.\n\nSee the guide.',
        fields: [
          {
            name: 'state_reason',
            type: { kind: 'primitive', type: 'string' },
            required: false,
            description:
              'Why the connection is in its current state:\n- `membership_ended`: The member left.\n\nAdditional values may be added.',
          },
        ],
      },
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    const f = files.find((x) => x.path === 'src/models/connected_account.rs')!;
    expect(f.content).toContain('/// A connected account.\n///\n/// See the guide.\n');
    expect(f.content).toContain(
      '    /// - `membership_ended`: The member left.\n    ///\n    /// Additional values may be added.\n',
    );
  });

  it('emits a barrel re-exporting each module', () => {
    const models: Model[] = [
      {
        name: 'Alpha',
        fields: [{ name: 'x', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
      {
        name: 'Beta',
        fields: [{ name: 'y', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
    ];
    const files = generateModels(models, ctx, new UnionRegistry());
    const barrel = files.find((f) => f.path === 'src/models/mod.rs')!;
    expect(barrel.content).toContain('mod alpha;');
    expect(barrel.content).toContain('mod beta;');
    expect(barrel.content).toContain('pub use alpha::*;');
  });
});

describe('rust/models overlay file hints', () => {
  it('keeps every model at its own module path even when the overlay points it at another file', () => {
    const field = (name: string): Model['fields'][number] => ({
      name,
      type: { kind: 'primitive', type: 'string' },
      required: true,
    });
    const fields = ['object', 'access_token', 'expires_at'].map(field);
    const models: Model[] = [
      { name: 'DataIntegrationAccessTokenResponseWithAccessTokenAccessToken', fields },
      { name: 'DataIntegrationAccessTokenResponseAccessToken', fields },
    ];

    const files = generateModels(
      models,
      {
        ...ctx,
        spec: { ...emptySpec, models },
        // A baseline surface matched the look-alike onto the existing struct's file.
        overlayLookup: {
          methodByOperation: new Map(),
          fileBySymbol: new Map([
            [
              'DataIntegrationAccessTokenResponseWithAccessTokenAccessToken',
              'src/models/data_integration_access_token_response_access_token.rs',
            ],
          ]),
        } as unknown as EmitterContext['overlayLookup'],
      },
      new UnionRegistry(),
    );

    const paths = files.map((f) => f.path);
    expect(paths).toContain('src/models/data_integration_access_token_response_with_access_token_access_token.rs');
    expect(paths).toContain('src/models/data_integration_access_token_response_access_token.rs');

    // Every module the barrel declares has a file behind it.
    const barrel = files.find((f) => f.path === 'src/models/mod.rs')!.content;
    const declared = [...barrel.matchAll(/^mod (\w+);$/gm)].map((m) => m[1]).filter((m) => m !== '_unions');
    expect(declared).toContain('data_integration_access_token_response_with_access_token_access_token');
    for (const mod of declared) expect(paths).toContain(`src/models/${mod}.rs`);
  });
});

describe('rust/models: catch-all map field', () => {
  const str = { kind: 'primitive', type: 'string' } as const;
  // oagen pushes the `additionalProperties` map last: alone for a component
  // that declares no properties, beside them otherwise.
  const catchAll = (valueType: Model['fields'][number]['type']): Model['fields'][number] => ({
    name: 'additionalProperties',
    type: { kind: 'map', valueType },
    required: false,
    description: 'Additional properties not captured by named fields',
  });
  const vaultKey: Model = { name: 'VaultKey', fields: [{ name: 'id', type: str, required: true }] };
  const keyMap: Model = {
    name: 'VaultKeyMetadataResponse',
    description: 'The keys found for the key context, keyed by key ID.',
    fields: [catchAll({ kind: 'model', name: 'VaultKey' })],
  };
  const mixed: Model = {
    name: 'Mixed',
    fields: [
      { name: 'id', type: str, required: true },
      { name: 'type', type: str, required: true },
      { name: 'label', type: str, required: false },
      catchAll(str),
    ],
  };
  const files = generateModels([vaultKey, keyMap, mixed], ctx, new UnionRegistry());
  const content = (module: string) => files.find((f) => f.path === `src/models/${module}.rs`)!.content;
  const helper = [
    '',
    '/// Reads each key that no named field claims into the catch-all map. A value',
    '/// that does not match the value type of the map is an error.',
    "fn deserialize_catch_all<'de, D, T>(",
    '    deserializer: D,',
    ') -> Result<Option<std::collections::HashMap<String, T>>, D::Error>',
    'where',
    "    D: serde::Deserializer<'de>,",
    "    T: Deserialize<'de>,",
    '{',
    '    std::collections::HashMap::deserialize(deserializer).map(Some)',
    '}',
    '',
  ].join('\n');

  it('flattens the map of a map-only model: no wire key, the same member name and type', () => {
    const rs = content('vault_key_metadata_response');
    expect(rs).toContain(
      [
        'pub struct VaultKeyMetadataResponse {',
        '    /// Additional properties not captured by named fields',
        '    #[serde(flatten, deserialize_with = "deserialize_catch_all")]',
        '    #[serde(skip_serializing_if = "Option::is_none", default)]',
        '    pub additional_properties: Option<std::collections::HashMap<String, VaultKey>>,',
        '}',
      ].join('\n'),
    );
    // The catch-all is no wire key.
    expect(rs).not.toContain('additionalProperties');
    expect(rs).not.toContain('rename');
    // An entry of the wrong type is an error, not a silent `None`.
    expect(rs.endsWith(helper)).toBe(true);
    // No named field, so no key to keep the entries out of: no write filter.
    expect(rs).not.toContain('"serialize_catch_all"');
    expect(rs).not.toContain('fn serialize_catch_all');
  });

  it('keeps the named fields of a mixed model as they are and flattens the map after them', () => {
    const rs = content('mixed');
    expect(rs).toContain(
      [
        'pub struct Mixed {',
        '    pub id: String,',
        '    #[serde(rename = "type")]',
        '    pub type_: String,',
        '    #[serde(skip_serializing_if = "Option::is_none", default)]',
        '    pub label: Option<String>,',
        '    /// Additional properties not captured by named fields',
        '    #[serde(flatten, deserialize_with = "deserialize_catch_all")]',
        '    #[serde(serialize_with = "serialize_catch_all")]',
        '    #[serde(skip_serializing_if = "Option::is_none", default)]',
        '    pub additional_properties: Option<std::collections::HashMap<String, String>>,',
        '}',
      ].join('\n'),
    );
    expect(rs).toContain(helper);
    expect(rs.match(/fn deserialize_catch_all/g)).toHaveLength(1);
  });

  it('does not write an entry that has the wire key of a named field, set or absent', () => {
    // serde writes the entries of a flattened map beside the named fields. An
    // entry with the key of a named field gives that key two times, or takes
    // the key of a field that is `None`. The write function has the wire key
    // of each named field, required (`id`, `type`) and optional (`label`).
    const rs = content('mixed');
    expect(
      rs.endsWith(
        [
          '',
          '/// Writes each entry of the catch-all map at the top level. It does not write',
          '/// an entry that has the key of a named field: that key is the key of the field.',
          'fn serialize_catch_all<S, T>(',
          '    entries: &Option<std::collections::HashMap<String, T>>,',
          '    serializer: S,',
          ') -> Result<S::Ok, S::Error>',
          'where',
          '    S: serde::Serializer,',
          '    T: Serialize,',
          '{',
          '    #[rustfmt::skip]',
          '    const NAMED_KEYS: &[&str] = &[',
          '        "id",',
          '        "type",',
          '        "label",',
          '    ];',
          '    let entries = entries.iter().flatten();',
          '    serializer.collect_map(entries.filter(|(key, _)| !NAMED_KEYS.contains(&key.as_str())))',
          '}',
          '',
        ].join('\n'),
      ),
    ).toBe(true);
    expect(rs.match(/fn serialize_catch_all/g)).toHaveLength(1);
  });

  it('keeps the wire key of a declared `additionalProperties` property out of the entries too', () => {
    // The document declares a map property with that name, and has the
    // keyword too. The property is a named field with that wire key.
    const both: Model = {
      name: 'Both',
      fields: [{ name: 'additionalProperties', type: { kind: 'map', valueType: str }, required: true }, catchAll(str)],
    };
    const rs = generateModels([both], ctx, new UnionRegistry()).find((f) => f.path === 'src/models/both.rs')!.content;
    expect(rs).toContain('    #[serde(rename = "additionalProperties")]\n    pub additional_properties: ');
    expect(rs).toContain('    #[serde(serialize_with = "serialize_catch_all")]\n');
    expect(rs).toContain('    const NAMED_KEYS: &[&str] = &[\n        "additionalProperties",\n    ];');
  });

  it('leaves a model with no catch-all map, and a property named `additionalProperties`, as they are', () => {
    expect(content('vault_key')).not.toContain('deserialize_catch_all');
    expect(content('vault_key')).not.toContain('flatten');

    // A property the spec names `additionalProperties`, but not a map, is a
    // named field with that wire key.
    const named: Model = { name: 'Named', fields: [{ name: 'additionalProperties', type: str, required: true }] };
    const rs = generateModels([named], ctx, new UnionRegistry()).find((f) => f.path === 'src/models/named.rs')!.content;
    expect(rs).toContain('    #[serde(rename = "additionalProperties")]\n    pub additional_properties: String,');
    expect(rs).not.toContain('flatten');
  });
});

describe('rust/models: a declared map property named additionalProperties', () => {
  // The document declares the property itself, and has no
  // `additionalProperties` keyword. The wire body is
  // `{"additionalProperties": {"region": "us"}}`, so the property keeps its
  // wire key and the model has no catch-all map.
  const labels: Model = {
    name: 'Labels',
    fields: [
      {
        name: 'additionalProperties',
        type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
        required: false,
      },
    ],
  };
  const content = generateModels([labels], ctx, new UnionRegistry()).find(
    (f) => f.path === 'src/models/labels.rs',
  )!.content;

  it('keeps the wire key of the property', () => {
    expect(content).toContain('#[serde(rename = "additionalProperties")]');
    expect(content).toContain('pub additional_properties:');
  });

  it('does not flatten the property', () => {
    expect(content).not.toContain('flatten');
    expect(content).not.toContain('deserialize_catch_all');
  });
});
