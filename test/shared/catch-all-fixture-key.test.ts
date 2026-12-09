import { describe, expect, it } from 'vitest';
import type { Model, TypeRef } from '@workos/oagen';
import { catchAllField, catchAllFixtureKey } from '../../src/shared/model-utils.js';

const str: TypeRef = { kind: 'primitive', type: 'string' };
const named = (name: string): Model['fields'][number] => ({ name, type: str, required: false });
const catchAll: Model['fields'][number] = {
  name: 'additionalProperties',
  type: { kind: 'map', valueType: str },
  required: false,
  description: 'Additional properties not captured by named fields',
};

describe('catchAllFixtureKey', () => {
  it('is undefined for a model with no catch-all map', () => {
    expect(catchAllFixtureKey({ fields: [named('id')] })).toBeUndefined();
    // A property the document names `additionalProperties` is a named field unless it is a map.
    expect(catchAllFixtureKey({ fields: [named('additionalProperties')] })).toBeUndefined();
  });

  it('is `key` when no named field claims it', () => {
    expect(catchAllFixtureKey({ fields: [catchAll] })).toBe('key');
    expect(catchAllFixtureKey({ fields: [named('id'), catchAll] })).toBe('key');
  });

  it('moves to the first `extra_key` name that no named field claims', () => {
    expect(catchAllFixtureKey({ fields: [named('key'), catchAll] })).toBe('extra_key');
    expect(catchAllFixtureKey({ fields: [named('key'), named('extra_key'), catchAll] })).toBe('extra_key_2');
    expect(catchAllFixtureKey({ fields: [named('key'), named('extra_key'), named('extra_key_2'), catchAll] })).toBe(
      'extra_key_3',
    );
  });

  it('never returns the key of the catch-all field itself as a named key', () => {
    const model = { fields: [named('key'), catchAll] };
    expect(catchAllField(model)).toBe(catchAll);
    expect(catchAllFixtureKey(model)).not.toBe('additionalProperties');
  });
});
