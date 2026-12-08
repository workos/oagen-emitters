import { describe, expect, it } from 'vitest';
import type { EmitterContext } from '@workos/oagen';
import {
  baselineConstructorParams,
  preserveConstructorOrder,
  type BaselineConstructorParam,
} from '../../src/shared/baseline-constructor.js';
import { constructorSurface, fieldsSurface } from './constructor-baseline-fixture.js';

type Field = { name: string; optional: boolean };

const field = (spec: string): Field => ({ name: spec.replace(/\?$/, ''), optional: spec.endsWith('?') });
const fields = (...specs: string[]): Field[] => specs.map(field);
const baseline = (...specs: string[]): BaselineConstructorParam[] => specs.map(field);

const anyOrder = { name: (f: Field) => f.name, hasDefault: (f: Field) => f.optional, defaultsLast: false };
const defaultsLast = { ...anyOrder, defaultsLast: true };

/** The result as `name`, `name?` (has a default) or `name!` (declared without its default). */
function shape(result: { fields: Field[]; withoutDefault: Set<Field> }): string[] {
  return result.fields.map((f) => `${f.name}${result.withoutDefault.has(f) ? '!' : f.optional ? '?' : ''}`);
}

const ctxWith = (apiSurface: EmitterContext['apiSurface']): EmitterContext =>
  ({ namespace: 'workos', namespacePascal: 'WorkOS', apiSurface }) as EmitterContext;

describe('baselineConstructorParams', () => {
  it('has no result without a surface or without the type', () => {
    expect(baselineConstructorParams(ctxWith(undefined), 'Token')).toBeUndefined();
    expect(baselineConstructorParams(ctxWith(constructorSurface('kotlin', 'Other', ['id'])), 'Token')).toBeUndefined();
  });

  it('reads the parameters in declaration order from constructorParams', () => {
    const ctx = ctxWith(constructorSurface('kotlin', 'Token', ['grantType', 'clientId', 'issuer?', 'audience?']));
    expect(baselineConstructorParams(ctx, 'Token')).toEqual(baseline('grantType', 'clientId', 'issuer?', 'audience?'));
  });

  it('finds the type after a rename that changes letter case only', () => {
    const ctx = ctxWith(constructorSurface('kotlin', 'SSOToken', ['id']));
    expect(baselineConstructorParams(ctx, 'SsoToken')).toEqual(baseline('id'));
  });

  it('does not read sorted fields as a constructor', () => {
    // The Kotlin, Python and Swift extractors of oagen 0.42.0 sort `fields`.
    // That order is not the order of the constructor.
    const ctx = ctxWith(fieldsSurface('kotlin', 'Token', ['grantType', 'clientId'], { sorted: true }));
    expect(baselineConstructorParams(ctx, 'Token')).toBeUndefined();
  });

  it('reads fields as the constructor only for a language that asks for it', () => {
    const ctx = ctxWith(fieldsSurface('php', 'Token', ['grantType', 'clientId', 'issuer?'], { sorted: false }));
    expect(baselineConstructorParams(ctx, 'Token', { fieldsAreParameters: true })).toEqual(
      baseline('grantType', 'clientId', 'issuer?'),
    );
  });

  it('does not read fields as the constructor when some fields are not its parameters', () => {
    const bodyProperty = fieldsSurface('php', 'Token', ['id'], { sorted: false, fieldOptionalityUnknown: true });
    expect(baselineConstructorParams(ctxWith(bodyProperty), 'Token', { fieldsAreParameters: true })).toBeUndefined();
    const subclass = fieldsSurface('php', 'Token', ['id'], { sorted: false, extends: ['BaseToken'] });
    expect(baselineConstructorParams(ctxWith(subclass), 'Token', { fieldsAreParameters: true })).toBeUndefined();
  });
});

describe('preserveConstructorOrder', () => {
  it.each([anyOrder, defaultsLast])('returns the fields untouched without a baseline', (options) => {
    const input = fields('a', 'b', 'x?', 'x?');
    for (const none of [undefined, [], baseline('other')]) {
      const result = preserveConstructorOrder(input, none, options);
      expect(result.fields).toEqual(input);
      expect(result.pinned).toBe(false);
      expect(result.withoutDefault.size).toBe(0);
    }
  });

  it.each([anyOrder, defaultsLast])('puts a new optional field after the baseline fields', (options) => {
    // The schema inserted `x` between `a` and `b`.
    const result = preserveConstructorOrder(fields('x?', 'a?', 'b?'), baseline('a?', 'b?'), options);
    expect(shape(result)).toEqual(['a?', 'b?', 'x?']);
    expect(result.pinned).toBe(true);
  });

  it.each([anyOrder, defaultsLast])('keeps the baseline order when the schema order changed', (options) => {
    const result = preserveConstructorOrder(fields('b', 'a', 'd?', 'c?'), baseline('a', 'b', 'c?', 'd?'), options);
    expect(shape(result)).toEqual(['a', 'b', 'c?', 'd?']);
  });

  it.each([anyOrder, defaultsLast])('moves the later fields up when a baseline field is gone', (options) => {
    const result = preserveConstructorOrder(fields('a', 'c?', 'x?'), baseline('a', 'b', 'c?'), options);
    expect(shape(result)).toEqual(['a', 'c?', 'x?']);
  });

  it.each([anyOrder, defaultsLast])('keeps a slot across a rename that changes letter case only', (options) => {
    const result = preserveConstructorOrder(fields('ssoURL?', 'id?'), baseline('id?', 'ssoUrl?'), options);
    expect(shape(result)).toEqual(['id?', 'ssoURL?']);
  });

  it.each([anyOrder, defaultsLast])('keeps the first of two fields with one name', (options) => {
    const first = { name: 'x', optional: true };
    const second = { name: 'x', optional: true };
    const result = preserveConstructorOrder([first, field('a?'), second], baseline('a?'), options);
    expect(result.fields).toEqual([field('a?'), first]);
    expect(result.fields[1]).toBe(first);
  });

  describe('when a parameter without a default can follow one with a default', () => {
    it('puts a new required field last, after the baseline fields with a default', () => {
      const result = preserveConstructorOrder(fields('a', 'n', 'b?', 'x?'), baseline('a', 'b?'), anyOrder);
      expect(shape(result)).toEqual(['a', 'b?', 'n', 'x?']);
    });

    it('keeps the slot of a field whose requiredness changed', () => {
      // `a` is optional now and `c` is required now.
      const result = preserveConstructorOrder(fields('b', 'c', 'a?'), baseline('a', 'b', 'c?'), anyOrder);
      expect(shape(result)).toEqual(['a?', 'b', 'c']);
      expect(result.withoutDefault.size).toBe(0);
    });
  });

  describe('when each parameter with a default must come last', () => {
    it('keeps a relaxed field in its slot, without a default, while a required field follows it', () => {
      // `a` was required and is optional now. `b` is still required.
      const result = preserveConstructorOrder(fields('b', 'a?', 'c?'), baseline('a', 'b', 'c?'), defaultsLast);
      expect(shape(result)).toEqual(['a!', 'b', 'c?']);
    });

    it('gives a relaxed field its default when no required field follows it', () => {
      const result = preserveConstructorOrder(fields('a', 'b?', 'c?'), baseline('a', 'b', 'c?'), defaultsLast);
      expect(shape(result)).toEqual(['a', 'b?', 'c?']);
    });

    it('puts a new required field at the end of the required group', () => {
      const result = preserveConstructorOrder(fields('n', 'a', 'b?', 'x?'), baseline('a', 'b?'), defaultsLast);
      expect(shape(result)).toEqual(['a', 'n', 'b?', 'x?']);
    });

    it('moves a field that became required to the required group', () => {
      const result = preserveConstructorOrder(fields('a', 'c', 'b?'), baseline('a', 'b?', 'c?'), defaultsLast);
      expect(shape(result)).toEqual(['a', 'c', 'b?']);
    });
  });
});
