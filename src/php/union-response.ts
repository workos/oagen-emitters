import type { Operation } from '@workos/oagen';
import { className } from './naming.js';
import { isDispatchedUnion, unionDispatchExpr, type DispatchedUnion } from './models.js';
import { nullableTypeHint } from './type-map.js';
import { discriminatedBaseName } from '../shared/discriminated-base.js';

/** The response of an operation that the method decodes by a discriminator. */
export interface UnionResponse {
  /** The union of the response, or of each item when the response is an array. */
  union: DispatchedUnion;
  /** True when the response is an array of the union. */
  isArray: boolean;
  /**
   * True when the spec lets the value of the union be `null`: the response, or
   * each item when the response is an array.
   */
  nullable: boolean;
  /**
   * The models that the method can return: the model of each entry of the
   * mapping, then the base of a union that replaces a lossy discriminated base.
   */
  modelNames: string[];
}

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
  const value = response.kind === 'array' ? response.items : response;
  const nullable = value.kind === 'nullable';
  const union = value.kind === 'nullable' ? value.inner : value;
  if (!isDispatchedUnion(union)) return undefined;
  const base = discriminatedBaseName(union);
  const modelNames = [...new Set([...Object.values(union.discriminator.mapping), ...(base ? [base] : [])])];
  return { union, isArray, nullable, modelNames };
}

/** The PHP return type of the method. A response that can be `null` has `null` in its type. */
export function unionResponseType(response: UnionResponse, namespace: string): string {
  if (response.isArray) return 'array';
  const type = response.modelNames.map((name) => `\\${namespace}\\Resource\\${className(name)}`).join('|');
  return response.nullable ? nullableTypeHint(type) : type;
}

/**
 * The PHP statement that decodes `$response` and returns the result.
 *
 * A value that can be `null` stays `null`, and does not go to the `match` of
 * the union. The `match` reads a `null` as a discriminator value that the
 * mapping does not have. Its default arm then calls `fromArray(null)`, and
 * `fromArray` takes an array. `HttpClient::request` returns `?array`. An item
 * of an array response has the guard of an item of an array field
 * (`decodeElements` in `models.ts`).
 */
export function unionResponseReturn(response: UnionResponse): string {
  const read = (accessor: string): string => {
    const dispatch = unionDispatchExpr(response.union, accessor);
    return response.nullable ? `${accessor} !== null ? ${dispatch} : null` : dispatch;
  };
  const decoded = response.isArray ? `array_map(fn ($item) => ${read('$item')}, $response)` : read('$response');
  return `        return ${decoded};`;
}
