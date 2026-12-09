import type { Operation, TypeRef } from '@workos/oagen';
import { className } from './naming.js';
import { isDispatchedUnion, unionDispatchExpr, type DispatchedUnion } from './models.js';
import { discriminatedBaseName } from '../shared/discriminated-base.js';

/** The response of an operation that the method decodes by a discriminator. */
export interface UnionResponse {
  /** The union of the response, or of each item when the response is an array. */
  union: DispatchedUnion;
  /** True when the response is an array of the union. */
  isArray: boolean;
  /**
   * The models that the method can return: the model of each entry of the
   * mapping, then the base of a union that replaces a lossy discriminated base.
   */
  modelNames: string[];
}

const bare = (ref: TypeRef): TypeRef => (ref.kind === 'nullable' ? ref.inner : ref);

/**
 * The dispatched union that the response of `op` is, or `undefined`. Without
 * this, the method decodes each response with `fromArray` of the first variant
 * (`plan.responseModelName`), which drops the fields of each other variant.
 */
export function unionResponse(op: Operation): UnionResponse | undefined {
  // An array response is an array at the top level: the method and its test
  // read `op.response.kind` in the same way for an array of models.
  const response = op.response;
  const isArray = response.kind === 'array';
  const union = bare(response.kind === 'array' ? response.items : response);
  if (!isDispatchedUnion(union)) return undefined;
  const base = discriminatedBaseName(union);
  const modelNames = [...new Set([...Object.values(union.discriminator.mapping), ...(base ? [base] : [])])];
  return { union, isArray, modelNames };
}

/** The PHP return type of the method. */
export function unionResponseType(response: UnionResponse, namespace: string): string {
  if (response.isArray) return 'array';
  return response.modelNames.map((name) => `\\${namespace}\\Resource\\${className(name)}`).join('|');
}

/** The PHP statement that decodes `$response` and returns the result. */
export function unionResponseReturn(response: UnionResponse): string {
  const decoded = response.isArray
    ? `array_map(fn ($item) => ${unionDispatchExpr(response.union, '$item')}, $response)`
    : unionDispatchExpr(response.union, '$response');
  return `        return ${decoded};`;
}
