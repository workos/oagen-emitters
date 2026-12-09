import { describe, expect, it } from 'vitest';
import { planOperation, runSnippetEmitters, type Operation } from '@workos/oagen';
import { generateResources } from '../../src/rust/resources.js';
import { generateTests } from '../../src/rust/tests.js';
import { rustSnippetEmitter } from '../../src/snippets/rust.js';
import { UnionRegistry } from '../../src/rust/type-map.js';
import {
  asGet,
  deleteKeyOp,
  deleteObjectOp,
  deleteResponseCtx,
  deleteResponseSpec,
  deleteSecretOp,
  generatedFile,
  serviceOf,
} from '../shared/delete-response-fixture.js';

/** The resource module, the test file and the snippet that the emitter writes for one operation. */
function generate(op: Operation): { resource: string; test: string; snippet: string } {
  const services = [serviceOf(op)];
  const ctx = deleteResponseCtx(services);
  return {
    resource: generatedFile(generateResources(services, ctx, new UnionRegistry()), 'src/resources/vault.rs'),
    test: generatedFile(generateTests(deleteResponseSpec(services), ctx), 'tests/vault_test.rs'),
    snippet: runSnippetEmitters([rustSnippetEmitter], ctx)[0]!.content,
  };
}

/** One `#[tokio::test]` function of a generated test file. */
function testFn(test: string, name: string): string {
  const start = test.indexOf(`async fn ${name}() {`);
  if (start < 0) throw new Error(`no test ${name}`);
  return test.slice(start, test.indexOf('\n}\n', start) + 3);
}

// The Rust emitter takes the return type from `op.response`, not from the
// plan, so it returned the body of a DELETE operation before oagen#890 too.
// These tests hold that rule.
describe('rust: a DELETE operation that declares a response body', () => {
  it('has its response model in the operation and in the plan', () => {
    expect(deleteKeyOp.response).toEqual({ kind: 'model', name: 'DeleteVaultKeyResponse' });
    expect(planOperation(deleteKeyOp).responseModelName).toBe('DeleteVaultKeyResponse');
  });

  it('returns the response model from the method and from its `_with_options` variant', () => {
    const { resource } = generate(deleteKeyOp);

    expect(resource).toContain(
      '    pub async fn delete_key(&self, id: &str) -> Result<DeleteVaultKeyResponse, Error> {',
    );
    expect(resource).toContain(
      [
        '    pub async fn delete_key_with_options(',
        '        &self,',
        '        id: &str,',
        '        options: Option<&crate::RequestOptions>,',
        '    ) -> Result<DeleteVaultKeyResponse, Error> {',
      ].join('\n'),
    );
    expect(resource).toContain('        let method = http::Method::DELETE;');
    expect(resource).toContain('            .request_with_query_opts(method, &path, &(), options)');
    expect(resource).not.toContain('_empty(');
    expect(resource).not.toContain('Result<(), Error>');
  });

  it('keeps the query parameters of the operation', () => {
    const { resource } = generate(deleteObjectOp);

    expect(resource).toContain('    ) -> Result<DeleteObjectResponse, Error> {');
    expect(resource).toContain('            .request_with_query_opts(method, &path, &params, options)');
  });

  it('serves the fixture of the model with status 200 in the test', () => {
    const { test } = generate(deleteKeyOp);

    const roundTrip = testFn(test, 'vault_delete_key_round_trip');
    expect(roundTrip).toContain('    Mock::given(method("DELETE"))');
    expect(roundTrip).toContain(
      '        .respond_with(ResponseTemplate::new(200).set_body_string(include_str!("fixtures/delete_vault_key_response.json")))',
    );
    expect(roundTrip).toContain('    let _ = client.vault().delete_key("test_id").await;');
  });

  it('writes the method and the round-trip test that a GET with the same model has', () => {
    for (const op of [deleteKeyOp, deleteObjectOp]) {
      const asDelete = generate(op);
      const asGetTwin = generate(asGet(op));
      const roundTrip = `vault_${op.name}_round_trip`;

      expect(asDelete.resource.replaceAll('DELETE', 'GET')).toBe(asGetTwin.resource);
      expect(testFn(asDelete.test, roundTrip).replaceAll('"DELETE"', '"GET"')).toBe(testFn(asGetTwin.test, roundTrip));
    }
  });

  it('binds the result in the snippet, as the snippet of a GET does', () => {
    const { snippet } = generate(deleteKeyOp);

    expect(snippet).toContain('let _result = client.vault().delete_key(');
    expect(snippet).toBe(generate(asGet(deleteKeyOp)).snippet);
  });
});

describe('rust: a DELETE operation that declares no response body', () => {
  it('returns the unit type and reads no body', () => {
    const { resource } = generate(deleteSecretOp);

    expect(resource).toContain('    pub async fn delete_secret(&self, id: &str) -> Result<(), Error> {');
    expect(resource).toContain('    ) -> Result<(), Error> {');
    expect(resource).toContain('        let method = http::Method::DELETE;');
    expect(resource).toContain('            .request_with_query_opts_empty(method, &path, &(), options)');
  });

  it('serves an empty object in the test', () => {
    const roundTrip = testFn(generate(deleteSecretOp).test, 'vault_delete_secret_round_trip');

    expect(roundTrip).toContain('    Mock::given(method("DELETE"))');
    expect(roundTrip).toContain('        .respond_with(ResponseTemplate::new(200).set_body_string("{}"))');
    expect(roundTrip).toContain('    let _ = client.vault().delete_secret("test_id").await;');
  });

  it('binds no result in the snippet', () => {
    const { snippet } = generate(deleteSecretOp);

    expect(snippet).toContain('    client.vault().delete_secret(');
    expect(snippet).not.toContain('let _result');
  });
});
