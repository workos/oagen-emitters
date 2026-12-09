import type { OperationPlan } from '@workos/oagen';

/**
 * Whether the method of a DELETE operation returns nothing.
 *
 * `plan.isDelete` is the HTTP method and no more. Most DELETE operations
 * declare no response body, and their method returns nothing. A DELETE
 * operation that declares a response body (`DELETE /vault/v1/keys/{id}`
 * returns the date on which the key material is destroyed) has the model of
 * that body in `plan.responseModelName`, and its method returns that model,
 * as the method of a GET does.
 *
 * Each emitter asks this question where it had `plan.isDelete` for "no
 * return value, no body to read, 204 in the test". Where an emitter needs the
 * HTTP method itself (where the parameters go, which verb helper to call), it
 * keeps `plan.isDelete`.
 */
export function isDeleteWithoutResponse(plan: Pick<OperationPlan, 'isDelete' | 'isModelResponse'>): boolean {
  return plan.isDelete && !plan.isModelResponse;
}
