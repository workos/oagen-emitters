import { describe, it, expect } from 'vitest';
import { isDeleteWithoutResponse } from '../../src/shared/delete-response.js';

describe('isDeleteWithoutResponse', () => {
  it('is true for a DELETE operation that declares no response model', () => {
    expect(isDeleteWithoutResponse({ isDelete: true, isModelResponse: false })).toBe(true);
  });

  it('is false for a DELETE operation that declares a response model', () => {
    expect(isDeleteWithoutResponse({ isDelete: true, isModelResponse: true })).toBe(false);
  });

  it('is false for an operation of another method', () => {
    expect(isDeleteWithoutResponse({ isDelete: false, isModelResponse: false })).toBe(false);
    expect(isDeleteWithoutResponse({ isDelete: false, isModelResponse: true })).toBe(false);
  });
});
