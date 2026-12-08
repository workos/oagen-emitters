import type { Operation } from '@workos/oagen';

/**
 * The name of the query parameter that pages in the opposite direction of the
 * pagination cursor of `op`: `before` for an `after` cursor, `after` for a
 * `before` cursor. The result is null when the operation has no cursor
 * pagination, or has no optional query parameter with that name.
 *
 * The two cursors are alternative windows, not filters. The reverse cursor of
 * the caller applies to the first page only. A follow-up page that sends it
 * together with the new cursor asks the API for two different windows.
 */
export function reverseCursorParam(op: Operation): string | null {
  if (op.pagination?.strategy !== 'cursor') return null;
  const cursor = op.pagination.param;
  const reverse = cursor === 'after' ? 'before' : cursor === 'before' ? 'after' : null;
  if (!reverse) return null;
  return op.queryParams.some((p) => p.name === reverse && !p.required) ? reverse : null;
}
