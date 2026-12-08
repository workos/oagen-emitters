import { describe, expect, it } from 'vitest';
import type { Model, Operation } from '@workos/oagen';
import {
  CATCH_ALL_FIELD_DESCRIPTION,
  catchAllField,
  catchAllFixtureKey,
  collectReferencedListMetadataModels,
  isListMetadataModel,
  isListWrapperModel,
  isPaginatedBareArray,
  typeRefersToModel,
} from '../../src/shared/model-utils.js';

const listMetadataModel: Model = {
  name: 'ListMetadata',
  fields: [
    {
      name: 'before',
      type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } },
      required: false,
    },
    {
      name: 'after',
      type: { kind: 'nullable', inner: { kind: 'primitive', type: 'string' } },
      required: false,
    },
  ],
};

describe('isListMetadataModel', () => {
  it('matches a two-field nullable-string before/after shape', () => {
    expect(isListMetadataModel(listMetadataModel)).toBe(true);
  });
});

describe('collectReferencedListMetadataModels', () => {
  it('returns nothing when no surviving wrapper references the model', () => {
    // A paginated list wrapper that the SDK pagination machinery unwraps —
    // not in `nonPaginatedRefs`, so it counts as skipped.
    const paginatedWrapper: Model = {
      name: 'OrgList',
      fields: [
        { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'Org' } }, required: true },
        { name: 'list_metadata', type: { kind: 'model', name: 'ListMetadata' }, required: true },
      ],
    };
    const result = collectReferencedListMetadataModels([listMetadataModel, paginatedWrapper], new Set());
    expect(result.size).toBe(0);
  });

  it('flags the ListMetadata model when a non-paginated wrapper still references it', () => {
    // `VersionListResponse` is shaped like a list envelope but the operation
    // has no pagination params, so it survives the wrapper skip — and its
    // `list_metadata` field needs the `ListMetadata` interface on disk.
    const versionWrapper: Model = {
      name: 'VersionListResponse',
      fields: [
        { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'Version' } }, required: true },
        { name: 'list_metadata', type: { kind: 'model', name: 'ListMetadata' }, required: true },
      ],
    };
    const result = collectReferencedListMetadataModels(
      [listMetadataModel, versionWrapper],
      new Set(['VersionListResponse']),
    );
    expect(result.has('ListMetadata')).toBe(true);
  });

  it('flags the ListMetadata model when a non-wrapper IR model references it directly', () => {
    // Defensive: should anything else point at a `ListMetadata`-shape model
    // as a regular field, we still need the file.
    const customModel: Model = {
      name: 'Custom',
      fields: [{ name: 'meta', type: { kind: 'model', name: 'ListMetadata' }, required: true }],
    };
    const result = collectReferencedListMetadataModels([listMetadataModel, customModel], new Set());
    expect(result.has('ListMetadata')).toBe(true);
  });

  it('returns an empty set when no ListMetadata-shape model exists in the IR', () => {
    const regular: Model = {
      name: 'Foo',
      fields: [{ name: 'bar', type: { kind: 'primitive', type: 'string' }, required: true }],
    };
    const result = collectReferencedListMetadataModels([regular], new Set());
    expect(result.size).toBe(0);
  });
});

describe('isListWrapperModel + isListMetadataModel — sanity', () => {
  it('does not classify a wrapper as a metadata model', () => {
    const wrapper: Model = {
      name: 'OrgList',
      fields: [
        { name: 'data', type: { kind: 'array', items: { kind: 'model', name: 'Org' } }, required: true },
        { name: 'list_metadata', type: { kind: 'model', name: 'ListMetadata' }, required: true },
      ],
    };
    expect(isListWrapperModel(wrapper)).toBe(true);
    expect(isListMetadataModel(wrapper)).toBe(false);
  });
});

describe('isPaginatedBareArray', () => {
  const base: Operation = {
    name: 'list',
    httpMethod: 'GET',
    path: '/things',
    parameters: [],
    response: { kind: 'array', items: { kind: 'model', name: 'Thing' } },
  } as unknown as Operation;
  const pagination = { strategy: 'cursor', param: 'after', dataPath: 'data' } as unknown as Operation['pagination'];

  it('is true for a paginated op whose IR response is a bare array', () => {
    expect(isPaginatedBareArray({ ...base, pagination })).toBe(true);
  });

  it('is false for a non-paginated bare array', () => {
    expect(isPaginatedBareArray(base)).toBe(false);
  });

  it('is false for a paginated op whose response is a model', () => {
    expect(isPaginatedBareArray({ ...base, pagination, response: { kind: 'model', name: 'ThingList' } })).toBe(false);
  });
});

describe('catchAllFixtureKey', () => {
  const str = { kind: 'primitive', type: 'string' } as const;
  const catchAll: Model['fields'][number] = {
    name: 'additionalProperties',
    type: { kind: 'map', valueType: str },
    required: false,
    description: 'Additional properties not captured by named fields',
  };
  const named = (name: string): Model['fields'][number] => ({ name, type: str, required: true });

  it('is `key` when no named field claims it', () => {
    expect(catchAllFixtureKey({ fields: [catchAll] })).toBe('key');
    expect(catchAllFixtureKey({ fields: [named('id'), catchAll] })).toBe('key');
  });

  it('moves to the next free key when a named field claims the earlier ones', () => {
    expect(catchAllFixtureKey({ fields: [named('key'), catchAll] })).toBe('extra_key');
    expect(catchAllFixtureKey({ fields: [named('key'), named('extra_key'), catchAll] })).toBe('extra_key_2');
    expect(catchAllFixtureKey({ fields: [named('key'), named('extra_key'), named('extra_key_2'), catchAll] })).toBe(
      'extra_key_3',
    );
  });

  it('is undefined for a model with no catch-all map', () => {
    expect(catchAllFixtureKey({ fields: [named('id')] })).toBeUndefined();
    // A property the spec names `additionalProperties`, but not a map, is a named field.
    const model = { fields: [named('additionalProperties')] };
    expect(catchAllField(model)).toBeUndefined();
    expect(catchAllFixtureKey(model)).toBeUndefined();
  });
});

describe('catchAllField', () => {
  const str = { kind: 'primitive', type: 'string' } as const;
  const map = { kind: 'map', valueType: str } as const;
  const id: Model['fields'][number] = { name: 'id', type: str, required: true };
  // The field that the parser makes from the `additionalProperties` keyword.
  const keyword: Model['fields'][number] = {
    name: 'additionalProperties',
    type: map,
    required: false,
    description: CATCH_ALL_FIELD_DESCRIPTION,
  };
  // A property that the document itself names `additionalProperties`. Its
  // wire key is `additionalProperties`, as the key of each other property.
  const declared = (description?: string): Model['fields'][number] => ({
    name: 'additionalProperties',
    type: map,
    required: false,
    ...(description !== undefined && { description }),
  });

  it('is the field of the keyword', () => {
    expect(catchAllField({ fields: [id, keyword] })).toBe(keyword);
    expect(catchAllField({ fields: [keyword] })).toBe(keyword);
  });

  it('is not a declared map property with that name', () => {
    expect(catchAllField({ fields: [id, declared()] })).toBeUndefined();
    expect(catchAllField({ fields: [id, declared('Labels of the region.')] })).toBeUndefined();
    expect(catchAllFixtureKey({ fields: [id, declared()] })).toBeUndefined();
  });

  it('is the field of the keyword when the model also declares the property', () => {
    const property = declared('Labels of the region.');
    expect(catchAllField({ fields: [id, property, keyword] })).toBe(keyword);
  });
});

describe('typeRefersToModel', () => {
  const names = new Set(['Tree']);
  const tree = { kind: 'model', name: 'Tree' } as const;
  const leaf = { kind: 'model', name: 'Leaf' } as const;

  it('finds the model in an array, a map, a nullable and a union', () => {
    expect(typeRefersToModel(tree, names)).toBe(true);
    expect(typeRefersToModel({ kind: 'array', items: tree }, names)).toBe(true);
    expect(typeRefersToModel({ kind: 'map', valueType: { kind: 'nullable', inner: tree } }, names)).toBe(true);
    expect(typeRefersToModel({ kind: 'union', variants: [leaf, tree] }, names)).toBe(true);
  });

  it('is false for a type that names no model of the set', () => {
    expect(typeRefersToModel(leaf, names)).toBe(false);
    expect(typeRefersToModel({ kind: 'array', items: leaf }, names)).toBe(false);
    expect(typeRefersToModel({ kind: 'primitive', type: 'string' }, names)).toBe(false);
  });
});
