import { describe, expect, it } from 'vitest';
import type { Operation, Parameter } from '@workos/oagen';
import { reverseCursorParam } from '../../src/shared/pagination.js';

function queryParam(name: string, required = false): Parameter {
  return { name, type: { kind: 'primitive', type: 'string' }, required };
}

function listOp(overrides: Partial<Operation> = {}): Operation {
  return {
    name: 'listOrganizations',
    httpMethod: 'get',
    path: '/organizations',
    pathParams: [],
    queryParams: [queryParam('before'), queryParam('after'), queryParam('limit')],
    headerParams: [],
    requestBody: undefined,
    response: { kind: 'model', name: 'OrganizationList' },
    errors: [],
    injectIdempotencyKey: false,
    pagination: {
      strategy: 'cursor',
      param: 'after',
      dataPath: 'data',
      itemType: { kind: 'model', name: 'Organization' },
    },
    ...overrides,
  };
}

describe('reverseCursorParam', () => {
  it('returns before for an after cursor', () => {
    expect(reverseCursorParam(listOp())).toBe('before');
  });

  it('returns after for a before cursor', () => {
    const op = listOp();
    expect(reverseCursorParam({ ...op, pagination: { ...op.pagination!, param: 'before' } })).toBe('after');
  });

  it('returns null when the operation has no pagination', () => {
    expect(reverseCursorParam(listOp({ pagination: undefined }))).toBeNull();
  });

  it('returns null when the operation has no reverse cursor parameter', () => {
    expect(reverseCursorParam(listOp({ queryParams: [queryParam('after'), queryParam('limit')] }))).toBeNull();
  });

  it('returns null when the parameter with the reverse name is required', () => {
    // A required parameter is not a cursor: each request must send it.
    expect(reverseCursorParam(listOp({ queryParams: [queryParam('before', true), queryParam('after')] }))).toBeNull();
  });

  it('ignores a path parameter with the reverse name', () => {
    const op = listOp({
      path: '/organizations/{before}',
      pathParams: [queryParam('before', true)],
      queryParams: [queryParam('after')],
    });
    expect(reverseCursorParam(op)).toBeNull();
  });

  it('returns null for a cursor parameter with a different name', () => {
    const op = listOp();
    expect(reverseCursorParam({ ...op, pagination: { ...op.pagination!, param: 'page_token' } })).toBeNull();
  });
});
