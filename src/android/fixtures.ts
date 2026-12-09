import type { Model, TypeRef, Enum } from '@workos/oagen';
import { propertyName } from './naming.js';
import { modelCatchAll } from './models.js';
import { conformExample, type ExampleConformer } from '../shared/fixture-examples.js';
import { catchAllField, catchAllFixtureKey, typeRefersToModel } from '../shared/model-utils.js';

/**
 * JSON fixture generation for the generated Kotlin test suites. Fixtures are
 * embedded as Kotlin string literals rather than `resources/` files, so no Gradle
 * test-resource wiring is needed.
 *
 * Fixtures must decode into the emitted data classes, so callers pass the SAME
 * model set the model generator used (enriched + union-flattened).
 */

/** Prefix mapping for generating realistic ID fixture values. */
const ID_PREFIXES: Record<string, string> = {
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
 * `ancestors` holds the models that have a fixture in progress around this
 * one. Only the catch-all entry reads it (see below).
 */
export function generateModelFixture(
  model: Model,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
  depth = 0,
  ancestors: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const fixture: Record<string, unknown> = {};
  const inProgress = new Set([...ancestors, model.name]);
  const conformer: ExampleConformer = {
    modelMap,
    buildModel: (nested) => generateModelFixture(nested, modelMap, enumMap, depth + 1, inProgress),
  };

  // Dedup by the Kotlin property name to mirror the emitted data class
  // (flattened discriminated unions can repeat fields).
  const catchAll = modelCatchAll(model);
  const seenProps = new Set<string>();
  for (const field of model.fields) {
    const prop = propertyName(field.domainName ?? field.name);
    if (seenProps.has(prop)) continue;
    seenProps.add(prop);
    // The catch-all map is not a wire key. Write its one sample entry at the
    // top level, as the API does, under a key that no named field claims.
    // Write no entry when the value type leads back to a model in progress:
    // the depth limit ends such a chain with `{}`, and `{}` does not hold the
    // required fields of the model. The SDK cannot decode such a fixture.
    if (field === catchAll && field.type.kind === 'map') {
      if (!typeRefersToModel(field.type.valueType, inProgress)) {
        fixture[catchAllFixtureKey(model)!] = generateFieldValue(
          field.type.valueType,
          'value',
          model.name,
          modelMap,
          enumMap,
          depth,
          inProgress,
        );
      }
      continue;
    }
    fixture[field.name] =
      field.example !== undefined
        ? conformExample(field.type, field.example, conformer)
        : generateFieldValue(field.type, field.name, model.name, modelMap, enumMap, depth, inProgress);
  }

  if (model.discriminator) {
    const first = Object.entries(model.discriminator.mapping)[0];
    if (first) {
      const [firstValue, variantName] = first;
      fixture[model.discriminator.property] = firstValue;
      const variantModel = modelMap.get(variantName);
      if (variantModel) {
        const variantCatchAll = catchAllField(variantModel);
        for (const field of variantModel.fields) {
          // The catch-all map of a variant is not a wire key.
          if (field === variantCatchAll) continue;
          if (!(field.name in fixture)) {
            fixture[field.name] =
              field.example !== undefined
                ? conformExample(field.type, field.example, conformer)
                : generateFieldValue(field.type, field.name, model.name, modelMap, enumMap, depth, inProgress);
          }
        }
      }
    }
  }

  return fixture;
}

function generateFieldValue(
  ref: TypeRef,
  fName: string,
  modelName: string,
  modelMap: Map<string, Model>,
  enumMap: Map<string, Enum>,
  depth: number,
  ancestors: ReadonlySet<string>,
): unknown {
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
      // Bound recursion so self-referential models terminate.
      const nested = modelMap.get(ref.name);
      if (nested && depth < 4) return generateModelFixture(nested, modelMap, enumMap, depth + 1, ancestors);
      return {};
    }
    case 'array': {
      if (ref.items.kind === 'enum') {
        const e = enumMap.get(ref.items.name);
        if (e && e.values.length > 0) return e.values.map((v) => v.value);
      }
      return [generateFieldValue(ref.items, fName, modelName, modelMap, enumMap, depth, ancestors)];
    }
    case 'nullable':
      return generateFieldValue(ref.inner, fName, modelName, modelMap, enumMap, depth, ancestors);
    case 'union':
      if (ref.variants.length > 0) {
        return generateFieldValue(ref.variants[0], fName, modelName, modelMap, enumMap, depth, ancestors);
      }
      return null;
    case 'map':
      return { key: generateFieldValue(ref.valueType, 'value', modelName, modelMap, enumMap, depth, ancestors) };
  }
}

function generatePrimitiveValue(type: string, format: string | undefined, name: string, modelName: string): unknown {
  switch (type) {
    case 'string':
      if (format === 'date-time') return '2023-01-01T00:00:00.000Z';
      if (format === 'date') return '2023-01-01';
      if (format === 'uuid') return '00000000-0000-0000-0000-000000000000';
      if (format === 'byte' || format === 'binary') return 'dGVzdA==';
      if (name === 'id') return `${ID_PREFIXES[modelName] ?? ''}01234`;
      if (name.includes('id')) return `${name}_01234`;
      if (name.includes('email')) return 'test@example.com';
      if (name.includes('url') || name.includes('uri')) return 'https://example.com';
      if (name.includes('name')) return 'Test';
      return `test_${name}`;
    case 'integer':
      return 1;
    case 'number':
      return 1.5;
    case 'boolean':
      return true;
    case 'unknown':
      return {};
    default:
      return null;
  }
}
