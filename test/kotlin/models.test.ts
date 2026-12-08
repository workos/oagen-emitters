import { describe, it, expect } from 'vitest';
import * as naming from '../../src/kotlin/naming.js';
import { generateModels } from '../../src/kotlin/models.js';
import { generateEnums } from '../../src/kotlin/enums.js';
import type { EmitterContext, ApiSpec, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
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

describe('kotlin/models', () => {
  it('returns empty for no models', () => {
    generateEnums([], ctx);
    expect(generateModels([], ctx)).toEqual([]);
  });

  it('generates a Kotlin data class with Jackson annotations', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'name', type: { kind: 'primitive', type: 'string' }, required: true },
          {
            name: 'created_at',
            type: { kind: 'primitive', type: 'string', format: 'date-time' },
            required: true,
          },
          {
            name: 'external_id',
            type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } },
            required: false,
          },
        ],
      },
    ];

    generateEnums([], ctx);
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });

    expect(files.length).toBeGreaterThanOrEqual(1);
    const modelFile = files.find((f) => f.path.includes('Organization.kt'))!;
    expect(modelFile).toBeDefined();

    const content = modelFile.content;
    expect(content).toContain('data class Organization');
    expect(content).toContain('@JsonProperty("id")');
    expect(content).not.toContain('@JvmField');
    expect(content).toContain('OffsetDateTime');
    expect(content).toContain('externalId: String?');
  });

  it('skips list wrapper and list metadata models', () => {
    const models: Model[] = [
      {
        name: 'Organization',
        fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
      },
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
      {
        name: 'ListMetadata',
        fields: [
          { name: 'before', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ];

    generateEnums([], ctx);
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });
    const filePaths = files.map((f) => f.path);

    expect(filePaths.some((p) => p.includes('Organization.kt') && !p.includes('List'))).toBe(true);
    expect(filePaths.some((p) => p.includes('OrganizationList.kt'))).toBe(false);
    expect(filePaths.some((p) => p.includes('ListMetadata.kt'))).toBe(false);
  });

  it('scoped run: WorkOSEvent registry omits brand-new out-of-scope events but retains on-disk ones', () => {
    // An event envelope model: id + event(literal) + created_at + data.
    const eventModel = (name: string, wire: string): Model => ({
      name,
      fields: [
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'event', type: { kind: 'literal', value: wire }, required: true },
        { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
        { name: 'data', type: { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } }, required: true },
      ],
    });

    const models: Model[] = [
      eventModel('OrganizationMembershipCreated', 'organization_membership.created'), // in scope
      eventModel('SessionReauthenticated', 'session.reauthenticated'), // brand-new, out of scope, NOT on disk
      eventModel('PipesConnectedAccountConnectionFailed', 'connected_account.connection_failed'), // out of scope, ON disk
    ];
    const spec: ApiSpec = { ...emptySpec, models };

    // Scoped run: only OrganizationMembershipCreated is in scope this run.
    // PipesConnectedAccountConnectionFailed is out of scope but its .kt file is
    // still on disk (recorded in the prior manifest), so it must be retained.
    // SessionReauthenticated is brand new + out of scope ⇒ its file is never
    // emitted ⇒ it must be omitted from the registry.
    const scopedCtx: EmitterContext = {
      ...ctx,
      spec,
      scopedServices: new Set(['OrganizationMembership']),
      scopedModelNames: new Set(['OrganizationMembershipCreated']),
      priorTargetManifestPaths: new Set(['src/main/kotlin/com/workos/models/PipesConnectedAccountConnectionFailed.kt']),
    };

    generateEnums([], scopedCtx);
    const files = generateModels(models, scopedCtx);

    const registry = files.find((f) => f.path.endsWith('WorkOSEvent.kt'));
    expect(registry).toBeDefined();
    const content = registry!.content;

    // In scope ⇒ listed.
    expect(content).toContain('OrganizationMembershipCreated::class');
    // Out of scope but on disk ⇒ retained.
    expect(content).toContain('PipesConnectedAccountConnectionFailed::class');
    // Brand-new + out of scope ⇒ omitted (this was the build break).
    expect(content).not.toContain('SessionReauthenticated::class');

    // The per-model FILE for the out-of-scope events must NOT be emitted.
    expect(files.some((f) => f.path.endsWith('SessionReauthenticated.kt'))).toBe(false);
    expect(files.some((f) => f.path.endsWith('PipesConnectedAccountConnectionFailed.kt'))).toBe(false);
  });

  it('full run: WorkOSEvent registry lists every event model', () => {
    const eventModel = (name: string, wire: string): Model => ({
      name,
      fields: [
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        { name: 'event', type: { kind: 'literal', value: wire }, required: true },
        { name: 'created_at', type: { kind: 'primitive', type: 'string', format: 'date-time' }, required: true },
        { name: 'data', type: { kind: 'map', valueType: { kind: 'primitive', type: 'unknown' } }, required: true },
      ],
    });
    const models: Model[] = [
      eventModel('OrganizationMembershipCreated', 'organization_membership.created'),
      eventModel('SessionReauthenticated', 'session.reauthenticated'),
    ];
    const spec: ApiSpec = { ...emptySpec, models };

    generateEnums([], { ...ctx, spec });
    const files = generateModels(models, { ...ctx, spec });
    const registry = files.find((f) => f.path.endsWith('WorkOSEvent.kt'))!;
    expect(registry.content).toContain('OrganizationMembershipCreated::class');
    expect(registry.content).toContain('SessionReauthenticated::class');
  });

  it('deduplicates structurally identical models preferring shorter names', () => {
    const models: Model[] = [
      {
        name: 'EmailChangeConfirmationUser',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'email', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
      {
        name: 'User',
        fields: [
          { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'email', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ];

    generateEnums([], ctx);
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });

    // User should be the canonical (shorter name) — a data class
    const userFile = files.find((f) => f.path.includes('/User.kt'))!;
    expect(userFile).toBeDefined();
    expect(userFile.content).toContain('data class User');

    // EmailChangeConfirmationUser should be the typealias
    const aliasFile = files.find((f) => f.path.includes('/EmailChangeConfirmationUser.kt'))!;
    expect(aliasFile).toBeDefined();
    expect(aliasFile.content).toContain('typealias EmailChangeConfirmationUser = User');
    expect(aliasFile.content).not.toContain('@file:Suppress');
  });

  it('suppresses ktlint max-line-length on a typealias file whose alias line exceeds 140 chars', () => {
    // oagen 0.32 names inline error bodies `<Op>Error<code>`; two identical
    // ones alias each other on a line ktlint cannot wrap.
    const codeMessage: Model['fields'] = [
      { name: 'code', type: { kind: 'primitive', type: 'string' }, required: true },
      { name: 'message', type: { kind: 'primitive', type: 'string' }, required: true },
    ];
    const long = 'InvalidRequestParametersDataIntegrationsUserManagementUpdateUserDataInstallationError422';
    const short = 'InvalidRequestParametersWebhookEndpointsCreateError422';
    const models: Model[] = [
      { name: long, fields: codeMessage },
      { name: short, fields: codeMessage },
    ];

    generateEnums([], ctx);
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });

    const aliasFile = files.find((f) => f.path.endsWith(`/${long}.kt`))!;
    expect(aliasFile).toBeDefined();
    expect(
      aliasFile.content.startsWith('@file:Suppress("ktlint:standard:max-line-length")\n\npackage com.workos.models\n'),
    ).toBe(true);
    expect(aliasFile.content).toContain(`typealias ${long} = ${short}`);
  });

  it('steps a model named like a Kotlin built-in type to <Name>Model', () => {
    const models: Model[] = [
      { name: 'List', fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }] },
      {
        name: 'Waitlist',
        fields: [{ name: 'lists', type: { kind: 'array', items: { kind: 'model', name: 'List' } }, required: true }],
      },
    ];

    generateEnums([], ctx);
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });

    expect(files.find((f) => f.path.endsWith('/List.kt'))).toBeUndefined();
    const stepped = files.find((f) => f.path.endsWith('/ListModel.kt'))!;
    expect(stepped).toBeDefined();
    expect(stepped.content).toContain('data class ListModel(');
    const waitlist = files.find((f) => f.path.endsWith('/Waitlist.kt'))!;
    expect(waitlist.content).toContain('List<ListModel>');
  });

  it('steps past a schema that already owns the <Name>Model name', () => {
    naming.primeReservedTypeNames({ models: [{ name: 'List' }, { name: 'ListModel' }], enums: [] });
    expect(naming.className('List')).toBe('ListModel2');
    expect(naming.className('ListModel')).toBe('ListModel');
    naming.primeReservedTypeNames({ models: [{ name: 'List' }], enums: [] });
    expect(naming.className('List')).toBe('ListModel');
  });

  it('trims a method against the plain mount name, not the stepped type name', () => {
    expect(naming.trimMountedResourceFromMethod('getList', 'List')).toBe('get');
    expect(naming.trimMountedResourceFromMethod('getListModel', 'List')).toBe('getModel');
  });

  it('derives the @Deprecated message for deprecated fields and enum values', () => {
    const enums = generateEnums(
      [
        {
          name: 'Status',
          values: [{ name: 'old', value: 'old', deprecated: true, description: 'Deprecated. Use `archived` instead.' }],
        },
      ],
      ctx,
    );
    expect(enums.some((f) => f.content.includes('@Deprecated("Deprecated. Use `archived` instead.")'))).toBe(true);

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
    const content = generateModels([model], ctx)[0].content;
    expect(content).toContain('@Deprecated("Deprecated. Use `domain_data` instead.")');
    expect(content).toContain('@Deprecated("This field is deprecated.")');
  });

  describe('constructor order', () => {
    /** The constructor parameters of the data class in `content`, in order; `name?` has a default. */
    const constructorOf = (content: string): string[] =>
      [...content.matchAll(/^ {2}(?:override )?val (\w+): [^=\n]+?( = .+?)?,?$/gm)].map(
        (m) => `${m[1]}${m[2] ? '?' : ''}`,
      );
    const emit = (model: Model, baseline?: EmitterContext['apiSurface']): string[] =>
      constructorOf(generateModels([model], withBaseline(ctx, baseline))[0].content);

    // The schema inserted the optional `x` between `a` and `b`.
    const inserted = stringModel('Token', ['id', 'a?', 'x?', 'b?']);

    it('keeps the schema order without a baseline', () => {
      expect(emit(inserted)).toEqual(['id', 'a?', 'x?', 'b?']);
      expect(emit(stringModel('Token', ['a?', 'id', 'b?']))).toEqual(['id', 'a?', 'b?']);
    });

    it('keeps the shipped position of the catch-all map', () => {
      // The catch-all map is a parameter too. If a new property took its
      // position, a call written for the shipped order would break.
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
      const shipped = constructorSurface('kotlin', 'Token', ['id', 'a?', 'b?', 'additionalProperties?']);
      expect(emit(model, shipped)).toEqual(['id', 'a?', 'b?', 'additionalProperties?', 'x?']);
    });

    it('keeps the schema order when the baseline does not have the class', () => {
      expect(emit(inserted, constructorSurface('kotlin', 'Other', ['id', 'a?', 'b?']))).toEqual([
        'id',
        'a?',
        'x?',
        'b?',
      ]);
    });

    it('keeps the schema order when the baseline has sorted fields only', () => {
      // The Kotlin extractor of oagen 0.42.0 writes the fields of a data class
      // with sorted keys, and no constructor. Sorted keys are not an order.
      const sorted = fieldsSurface('kotlin', 'Token', ['id', 'b?', 'a?'], { sorted: true });
      expect(emit(inserted, sorted)).toEqual(['id', 'a?', 'x?', 'b?']);
    });

    it('puts an optional field that the schema inserted after the baseline parameters', () => {
      expect(emit(inserted, constructorSurface('kotlin', 'Token', ['id', 'a?', 'b?']))).toEqual([
        'id',
        'a?',
        'b?',
        'x?',
      ]);
    });

    it('keeps the constructor that workos-kotlin shipped for ApplicationTokenExchangeFailedData', () => {
      const model = stringModel('ApplicationTokenExchangeFailedData', [
        'grant_type',
        'client_id',
        'issuer',
        'error',
        'unverified_email?',
        'unverified_email_domain?',
        'signature_verified?',
      ]);
      const shipped = constructorSurface('kotlin', 'ApplicationTokenExchangeFailedData', [
        'grantType',
        'clientId',
        'issuer',
        'error',
        'unverifiedEmailDomain?',
        'signatureVerified?',
      ]);
      expect(emit(model)).toEqual([
        'grantType',
        'clientId',
        'issuer',
        'error',
        'unverifiedEmail?',
        'unverifiedEmailDomain?',
        'signatureVerified?',
      ]);
      expect(emit(model, shipped)).toEqual([
        'grantType',
        'clientId',
        'issuer',
        'error',
        'unverifiedEmailDomain?',
        'signatureVerified?',
        'unverifiedEmail?',
      ]);
    });

    it('puts a new required field last, so that an old positional call does not compile', () => {
      const model = stringModel('Token', ['id', 'tenant', 'a?', 'x?']);
      expect(emit(model, constructorSurface('kotlin', 'Token', ['id', 'a?']))).toEqual(['id', 'a?', 'tenant', 'x?']);
    });

    it('keeps the slot of a parameter whose requiredness changed', () => {
      // `id` is optional now and `a` is required now.
      const model = stringModel('Token', ['id?', 'name', 'a']);
      expect(emit(model, constructorSurface('kotlin', 'Token', ['id', 'name', 'a?']))).toEqual(['id?', 'name', 'a']);
    });

    it('keeps the slot of a property after a rename that changes letter case only', () => {
      const model = stringModel('Token', ['id', 'sso_url?', 'a?']);
      expect(emit(model, constructorSurface('kotlin', 'Token', ['id', 'a?', 'ssoURL?']))).toEqual([
        'id',
        'a?',
        'ssoUrl?',
      ]);
    });

    it('matches a property whose name is a Kotlin keyword', () => {
      // The emitter writes the property as `object` -> `objectType`, and a
      // keyword as a name in backticks. The baseline has the bare name.
      const model = stringModel('Token', ['id', 'in?', 'a?']);
      const content = generateModels(
        [model],
        withBaseline(ctx, constructorSurface('kotlin', 'Token', ['id', 'a?', 'in?'])),
      )[0].content;
      expect(content.indexOf('val a:')).toBeLessThan(content.indexOf('val `in`:'));
    });
  });
});

describe('kotlin/models: catch-all map field', () => {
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
    fields: [{ name: 'id', type: str, required: true }, { name: 'label', type: str, required: false }, catchAll(str)],
  };
  const render = (models: Model[], name: string): string => {
    generateEnums([], ctx);
    const files = generateModels(models, { ...ctx, spec: { ...emptySpec, models } });
    return files.find((f) => f.path.endsWith(`/models/${name}.kt`))!.content;
  };

  it('reads and writes the map of a map-only model at the top level, with the same member name and type', () => {
    const kt = render([vaultKey, keyMap], 'VaultKeyMetadataResponse');
    expect(kt).toBe(
      [
        'package com.workos.models',
        '',
        'import com.fasterxml.jackson.annotation.JsonAnyGetter',
        'import com.fasterxml.jackson.annotation.JsonAnySetter',
        'import com.fasterxml.jackson.annotation.JsonIgnoreProperties',
        '',
        '/** The keys found for the key context, keyed by key ID. */',
        '@JsonIgnoreProperties("additionalProperties")',
        'data class VaultKeyMetadataResponse(',
        '  /** Additional properties not captured by named fields */',
        '  @param:JsonAnySetter',
        '  @get:JsonAnyGetter',
        '  val additionalProperties: Map<String, VaultKey>? = null',
        ')',
        '',
      ].join('\n'),
    );
    // The catch-all is no wire key, and a model that is only the map has no
    // `@JsonProperty` to import (ktlint refuses an unused import).
    expect(kt).not.toContain('JsonProperty');
  });

  it('keeps the named fields of a mixed model as they are, with the map after them', () => {
    const kt = render([mixed], 'Mixed');
    expect(kt).toContain('import com.fasterxml.jackson.annotation.JsonProperty\n');
    expect(kt).toContain(
      [
        '@JsonIgnoreProperties("additionalProperties")',
        'data class Mixed(',
        '  /** The id. */',
        '  @JsonProperty("id")',
        '  val id: String,',
        '',
        '  /** The label. */',
        '  @JsonProperty("label")',
        '  val label: String? = null,',
        '',
        '  /** Additional properties not captured by named fields */',
        '  @param:JsonAnySetter',
        '  @get:JsonAnyGetter',
        '  @get:JsonIgnoreProperties("id", "label")',
        '  val additionalProperties: Map<String, String>? = null',
        ')',
      ].join('\n'),
    );
    expect(kt).not.toContain('@JsonProperty("additionalProperties")');
  });

  it('does not write an entry that has the wire key of a named property, set or null', () => {
    // `@JsonAnyGetter` gives Jackson the full map. An entry with the JSON
    // name of a named property gives that key two times, also for a null
    // property: the mapper of the SDK writes nulls. `@JsonIgnoreProperties`
    // on the getter makes Jackson ignore the entries with those keys. The
    // list has the wire key of each named property, required (`id`) and
    // optional (`label`), not the Kotlin name.
    const model: Model = {
      name: 'Renamed',
      fields: [
        { name: 'id', type: str, required: true },
        { name: 'connection_type', type: str, required: false },
        catchAll(str),
      ],
    };
    const kt = render([model], 'Renamed');
    expect(kt).toContain(
      [
        '  @param:JsonAnySetter',
        '  @get:JsonAnyGetter',
        '  @get:JsonIgnoreProperties("id", "connection_type")',
        '  val additionalProperties: Map<String, String>? = null',
      ].join('\n'),
    );
    // The class annotation is for the read of one key. It stays as it is.
    expect(kt).toContain('@JsonIgnoreProperties("additionalProperties")\ndata class Renamed(');
  });

  it('writes one key on each line when the keys do not fit in the ktlint line limit', () => {
    const names = [
      'organization_membership_id',
      'directory_synchronization_state',
      'authentication_factor_identifier',
      'verification_challenge_expires',
      'external_identity_provider_id',
    ];
    const model: Model = {
      name: 'Wide',
      fields: [...names.map((name) => ({ name, type: str, required: false })), catchAll(str)],
    };
    const kt = render([model], 'Wide');
    expect(kt).toContain(
      [
        '  @get:JsonAnyGetter',
        '  @get:JsonIgnoreProperties(',
        '    "organization_membership_id",',
        '    "directory_synchronization_state",',
        '    "authentication_factor_identifier",',
        '    "verification_challenge_expires",',
        '    "external_identity_provider_id"',
        '  )',
        '  val additionalProperties: Map<String, String>? = null',
      ].join('\n'),
    );
    for (const line of kt.split('\n')) expect(line.length).toBeLessThanOrEqual(140);
  });

  it('leaves a model with no catch-all map as it is', () => {
    const kt = render([vaultKey], 'VaultKey');
    expect(kt).not.toContain('JsonAny');
    expect(kt).not.toContain('JsonIgnoreProperties');

    // A property the spec names `additionalProperties`, but not a map, is a
    // named field with that wire key.
    const named: Model = { name: 'Named', fields: [{ name: 'additionalProperties', type: str, required: true }] };
    const namedKt = render([named], 'Named');
    expect(namedKt).toContain('  @JsonProperty("additionalProperties")\n  val additionalProperties: String');
    expect(namedKt).not.toContain('JsonAny');
  });

  it('gives the property to a named field that takes the name of the map first', () => {
    // `additional_properties` is a named field with the property name of the
    // map. The class keeps the first field of each name, so it has no map.
    const taken: Model = {
      name: 'Taken',
      fields: [{ name: 'additional_properties', type: str, required: true }, catchAll(str)],
    };
    const kt = render([taken], 'Taken');
    expect(kt).toContain('  @JsonProperty("additional_properties")\n  val additionalProperties: String');
    expect(kt).not.toContain('JsonAny');
    expect(kt).not.toContain('JsonIgnoreProperties');
  });
});
