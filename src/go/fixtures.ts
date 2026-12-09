import type { Model, TypeRef, Enum, EmitterContext } from '@workos/oagen';
import { fileName, domainFieldName } from './naming.js';
import { isListMetadataModel, isListWrapperModel } from './models.js';
import {
  collectNonPaginatedResponseModelNames,
  collectReferencedListMetadataModels,
  unwrapListModel,
  catchAllFixtureKey,
  isCatchAllField,
} from '../shared/model-utils.js';
import { isModelInScope } from '../shared/resolved-ops.js';
import { fixtureArm, responseUnion } from './unions.js';
import { conformExample } from '../shared/fixture-examples.js';

/**
 * Prefix mapping for generating realistic ID fixture values.
 */
export const ID_PREFIXES: Record<string, string> = {
  Connection: 'conn_',
  Organization: 'org_',
  OrganizationMembership: 'om_',
  User: 'user_',
  Directory: 'directory_',
  DirectoryGroup: 'dir_grp_',
  DirectoryUser: 'dir_usr_',
  Invitation: 'inv_',
  Session: 'session_',
  AuthenticationFactor: 'auth_factor_',
  EmailVerification: 'email_verification_',
  MagicAuth: 'magic_auth_',
  PasswordReset: 'password_reset_',
};

/**
 * Generate JSON fixture files for test data.
 *
 * Minimal-scoped-generation gate (byte-for-byte untouched siblings): each
 * fixture is a standalone per-model JSON file under `testdata/` with no
 * barrel/index — a test reads it by path via `os.ReadFile`. Under a scoped
 * (`--services X`) run we therefore emit a fixture ONLY for a SELECTED model
 * (reachable from service X), gating on {@link isModelInScope}. Out-of-scope
 * services' fixtures are never (re)written and stay BYTE-FOR-BYTE identical on
 * disk. This is deliberately SELECTED-only, NOT the SURFACE `fileExistsAfterRun`
 * gate: re-emitting an already-on-disk out-of-scope fixture would rewrite a file
 * outside the requested scope (and drift it if that model's shape changed
 * upstream), whereas a barrel entry needs the surface so its declaration stays
 * valid — a standalone fixture has no such dependent. Full runs
 * (`ctx.scopedModelNames` unset) emit everything. `ctx` is optional so unit
 * tests that assert raw content can call it for a full run.
 */
export function generateFixtures(
  spec: { models: Model[]; enums: Enum[]; services: any[] },
  ctx?: EmitterContext,
): {
  files: { path: string; content: string }[];
  pathRewrites: Map<string, string>;
} {
  if (spec.models.length === 0) return { files: [], pathRewrites: new Map() };

  const modelMap = new Map(spec.models.map((m) => [m.name, m]));
  const enumMap = new Map(spec.enums.map((e) => [e.name, e]));
  const files: { path: string; content: string }[] = [];

  const nonPaginatedRefs = collectNonPaginatedResponseModelNames(spec.services);
  const listMetadataNeeded = collectReferencedListMetadataModels(spec.models, nonPaginatedRefs);

  // Scoped run: emit only the SELECTED models' fixtures. Full run (no ctx / no
  // scoping): every fixture is in scope.
  const fixtureInScope = (modelName: string): boolean => !ctx || isModelInScope(modelName, ctx);

  for (const model of spec.models) {
    if (isListMetadataModel(model) && !listMetadataNeeded.has(model.name)) continue;
    if (isListWrapperModel(model) && !nonPaginatedRefs.has(model.name)) continue;

    const path = `testdata/${fileName(model.name)}.json`;
    if (!fixtureInScope(model.name)) continue;

    const fixture = model.fields.length === 0 ? {} : generateModelFixture(model, modelMap, enumMap);

    files.push({
      path,
      content: JSON.stringify(fixture, null, 2),
    });
  }

  // Generate list fixtures for paginated responses. Multiple operations may
  // share the same item model (e.g. several role-assignment list endpoints all
  // returning UserRoleAssignmentList) — emit each fixture path once so the
  // content-dedup pass below doesn't see N copies of the same path and drop
  // the file entirely.
  const seenListPaths = new Set<string>();
  for (const service of spec.services) {
    for (const op of service.operations) {
      if (op.pagination) {
        const itemName = pageItemFixtureModel(op.pagination.itemType);
        let itemModel = itemName ? modelMap.get(itemName) : null;
        if (itemModel) {
          const unwrapped = unwrapListModel(itemModel, modelMap);
          if (unwrapped) itemModel = unwrapped;
          if (itemModel.fields.length === 0) continue;
          const path = `testdata/list_${fileName(itemModel.name)}.json`;
          if (seenListPaths.has(path)) continue;
          seenListPaths.add(path);
          // Scoped run: emit a list fixture only when its item model is SELECTED.
          // Keyed on the item model so an out-of-scope paginated endpoint doesn't
          // add a new file (and doesn't rewrite an on-disk out-of-scope one).
          if (!fixtureInScope(itemModel.name)) continue;
          const fixture = generateModelFixture(itemModel, modelMap, enumMap);
          const listFixture = {
            data: [fixture],
            list_metadata: {
              before: null,
              after: null,
            },
          };
          files.push({
            path,
            content: JSON.stringify(listFixture, null, 2),
          });
        }
      }
    }
  }

  // Deduplicate fixtures with identical content.
  // When multiple fixtures have the same content, emit one shared file and
  // rewrite the others as references to the shared path.
  const contentGroups = new Map<string, string[]>();
  for (const f of files) {
    if (!contentGroups.has(f.content)) contentGroups.set(f.content, []);
    contentGroups.get(f.content)!.push(f.path);
  }

  const pathRewrites = new Map<string, string>();
  for (const [_content, paths] of contentGroups) {
    if (paths.length < 3) continue; // only dedup when 3+ files are identical
    // Use the shortest path as the canonical shared fixture
    const sorted = [...paths].sort((a, b) => a.length - b.length);
    const canonical = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      pathRewrites.set(sorted[i], canonical);
    }
  }

  // Remove duplicate files (they'll reference the canonical)
  const deduped = files.filter((f) => !pathRewrites.has(f.path));

  return { files: deduped, pathRewrites };
}

/**
 * The name of the model whose fixture is one item of a page of `itemType`, or
 * null when the page has no such model. A page of a lossy discriminated base
 * has the items of a wrapper (see unions.ts): its item fixture is the variant
 * of the arm that a test reads.
 */
export function pageItemFixtureModel(itemType: TypeRef): string | null {
  if (itemType.kind === 'model') return itemType.name;
  const union = responseUnion(itemType);
  return (union && fixtureArm(union)?.modelName) ?? null;
}

export function generateModelFixture(
  model: Model,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
): Record<string, any> {
  // A discriminated union is one variant on the wire, never the merged
  // superset its own `fields` describe (oagen 0.32 folds every variant's
  // fields onto the union model). Build the payload from the first mapped
  // variant alone: a field another variant declares (`metadata`, declared only
  // for `client_credentials`) beside `auth_method: oauth` is dropped by the
  // dispatched variant on the way back out, so the round-trip could never match.
  const variantFixture = discriminatedVariantFixture(model, modelMap, enumMap);
  if (variantFixture) return variantFixture;

  const fixture: Record<string, any> = {};

  const seenFieldNames = new Set<string>();
  const deduplicatedFields = model.fields.filter((f) => {
    // Dedup by the domain Go field name to mirror the struct in models.ts; the
    // fixture key itself (wireName below) still derives from field.name.
    const goName = domainFieldName(f);
    if (seenFieldNames.has(goName)) return false;
    seenFieldNames.add(goName);
    return true;
  });

  for (const field of deduplicatedFields) {
    // The catch-all map names no wire key: its one sample entry sits at the
    // top level, under a key no named field claims, as the API writes it.
    if (isCatchAllField(model, field)) {
      const valueType = (field.type as { valueType: TypeRef }).valueType;
      fixture[catchAllFixtureKey(model)!] = generateFieldValue(valueType, 'value', model.name, modelMap, enumMap);
      continue;
    }
    const wireName = field.name;
    if (field.example !== undefined) {
      fixture[wireName] = conformExample(field.type, field.example, {
        modelMap,
        buildModel: (nested) => generateModelFixture(nested, modelMap, enumMap),
      });
    } else {
      fixture[wireName] = generateFieldValue(field.type, field.name, model.name, modelMap, enumMap);
    }
  }

  // A union whose first variant the IR never materialized: keep the
  // discriminator value so dispatch still has something to read.
  const firstDiscriminatorValue = firstMappedVariant(model)?.[0];
  if (model.discriminator && firstDiscriminatorValue !== undefined) {
    fixture[model.discriminator.property] = firstDiscriminatorValue;
  }

  return fixture;
}

/** The first `[value, variantModelName]` of a discriminated union's mapping, if any. */
function firstMappedVariant(model: Model): [string, string] | undefined {
  const entry = model.discriminator ? Object.entries(model.discriminator.mapping)[0] : undefined;
  return entry as [string, string] | undefined;
}

/**
 * The fixture of a discriminated union, built from its first mapped variant's
 * own fields with the discriminator pinned to that variant's value — or
 * undefined when the model is not a union or the variant has no model.
 */
function discriminatedVariantFixture(
  model: Model,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
): Record<string, any> | undefined {
  if (!model.discriminator) return undefined;
  const entry = firstMappedVariant(model);
  if (!entry) return undefined;
  const [value, variantName] = entry;
  const variantModel = modelMap.get(variantName);
  if (!variantModel || variantModel === model) return undefined;
  const fixture = generateModelFixture(variantModel, modelMap, enumMap);
  fixture[model.discriminator.property] = value;
  return fixture;
}

function generateFieldValue(
  ref: TypeRef,
  fName: string,
  modelName: string,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
): any {
  switch (ref.kind) {
    case 'primitive':
      return generatePrimitiveValue(ref.type, ref.format, fName, modelName);
    case 'literal':
      return ref.value;
    case 'enum': {
      const e = enumMap.get(ref.name);
      return e?.values[0]?.value ?? 'unknown';
    }
    case 'model': {
      const nested = modelMap.get(ref.name);
      if (nested) return generateModelFixture(nested, modelMap, enumMap);
      return {};
    }
    case 'array': {
      if (ref.items.kind === 'enum') {
        const e = enumMap.get(ref.items.name);
        if (e && e.values.length > 0) {
          return e.values.map((v) => v.value);
        }
      }
      const item = generateFieldValue(ref.items, fName, modelName, modelMap, enumMap);
      return [item];
    }
    case 'nullable':
      return generateFieldValue(ref.inner, fName, modelName, modelMap, enumMap);
    case 'union':
      if (ref.variants.length > 0) {
        return generateFieldValue(ref.variants[0], fName, modelName, modelMap, enumMap);
      }
      return null;
    case 'map':
      return {
        key: generateFieldValue(ref.valueType, 'value', modelName, modelMap, enumMap),
      };
  }
}

function generatePrimitiveValue(type: string, format: string | undefined, name: string, modelName: string): any {
  switch (type) {
    case 'string':
      if (format === 'date-time') return '2023-01-01T00:00:00.000Z';
      if (format === 'date') return '2023-01-01';
      if (format === 'uuid') return '00000000-0000-0000-0000-000000000000';
      if (name === 'id') {
        const prefix = ID_PREFIXES[modelName] ?? '';
        return `${prefix}01234`;
      }
      if (name.includes('id')) return `${name}_01234`;
      if (name.includes('email')) return 'test@example.com';
      if (name.includes('url') || name.includes('uri')) return 'https://example.com';
      if (name.includes('name')) return 'Test';
      return `test_${name}`;
    case 'integer':
      return 1;
    case 'number':
      return 1.0;
    case 'boolean':
      return true;
    case 'unknown':
      return {};
    default:
      return null;
  }
}
