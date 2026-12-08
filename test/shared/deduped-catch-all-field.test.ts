import { describe, it, expect } from 'vitest';
import type { Field, TypeRef } from '@workos/oagen';
import { catchAllField, dedupedCatchAllField } from '../../src/shared/model-utils.js';

const str: TypeRef = { kind: 'primitive', type: 'string' };
// The field oagen pushes last for a component's `additionalProperties` keyword.
const keyword: Field = {
  name: 'additionalProperties',
  type: { kind: 'map', valueType: str },
  required: false,
  description: 'Additional properties not captured by named fields',
};
const name: Field = { name: 'name', type: str, required: true };
const camel = (field: Field): string => field.name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

describe('dedupedCatchAllField', () => {
  it('is the catch-all field when no earlier field takes its member name', () => {
    expect(dedupedCatchAllField({ fields: [keyword] }, camel)).toBe(keyword);
    expect(dedupedCatchAllField({ fields: [name, keyword] }, camel)).toBe(keyword);
  });

  it('is undefined for a model with no catch-all field', () => {
    expect(dedupedCatchAllField({ fields: [name] }, camel)).toBeUndefined();
  });

  it('is undefined when a real property takes the member name first', () => {
    // A spec can declare a property named `additional_properties` beside the keyword.
    const real: Field = { name: 'additional_properties', type: { kind: 'map', valueType: str }, required: true };
    const fields = [name, real, keyword];
    expect(catchAllField({ fields })).toBe(keyword);
    expect(dedupedCatchAllField({ fields }, camel)).toBeUndefined();
    // An emitter that tells the two names apart keeps both.
    expect(dedupedCatchAllField({ fields }, (field) => field.name)).toBe(keyword);
  });
});
