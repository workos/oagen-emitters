import { describe, it, expect } from 'vitest';
import type { Model } from '@workos/oagen';
import { generateModels } from '../../src/elixir/models.js';
import { makeSpec, makeCtx, makeOp } from './helpers.js';

const organization: Model = {
  name: 'Organization',
  description: 'An organization.',
  fields: [
    { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
    {
      name: 'name',
      type: { kind: 'primitive', type: 'string' },
      required: true,
    },
    {
      name: 'domains',
      type: {
        kind: 'array',
        items: { kind: 'model', name: 'OrganizationDomain' },
      },
      required: true,
    },
    {
      name: 'state',
      type: { kind: 'enum', name: 'OrganizationState' },
      required: false,
    },
    {
      name: 'external_id',
      type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } },
      required: false,
    },
    {
      name: 'metadata',
      type: { kind: 'map', valueType: { kind: 'primitive', type: 'string' } },
      required: false,
    },
    {
      name: 'employee_count',
      type: { kind: 'primitive', type: 'integer' },
      required: false,
    },
  ],
};

const organizationDomain: Model = {
  name: 'OrganizationDomain',
  fields: [
    {
      name: 'domain',
      type: { kind: 'primitive', type: 'string' },
      required: true,
    },
  ],
};

function generate(models: Model[]) {
  const spec = makeSpec({
    models,
    enums: [
      {
        name: 'OrganizationState',
        values: [
          { name: 'ACTIVE', value: 'active' },
          { name: 'INACTIVE', value: 'inactive' },
        ],
      },
    ],
  });
  return generateModels(models, makeCtx(spec));
}

describe('elixir/models', () => {
  it('returns empty for no models', () => {
    expect(generateModels([], makeCtx(makeSpec()))).toEqual([]);
  });

  it('writes one snake_case file per model under lib/{namespace}/', () => {
    const files = generate([organization, organizationDomain]);
    expect(files.map((f) => f.path)).toEqual(['lib/acme/organization.ex', 'lib/acme/organization_domain.ex']);
  });

  it('threads the namespace into the module name', () => {
    const [file] = generate([organization, organizationDomain]);
    expect(file.content).toContain('defmodule Acme.Organization do');
    expect(file.content).not.toContain('WorkOS');
  });

  it('names the emitted module in the fallback moduledoc, not the raw IR name', () => {
    // Acronym fixes and URN stripping rename the module, so the raw IR schema
    // name would name a symbol the SDK never defines.
    const model: Model = {
      name: 'MfaTotpSessionAuthenticateRequest',
      fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
    };
    const [file] = generate([model]);
    expect(file.content).toContain('defmodule Acme.MFATotpSessionAuthenticateRequest do');
    expect(file.content).toContain('MFATotpSessionAuthenticateRequest model.');
    expect(file.content).not.toContain('MfaTotpSessionAuthenticateRequest model.');
  });

  it('prefers the spec description over the module-name fallback', () => {
    const model: Model = {
      name: 'CorsOriginResponse',
      description: 'A CORS origin.',
      fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
    };
    const [file] = generate([model]);
    expect(file.content).toContain('A CORS origin.');
    expect(file.content).not.toContain('model.');
  });

  it('lists deprecated fields in a moduledoc section', () => {
    const model: Model = {
      name: 'Widget',
      fields: [
        { name: 'id', type: { kind: 'primitive', type: 'string' }, required: true },
        {
          name: 'actors',
          type: { kind: 'primitive', type: 'string' },
          required: false,
          deprecated: true,
          description: 'Deprecated. Use `actor_names` instead.',
        },
      ],
    };
    const [file] = generate([model]);
    expect(file.content).toContain('## Deprecated fields');
    expect(file.content).toContain('* `:actors` — Deprecated. Use `actor_names` instead.');
    expect(file.content).not.toContain('* `:id`');
  });

  it('orders required fields before optional ones in defstruct and @type t', () => {
    const [file] = generate([organization, organizationDomain]);
    const structIdx = file.content.indexOf(':domains');
    const optionalIdx = file.content.indexOf(':state');
    expect(structIdx).toBeGreaterThan(-1);
    expect(optionalIdx).toBeGreaterThan(structIdx);
  });

  it('maps types to Elixir typespecs, adding | nil for optional fields', () => {
    const [file] = generate([organization, organizationDomain]);
    expect(file.content).toContain('id: String.t()');
    expect(file.content).toContain('domains: [Acme.OrganizationDomain.t()]');
    expect(file.content).toContain('state: Acme.OrganizationState.t() | nil');
    expect(file.content).toContain('external_id: String.t() | nil');
    expect(file.content).toContain('metadata: %{optional(String.t()) => String.t()} | nil');
    expect(file.content).toContain('employee_count: integer() | nil');
  });

  it('casts nested models, enums, and arrays in from_map/1', () => {
    const [file] = generate([organization, organizationDomain]);
    expect(file.content).toContain('domains: Acme.Cast.list(map["domains"], &Acme.OrganizationDomain.from_map/1)');
    expect(file.content).toContain('state: Acme.Cast.enum(map["state"], &Acme.OrganizationState.cast/1)');
    expect(file.content).toContain('id: map["id"]');
  });

  it('dumps nested models and enums in to_map/1 and drops nils', () => {
    const [file] = generate([organization, organizationDomain]);
    expect(file.content).toContain('Acme.Cast.drop_nils(%{');
    expect(file.content).toContain('"state" => Acme.Cast.enum(struct.state, &Acme.OrganizationState.dump/1)');
    expect(file.content).toContain('"id" => struct.id');
  });

  it('dispatches discriminated unions through Cast.discriminated', () => {
    const eventModel: Model = {
      name: 'Event',
      fields: [
        {
          name: 'data',
          type: {
            kind: 'union',
            variants: [
              { kind: 'model', name: 'Organization' },
              { kind: 'model', name: 'OrganizationDomain' },
            ],
            discriminator: {
              property: 'object',
              mapping: {
                organization: 'Organization',
                organization_domain: 'OrganizationDomain',
              },
            },
          },
          required: true,
        },
      ],
    };
    const files = generate([eventModel, organization, organizationDomain]);
    const event = files.find((f) => f.path.endsWith('event.ex'))!;
    expect(event.content).toContain(
      'Acme.Cast.discriminated(map["data"], "object", %{"organization" => &Acme.Organization.from_map/1, "organization_domain" => &Acme.OrganizationDomain.from_map/1})',
    );
  });

  it('dumps the struct of each variant of a discriminated union', () => {
    const variants: Model['fields'][number]['type'] = {
      kind: 'union',
      variants: [
        { kind: 'model', name: 'Organization' },
        { kind: 'model', name: 'OrganizationDomain' },
      ],
      discriminator: {
        property: 'object',
        // Two values name one model: the dump has one clause for that model.
        mapping: { organization: 'Organization', org: 'Organization', organization_domain: 'OrganizationDomain' },
      },
    };
    const eventModel: Model = {
      name: 'Event',
      fields: [
        { name: 'data', type: variants, required: true },
        { name: 'history', type: { kind: 'array', items: variants }, required: false },
      ],
    };
    const files = generate([eventModel, organization, organizationDomain]);
    const event = files.find((f) => f.path.endsWith('event.ex'))!;
    const dumpFun = [
      'fn',
      '%Acme.Organization{} = variant -> Acme.Organization.to_map(variant)',
      '%Acme.OrganizationDomain{} = variant -> Acme.OrganizationDomain.to_map(variant)',
      'end',
    ].join('\n');
    expect(event.content).toContain(`"data" => Acme.Cast.dump_struct(struct.data, ${dumpFun})`);
    expect(event.content).toContain(
      `"history" => Acme.Cast.list(struct.history, fn item -> Acme.Cast.dump_struct(item, ${dumpFun}) end)`,
    );
  });

  it('dumps a discriminated union of one model with the to_map/1 of that model', () => {
    const eventModel: Model = {
      name: 'Event',
      fields: [
        {
          name: 'data',
          type: {
            kind: 'union',
            variants: [{ kind: 'model', name: 'Organization' }],
            // `NoSuchModel` has no module, so the cast and the dump do not name it.
            discriminator: { property: 'object', mapping: { organization: 'Organization', other: 'NoSuchModel' } },
          },
          required: true,
        },
      ],
    };
    const files = generate([eventModel, organization, organizationDomain]);
    const event = files.find((f) => f.path.endsWith('event.ex'))!;
    expect(event.content).toContain('"data" => Acme.Cast.dump_struct(struct.data, &Acme.Organization.to_map/1)');
    expect(event.content).not.toContain('NoSuchModel');
  });

  it('dumps a union that has no discriminator as it is', () => {
    const eventModel: Model = {
      name: 'Event',
      fields: [
        {
          name: 'data',
          type: {
            kind: 'union',
            variants: [
              { kind: 'model', name: 'Organization' },
              { kind: 'primitive', type: 'string' },
            ],
          },
          required: true,
        },
      ],
    };
    const files = generate([eventModel, organization, organizationDomain]);
    const event = files.find((f) => f.path.endsWith('event.ex'))!;
    expect(event.content).toContain('data: map["data"]');
    expect(event.content).toContain('"data" => struct.data');
  });

  it('escapes wire names and discriminator strings embedded in Elixir literals', () => {
    const oddModel: Model = {
      name: 'Odd',
      fields: [
        { name: 'we"ird', type: { kind: 'primitive', type: 'string' }, required: true },
        {
          name: 'payload',
          type: {
            kind: 'union',
            variants: [{ kind: 'model', name: 'Organization' }],
            discriminator: {
              property: 'ob#{ject}',
              mapping: { 'organization#{x}': 'Organization' },
            },
          },
          required: true,
        },
      ],
    };
    const files = generate([oddModel, organization]);
    const odd = files.find((f) => f.path.endsWith('odd.ex'))!;
    // Unescaped, `#{...}` would compile as interpolation and a bare quote would
    // terminate the literal early.
    expect(odd.content).toContain('map["we\\"ird"]');
    expect(odd.content).toContain('"we\\"ird" => struct.we_ird');
    expect(odd.content).toContain('"ob\\#{ject}"');
    expect(odd.content).toContain('"organization\\#{x}" => &Acme.Organization.from_map/1');
  });

  it('handles models with no fields', () => {
    const files = generate([{ name: 'EmptyThing', fields: [] }]);
    expect(files[0].content).toContain('defstruct []');
    expect(files[0].content).toContain('def from_map(map) when is_map(map), do: %__MODULE__{}');
  });

  it('deduplicates fields that snake_case to the same struct key', () => {
    const files = generate([
      {
        name: 'Dupe',
        fields: [
          { name: 'created_at', type: { kind: 'primitive', type: 'string' }, required: true },
          { name: 'createdAt', type: { kind: 'primitive', type: 'string' }, required: true },
        ],
      },
    ]);
    const structKeys = files[0].content.match(/:created_at/g);
    expect(structKeys).toHaveLength(1);
    expect(files[0].content).toContain('created_at: map["created_at"]');
    expect(files[0].content).not.toContain('map["createdAt"]');
    expect(files[0].content).not.toContain('"createdAt" =>');
  });

  it('keeps a reserved word as the name of a struct field', () => {
    // `:after`, `after: value` and `struct.after` are valid Elixir. A guard
    // that writes `after_` gives the field a name that is not the wire name.
    const files = generate([
      {
        name: 'Cursors',
        fields: [
          { name: 'before', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'after', type: { kind: 'primitive', type: 'string' }, required: false },
          { name: 'use', type: { kind: 'primitive', type: 'string' }, required: false },
        ],
      },
    ]);
    const content = files[0].content;
    expect(content).toContain('    :after,');
    expect(content).toContain('after: String.t() | nil');
    expect(content).toContain('after: map["after"]');
    expect(content).toContain('"after" => struct.after');
    expect(content).toContain('use: map["use"]');
    expect(content).toContain('"use" => struct.use');
    expect(content).not.toContain('after_');
    expect(content).not.toContain('use_');
  });

  it('escapes doc terminators in descriptions', () => {
    const files = generate([
      {
        name: 'Weird',
        description: 'Contains """ and #{interpolation} markers.',
        fields: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
    ]);
    expect(files[0].content).toContain('\\"\\"\\"');
    expect(files[0].content).toContain('\\#{interpolation}');
  });

  it('renders a complete model module', () => {
    const files = generate([organizationDomain]);
    expect(files[0].content).toMatchInlineSnapshot(`
      "defmodule Acme.OrganizationDomain do
        @moduledoc """
        OrganizationDomain model.
        """

        defstruct [
          :domain
        ]

        @type t :: %__MODULE__{
                domain: String.t()
              }

        @doc false
        @spec from_map(map()) :: t()
        def from_map(map) when is_map(map) do
          %__MODULE__{
            domain: map["domain"]
          }
        end

        @doc false
        @spec to_map(t()) :: map()
        def to_map(%__MODULE__{} = struct) do
          Acme.Cast.drop_nils(%{
            "domain" => struct.domain
          })
        end
      end"
    `);
  });

  describe('list scaffolding', () => {
    const listMetadata: Model = {
      name: 'ListMetadata',
      fields: [
        { name: 'before', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: false },
        { name: 'after', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: false },
      ],
    };

    const organizationList: Model = {
      name: 'OrganizationList',
      fields: [
        { name: 'object', type: { kind: 'literal', value: 'list' }, required: true },
        {
          name: 'data',
          type: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
          required: true,
        },
        { name: 'list_metadata', type: { kind: 'model', name: 'ListMetadata' }, required: true },
      ],
    };

    const paginatedListOp = makeOp({
      name: 'listOrganizations',
      response: { kind: 'model', name: 'OrganizationList' },
      pagination: {
        strategy: 'cursor',
        param: 'after',
        dataPath: 'data',
        itemType: { kind: 'model', name: 'OrganizationList' },
      },
    });

    it('does not emit list envelopes or their ListMetadata — Page replaces them', () => {
      const ctx = makeCtx(
        makeSpec({
          models: [organization, organizationList, listMetadata],
          services: [{ name: 'Organizations', operations: [paginatedListOp] }],
        }),
      );

      expect(generateModels(ctx.spec.models, ctx).map((f) => f.path)).toEqual(['lib/acme/organization.ex']);
    });

    it('sweeps one-cursor metadata models too, whose only referent was the envelope', () => {
      const cursorOnlyMetadata: Model = {
        name: 'EventListListMetadata',
        fields: [
          { name: 'after', type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } }, required: false },
        ],
      };
      const eventList: Model = {
        name: 'EventList',
        fields: [
          {
            name: 'data',
            type: { kind: 'array', items: { kind: 'model', name: 'Organization' } },
            required: true,
          },
          { name: 'list_metadata', type: { kind: 'model', name: 'EventListListMetadata' }, required: true },
        ],
      };

      const ctx = makeCtx(
        makeSpec({
          models: [organization, eventList, cursorOnlyMetadata],
          services: [
            {
              name: 'Organizations',
              operations: [
                makeOp({
                  name: 'listEvents',
                  response: { kind: 'model', name: 'EventList' },
                  pagination: {
                    strategy: 'cursor',
                    param: 'after',
                    dataPath: 'data',
                    itemType: { kind: 'model', name: 'EventList' },
                  },
                }),
              ],
            },
          ],
        }),
      );

      expect(generateModels(ctx.spec.models, ctx).map((f) => f.path)).toEqual(['lib/acme/organization.ex']);
    });

    it('still emits an envelope returned by a non-paginated operation, and its ListMetadata', () => {
      // e.g. GET /vault/v1/kv/{id}/versions — a list-shaped response with no
      // pagination params, so the resource code references the envelope by name.
      const ctx = makeCtx(
        makeSpec({
          models: [organization, organizationList, listMetadata],
          services: [
            {
              name: 'Organizations',
              operations: [
                makeOp({
                  name: 'listOrganizationVersions',
                  path: '/organizations/versions',
                  response: { kind: 'model', name: 'OrganizationList' },
                }),
              ],
            },
          ],
        }),
      );

      expect(generateModels(ctx.spec.models, ctx).map((f) => f.path)).toEqual([
        'lib/acme/organization.ex',
        'lib/acme/organization_list.ex',
        'lib/acme/list_metadata.ex',
      ]);
    });
  });
});
