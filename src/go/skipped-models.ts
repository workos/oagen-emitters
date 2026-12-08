import type { EmitterContext, Model, Service, TypeRef } from '@workos/oagen';
import { walkTypeRef } from '@workos/oagen';
import { declaredParams } from '../shared/resolved-ops.js';
import {
  isListWrapperModel,
  isListMetadataModel,
  collectNonPaginatedResponseModelNames,
  collectReferencedListMetadataModels,
} from '../shared/model-utils.js';

/**
 * Collect names of models that are referenced **only** as a named request body
 * model on an operation, with no other consumers (response types, pagination
 * item types, error types, or fields on other models).
 *
 * The Go emitter synthesizes a `{Service}{Method}Params` struct from those
 * request bodies (see `resources.ts:392`), and the method signature uses the
 * synthesized struct — never the named model. So emitting the named model in
 * `models.go` would leave callers with a duplicate, unused struct (the bug
 * surfaced in workos-go#544 with `CreateUserAPIKey` /
 * `UserManagementCreateAPIKeyParams`).
 *
 * Models in this set are skipped during model emission. Callers parameterize
 * the API surface through `*Params` exclusively, which is the sole consumer
 * of the spec's named request body schema.
 */
function collectRequestBodyOnlyModelNames(services: Service[], models: Model[]): Set<string> {
  const requestBodyNames = new Set<string>();
  const otherReferences = new Set<string>();

  const collect = (ref: TypeRef | undefined, into: Set<string>): void => {
    if (!ref) return;
    walkTypeRef(ref, {
      model: (r) => into.add(r.name),
    });
  };

  for (const service of services) {
    for (const op of service.operations) {
      if (op.requestBody?.kind === 'model') {
        requestBodyNames.add(op.requestBody.name);
      }
      collect(op.response, otherReferences);
      if (op.pagination) collect(op.pagination.itemType, otherReferences);
      for (const p of declaredParams(op)) {
        collect(p.type, otherReferences);
      }
      if (op.successResponses) {
        for (const sr of op.successResponses) collect(sr.type, otherReferences);
      }
      for (const err of op.errors) {
        if (err.type) collect(err.type, otherReferences);
      }
    }
  }

  // Field references — a request body model that's also a field type elsewhere
  // is a reusable schema (e.g. consumed by webhook event data), so we keep it.
  for (const model of models) {
    for (const field of model.fields) {
      collect(field.type, otherReferences);
    }
  }

  const result = new Set<string>();
  for (const name of requestBodyNames) {
    if (!otherReferences.has(name)) result.add(name);
  }
  return result;
}

/**
 * Names of the models that `models.go` never declares. `generateModels` skips
 * them, and every other file that names a model type must ask the same
 * question, or it refers to a type that does not exist (a union wrapper arm
 * that points at a skipped list envelope, for example).
 *
 * - A list envelope, unless a non-paginated operation returns it by name
 *   (e.g. `VersionListResponse` for `GET /vault/v1/kv/{id}/versions`): the
 *   pagination iterator replaces it.
 * - A `ListMetadata`-shape model, unless a surviving envelope has a field of
 *   that type.
 * - A model that only a request body uses: the `*Params` struct replaces it.
 */
export function skippedModelNames(models: Model[], ctx: EmitterContext): Set<string> {
  const requestBodyOnly = collectRequestBodyOnlyModelNames(ctx.spec.services, models);
  const nonPaginatedRefs = collectNonPaginatedResponseModelNames(ctx.spec.services);
  const listMetadataNeeded = collectReferencedListMetadataModels(models, nonPaginatedRefs);

  const skipped = new Set<string>();
  for (const model of models) {
    const listWrapper = isListWrapperModel(model) && !nonPaginatedRefs.has(model.name);
    const listMetadata = isListMetadataModel(model) && !listMetadataNeeded.has(model.name);
    if (listWrapper || listMetadata || requestBodyOnly.has(model.name)) skipped.add(model.name);
  }
  return skipped;
}
