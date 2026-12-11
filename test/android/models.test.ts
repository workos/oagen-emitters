import { describe, it, expect } from 'vitest';
import type { EmitterContext, ApiSpec, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { generateModels } from '../../src/android/models.js';
import {
  constructorSurface,
  fieldsSurface,
  stringModel,
  withBaseline,
} from '../shared/constructor-baseline-fixture.js';
import { CATCH_ALL_FIELD_DESCRIPTION } from '../../src/shared/model-utils.js';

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

describe('android/models', () => {
  it('returns empty for no models', () => {
    expect(generateModels([], ctx)).toEqual([]);
  });

  it('generates a @Serializable data class with required and nullable fields', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        description: 'An organization.',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: false },
        ],
      },
    ];
    const files = generateModels(models, ctx);
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('src/main/kotlin/com/workos/android/models/Organization.kt');
    const content = files[0].content;
    expect(content).toContain('package com.workos.android.models');
    expect(content).toContain('@Serializable');
    expect(content).toContain('public data class Organization(');
    expect(content).toContain('public val id: String,');
    expect(content).toContain('public val name: String,');
    // nullable field gets `= null` so callers can omit it
    expect(content).toContain('public val createdAt: Instant? = null,');
    // explicit wire-key mapping
    expect(content).toContain('@SerialName("created_at")');
    // The standard library Instant is imported for date-time. The SDK has no
    // date library, so the model must not name kotlinx-datetime.
    expect(content).toContain('import kotlin.time.Instant');
    expect(content).not.toContain('kotlinx.datetime');
  });

  it('keeps a date field a String, with no date library import', () => {
    const models: Model[] = [
      {
        name: 'Schedule',
        fields: [
          { name: 'start_date', type: { kind: 'primitive', type: 'string', format: 'date' }, required: true },
          { name: 'end_date', type: { kind: 'primitive', type: 'string', format: 'date' }, required: false },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content).toContain('public val startDate: String,');
    expect(content).toContain('public val endDate: String? = null,');
    expect(content).not.toContain('LocalDate');
    expect(content).not.toContain('kotlinx.datetime');
  });

  it('orders required properties before nullable ones', () => {
    const models: Model[] = [
      {
        name: 'Thing',
        fields: [
          { name: 'optional_first', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'required_second', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content.indexOf('requiredSecond')).toBeLessThan(content.indexOf('optionalFirst'));
  });

  it('maps arrays, maps, model refs and enum refs', () => {
    const models: Model[] = [
      {
        name: 'User',
        fields: [
          { name: 'roles', type: { kind: 'array', items: { kind: 'primitive', type: 'string' } }, required: true },
          {
            name: 'metadata',
            type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
            required: false,
          },
          { name: 'profile', type: { kind: 'model', name: 'Profile' }, required: true },
          { name: 'state', type: { kind: 'enum', name: 'UserState' }, required: true },
        ],
      },
    ];
    const specWithRefs: ApiSpec = {
      ...emptySpec,
      models: [...models, { name: 'Profile', fields: [] }],
      enums: [{ name: 'UserState', values: [{ name: 'active', value: 'active' }] }],
    };
    const content = generateModels(models, { ...ctx, spec: specWithRefs })[0].content;
    expect(content).toContain('public val roles: List<String>,');
    expect(content).toContain('public val profile: Profile,');
    expect(content).toContain('public val state: UserState,');
    expect(content).toContain('public val metadata: Map<String, String>? = null,');
    // A referenced enum lives in a sibling package, so it needs an import.
    expect(content).toContain('import com.workos.android.enums.UserState');
    // A referenced model is in this file's own package — Kotlin resolves it
    // without an import, and ktlint flags a redundant same-package import.
    expect(content).not.toContain('import com.workos.android.models.Profile');
  });

  it('escapes Kotlin reserved words used as field names', () => {
    const models: Model[] = [
      {
        name: 'Event',
        fields: [
          { name: 'object', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'in', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content).toContain('public val `object`: String,');
    expect(content).toContain('public val `in`: String,');
    // the wire key stays unescaped
    expect(content).toContain('@SerialName("object")');
  });

  it('degrades a field-less model to a plain class (data class needs a parameter)', () => {
    const content = generateModels([{ name: 'Empty', fields: [] }], ctx)[0].content;
    expect(content).toContain('public class Empty');
    expect(content).not.toContain('data class');
  });

  it('marks deprecated fields with @Deprecated and a message derived from the description', () => {
    const models: Model[] = [
      {
        name: 'Thing',
        fields: [
          { name: 'old', type: { kind: 'primitive', type: 'string' }, required: true, deprecated: true },
          {
            name: 'domains',
            type: { kind: 'primitive', type: 'string' },
            required: true,
            deprecated: true,
            description: 'Deprecated. Use `domain_data` instead.',
          },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content).toContain('@Deprecated("This field is deprecated.")');
    expect(content).toContain('@Deprecated("Deprecated. Use `domain_data` instead.")');
  });

  it('honors domainName for the property while keeping the wire key', () => {
    const models: Model[] = [
      {
        name: 'Connection',
        fields: [
          {
            name: 'connection_type',
            domainName: 'type',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content).toContain('public val type: String,');
    expect(content).toContain('@SerialName("connection_type")');
  });

  it('de-duplicates repeated property names from flattened union variants', () => {
    const models: Model[] = [
      {
        name: 'Owner',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ];
    const content = generateModels(models, ctx)[0].content;
    expect(content.match(/public val id: String/g)).toHaveLength(1);
  });

  it('renders a full model deterministically', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        description: 'An organization.',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true, description: 'The id.' },
          { name: 'external_id', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ];
    expect(generateModels(models, ctx)[0].content).toMatchInlineSnapshot(`
      "package com.workos.android.models

      import kotlinx.serialization.SerialName
      import kotlinx.serialization.Serializable

      /** An organization. */
      @Serializable
      public data class Organization(
          /** The id. */
          @SerialName("id")
          public val id: String,
          @SerialName("external_id")
          public val externalId: String? = null,
      )"
    `);
  });

  describe('constructor order', () => {
    /** The constructor parameters of the data class in `content`, in order; `name?` has a default. */
    const constructorOf = (content: string): string[] =>
      [...content.matchAll(/^ {4}public val (\w+): [^=\n]+?( = .+?)?,$/gm)].map((m) => `${m[1]}${m[2] ? '?' : ''}`);
    const emit = (model: Model, baseline?: EmitterContext['apiSurface']): string[] =>
      constructorOf(generateModels([model], withBaseline(ctx, baseline))[0].content);

    // The schema inserted the optional `x` between `a` and `b`.
    const inserted = stringModel('Token', ['id', 'a?', 'x?', 'b?']);

    it('keeps the schema order without a baseline', () => {
      expect(emit(inserted)).toEqual(['id', 'a?', 'x?', 'b?']);
      expect(emit(inserted, constructorSurface('android', 'Other', ['id', 'a?', 'b?']))).toEqual([
        'id',
        'a?',
        'x?',
        'b?',
      ]);
    });

    it('keeps the schema order when the baseline has sorted fields only', () => {
      const sorted = fieldsSurface('android', 'Token', ['id', 'b?', 'a?'], { sorted: true });
      expect(emit(inserted, sorted)).toEqual(['id', 'a?', 'x?', 'b?']);
    });

    it('puts an optional property that the schema inserted after the baseline parameters', () => {
      expect(emit(inserted, constructorSurface('android', 'Token', ['id', 'a?', 'b?']))).toEqual([
        'id',
        'a?',
        'b?',
        'x?',
      ]);
    });

    it('puts a new required property last, so that an old positional call does not compile', () => {
      const model = stringModel('Token', ['id', 'tenant', 'a?', 'x?']);
      expect(emit(model, constructorSurface('android', 'Token', ['id', 'a?']))).toEqual(['id', 'a?', 'tenant', 'x?']);
    });

    it('keeps the slot of a parameter whose requiredness changed', () => {
      const model = stringModel('Token', ['id?', 'name', 'a']);
      expect(emit(model, constructorSurface('android', 'Token', ['id', 'name', 'a?']))).toEqual(['id?', 'name', 'a']);
    });

    it('keeps the shipped position of the catch-all map', () => {
      // The catch-all map is a constructor parameter too. If a new property
      // took its position, a positional call would not compile, or would bind
      // the map to another parameter.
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
      expect(emit(model)).toEqual(['id', 'a?', 'x?', 'b?', 'additionalProperties?']);
      const shipped = constructorSurface('android', 'Token', ['id', 'a?', 'b?', 'additionalProperties?']);
      expect(emit(model, shipped)).toEqual(['id', 'a?', 'b?', 'additionalProperties?', 'x?']);
    });
  });
});

describe('android/models: catch-all map field', () => {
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
      { name: 'connection_type', type: str, required: false },
      catchAll({ kind: 'model', name: 'VaultKey' }),
    ],
  };
  const render = (models: Model[], name: string): string => {
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });
    return files.find((f) => f.path.endsWith(`/models/${name}.kt`))!.content;
  };

  it('gives a map-only model a serializer that reads and writes the map as the object itself', () => {
    const kt = render([vaultKey, keyMap], 'VaultKeyMetadataResponse');
    expect(kt).toBe(
      [
        'package com.workos.android.models',
        '',
        'import kotlinx.serialization.KSerializer',
        'import kotlinx.serialization.Serializable',
        'import kotlinx.serialization.descriptors.SerialDescriptor',
        'import kotlinx.serialization.descriptors.buildClassSerialDescriptor',
        'import kotlinx.serialization.encoding.Decoder',
        'import kotlinx.serialization.encoding.Encoder',
        'import kotlinx.serialization.serializer',
        '',
        '/** The keys found for the key context, keyed by key ID. */',
        '@Serializable(with = VaultKeyMetadataResponse.Serializer::class)',
        'public data class VaultKeyMetadataResponse(',
        '    /** Additional properties not captured by named fields */',
        '    public val additionalProperties: Map<String, VaultKey>? = null,',
        ') {',
        '    internal object Serializer : KSerializer<VaultKeyMetadataResponse> {',
        '        private val entries by lazy {',
        '            serializer<Map<String, VaultKey>>()',
        '        }',
        '',
        '        override val descriptor: SerialDescriptor =',
        '            buildClassSerialDescriptor("com.workos.android.models.VaultKeyMetadataResponse")',
        '',
        '        override fun deserialize(decoder: Decoder): VaultKeyMetadataResponse {',
        '            val map = decoder.decodeSerializableValue(entries)',
        '            return VaultKeyMetadataResponse(additionalProperties = map)',
        '        }',
        '',
        '        override fun serialize(',
        '            encoder: Encoder,',
        '            value: VaultKeyMetadataResponse,',
        '        ) {',
        '            encoder.encodeSerializableValue(entries, value.additionalProperties.orEmpty())',
        '        }',
        '    }',
        '}',
      ].join('\n'),
    );
    // The catch-all is no wire key.
    expect(kt).not.toContain('@SerialName');
  });

  it('keeps the public constructor of a mixed model and splits the object by the named wire keys', () => {
    const kt = render([vaultKey, mixed], 'Mixed');
    // The same properties, names, types and defaults as a plain model.
    expect(kt).toContain(
      [
        '@Serializable(with = Mixed.Serializer::class)',
        'public data class Mixed(',
        '    public val id: String,',
        '    public val connectionType: String? = null,',
        '    /** Additional properties not captured by named fields */',
        '    public val additionalProperties: Map<String, VaultKey>? = null,',
        ') {',
      ].join('\n'),
    );
    // The named fields go through the plugin serializer of a private class,
    // under their wire keys. The serial name is that of the model.
    expect(kt).toContain(
      [
        '    @Serializable',
        '    @SerialName("com.workos.android.models.Mixed")',
        '    private class NamedFields(',
        '        @SerialName("id")',
        '        val id: String,',
        '        @SerialName("connection_type")',
        '        val connectionType: String? = null,',
        '    )',
      ].join('\n'),
    );
    expect(kt).toContain(
      [
        '        private val namedKeys =',
        '            setOf(',
        '                "id",',
        '                "connection_type",',
        '            )',
        '        private val entries by lazy {',
        '            serializer<Map<String, VaultKey>>()',
        '        }',
        '',
        '        override val descriptor: SerialDescriptor = NamedFields.serializer().descriptor',
      ].join('\n'),
    );
    // Read: each key that is not a named key is an entry of the map.
    expect(kt).toContain(
      [
        '            val rest = JsonObject(fields.filterKeys { it !in namedKeys })',
        '            return Mixed(',
        '                id = named.id,',
        '                connectionType = named.connectionType,',
        '                additionalProperties = input.json.decodeFromJsonElement(entries, rest),',
        '            )',
      ].join('\n'),
    );
    // Write: the entries at the top level, after the named fields.
    expect(kt).toContain(
      '            output.encodeJsonElement(JsonObject(fields + rest.filterKeys { it !in namedKeys }))',
    );
    // The catch-all is no wire key, and only stable API is used.
    expect(kt).not.toContain('"additionalProperties"');
    expect(kt).not.toContain('KeepGeneratedSerializer');
    expect(kt).not.toContain('serialName');
    expect(kt).not.toContain('@Suppress');
  });

  it('does not write an entry that has the wire key of a named property, set or null', () => {
    // The serializer writes the named properties and the entries itself. Its
    // `namedKeys` holds the wire key of each named property, required (`id`)
    // and optional (`connection_type`), not the Kotlin name. The write drops
    // each entry with one of those keys. So an entry cannot take the key of a
    // property that has a value, or of one that is null and thus not written.
    const kt = render([vaultKey, mixed], 'Mixed');
    expect(kt).toContain(
      [
        '        private val namedKeys =',
        '            setOf(',
        '                "id",',
        '                "connection_type",',
        '            )',
      ].join('\n'),
    );
    expect(kt).toContain(
      [
        '            val fields = output.json.encodeToJsonElement(NamedFields.serializer(), named).jsonObject',
        '            val rest = output.json.encodeToJsonElement(entries, value.additionalProperties.orEmpty()).jsonObject',
        '            // A named property owns its key. Do not write an entry that has that key.',
        '            output.encodeJsonElement(JsonObject(fields + rest.filterKeys { it !in namedKeys }))',
      ].join('\n'),
    );
  });

  it('suppresses the deprecation warning when the serializer reads a deprecated property', () => {
    // The SDK build fails on a warning (`allWarningsAsErrors`).
    const model: Model = {
      name: 'Legacy',
      fields: [{ name: 'old', type: str, required: false, deprecated: true }, catchAll(str)],
    };
    const kt = render([model], 'Legacy');
    expect(kt).toContain('    @Suppress("DEPRECATION")\n    internal object Serializer : KSerializer<Legacy> {');
    expect(kt).toContain('    @Deprecated("This field is deprecated.")\n    public val old: String? = null,');
  });

  it('leaves a model with no catch-all map as it is', () => {
    const kt = render([vaultKey], 'VaultKey');
    expect(kt).toContain('@Serializable\npublic data class VaultKey(');
    expect(kt).not.toContain('KSerializer');

    // A property the spec names `additionalProperties`, but not a map, is a
    // named field with that wire key.
    const named: Model = { name: 'Named', fields: [{ name: 'additionalProperties', type: str, required: true }] };
    const namedKt = render([named], 'Named');
    expect(namedKt).toContain('    @SerialName("additionalProperties")\n    public val additionalProperties: String,');
    expect(namedKt).not.toContain('KSerializer');
  });

  it('gives the property to a named field that takes the name of the map first', () => {
    const taken: Model = {
      name: 'Taken',
      fields: [{ name: 'additional_properties', type: str, required: true }, catchAll(str)],
    };
    const kt = render([taken], 'Taken');
    expect(kt).toContain('    @SerialName("additional_properties")\n    public val additionalProperties: String,');
    expect(kt).not.toContain('KSerializer');
  });
});
