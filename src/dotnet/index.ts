import { csLiteral, escapeXml, primeReservedTypeNames } from './naming.js';
import type {
  Emitter,
  EmitterContext,
  FormatCommand,
  GeneratedFile,
  ApiSpec,
  Model,
  Enum,
  Service,
} from '@workos/oagen';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { discriminatedFamily, generateModels, primeModelAliases, type DiscriminatorContext } from './models.js';
import { enrichModelsFromSpec, getSyntheticEnums } from '../shared/model-utils.js';
import { generateEnums, primeEnumAliases } from './enums.js';
import { generateResources } from './resources.js';
import { generateClient } from './client.js';
import { generateTests } from './tests.js';
import { buildOperationsMap } from './manifest.js';
import { generateWrapperOptionsClasses } from './wrappers.js';
import {
  groupByMount,
  isModelInScope,
  fileExistsAfterRun,
  collectErrorOnlyModelNames,
} from '../shared/resolved-ops.js';
import { AUTOGEN_NOTICE } from '../shared/file-header.js';
import {
  findLossyDiscriminatedBases,
  type DiscriminatedBaseUnion,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';
import { discriminatedUnions, resolveModelName } from './type-map.js';
import { fixtureFileName, modelClassName } from './naming.js';

/**
 * Fix the namespace for C#. The CLI passes `--namespace workos` and copies it
 * to namespacePascal as given ("workos"). An older CLI gave "Workos". C# needs
 * "WorkOS" (preserving the brand casing) in the two cases.
 */
function fixNamespace(ctx: EmitterContext): EmitterContext {
  if (ctx.namespace === 'workos' || ctx.namespacePascal === 'Workos') {
    return { ...ctx, namespacePascal: 'WorkOS' };
  }
  return ctx;
}

/** Ensure every generated file's content ends with a trailing newline. */
function ensureTrailingNewlines(files: GeneratedFile[]): GeneratedFile[] {
  for (const f of files) {
    if (f.content && !f.content.endsWith('\n')) {
      f.content += '\n';
    }
  }
  return files;
}

/** Prefix for source files so they land under the .csproj directory. */
const SRC_PREFIX = 'src/WorkOS.net/';
/** Prefix for test files so they land under the test project directory. */
const TEST_PREFIX = 'test/WorkOSTests/';

/** Prefix generated source file paths to match the .NET project layout. */
function prefixSourcePaths(files: GeneratedFile[]): GeneratedFile[] {
  for (const f of files) {
    f.path = `${SRC_PREFIX}${f.path}`;
  }
  return files;
}

/** Prefix generated test/fixture paths to match the .NET test project layout. */
function prefixTestPaths(files: GeneratedFile[]): GeneratedFile[] {
  for (const f of files) {
    f.path = `${TEST_PREFIX}${f.path}`;
  }
  return files;
}

/**
 * Scoped-run gate for a discriminated-union variant referenced by a generated
 * converter (the event-registry / polymorphic dispatch aggregate). A converter
 * may only name a variant whose per-model `Entities/<Class>.cs` file will exist
 * on disk after the run — otherwise the `new <Class>()` / `ToObject<<Class>>`
 * arm references a type whose file is never emitted (CS0246). The set that
 * exists after the run is: in-scope variants (emitted this run) ∪ variants
 * already on disk from a prior manifest (scoped runs never prune), so a
 * renamed/removed-but-still-on-disk variant is RETAINED while a brand-new
 * out-of-scope variant is EXCLUDED. A full run includes everything.
 *
 * The variant name is resolved through the model-alias map first, exactly as
 * the converter emits it (`modelClassName(resolveModelName(name))`), and the
 * candidate path carries the `src/WorkOS.net/` prefix so it matches the
 * prefixed paths recorded in `priorTargetManifestPaths`.
 */
function variantFileExistsAfterRun(variantModelName: string, ctx: EmitterContext): boolean {
  const canonical = resolveModelName(variantModelName);
  const relPath = `${SRC_PREFIX}Entities/${modelClassName(canonical)}.cs`;
  return fileExistsAfterRun(relPath, isModelInScope(canonical, ctx), ctx);
}

/**
 * Scoped-run gate for the fixture of a model that a generated test reads: the
 * test can name only a `testdata/<model>.json` file that is on disk after the
 * run. A full run writes each fixture.
 */
function fixtureFileExistsAfterRun(modelName: string, ctx: EmitterContext): boolean {
  const relPath = `${TEST_PREFIX}testdata/${fixtureFileName(modelName)}.json`;
  return fileExistsAfterRun(relPath, isModelInScope(modelName, ctx), ctx);
}

/**
 * The first statements of `ReadJson` in a converter that loads a `JObject`.
 *
 * Newtonsoft.Json calls the converter for a JSON `null` also: for an item of a
 * list, a value of a dictionary and a response body, and for a property when
 * the serializer does not ignore a null value. `JObject.Load` throws for a
 * null token. Thus the converter returns `null` first, and the value that is
 * nullable in the spec (`RadarDetection.evidence`) stays `null`.
 */
const RETURN_NULL_FOR_NULL_TOKEN = [
  '            if (reader.TokenType == JsonToken.Null)',
  '            {',
  '                return null;',
  '            }',
  '',
];

/** The models the .NET SDK emits, with the discriminator context they need. */
export interface DotnetModels {
  models: Model[];
  discCtx: DiscriminatorContext;
  /** Discriminated base model name → its discriminator. */
  modelDiscriminators: Map<string, { property: string; mapping: Record<string, string> }>;
  /**
   * The lossy discriminated bases that the SDK decodes to the class of a
   * variant (see `restoreDiscriminatedBases`). Each one is in
   * `modelDiscriminators` also.
   */
  variantBases: LossyDiscriminatedBases;
}

/**
 * Restore fields on discriminated base models. enrichModelsFromSpec clears
 * fields for dispatcher-capable languages; C# uses inheritance instead:
 * the base class keeps its common fields and variant classes extend it.
 *
 * A lossy discriminated base (`shared/discriminated-base.ts`) gets the same
 * inheritance. The enrichment does not read the variants of such a model, so
 * its class has the fields of the base only, and a reference to it dropped
 * each field that only a variant has. With the inheritance, the type of the
 * reference stays the base class, the converter of the base gives the class of
 * the variant, and that class has each field. The converter is on the class,
 * so it decodes a field, an item of a list, a value of a dictionary and the
 * response of an operation.
 */
function restoreDiscriminatedBases(
  models: Model[],
  enriched: Model[],
  lossy: LossyDiscriminatedBases,
  onConflict: (baseName: string, reason: string) => void = () => {},
): DotnetModels {
  const originalByName = new Map(models.map((m) => [m.name, m]));
  const discriminatorBases = new Set<string>();
  const variantToBase = new Map<string, string>();
  const modelDiscriminators = new Map<string, { property: string; mapping: Record<string, string> }>();

  const dotnetModels = enriched.map((m) => {
    const disc = (m as any).discriminator;
    if (disc && m.fields.length === 0) {
      const original = originalByName.get(m.name);
      if (original && original.fields.length > 0) {
        discriminatorBases.add(m.name);
        modelDiscriminators.set(m.name, disc);
        for (const variantName of Object.values(disc.mapping) as string[]) {
          variantToBase.set(variantName, m.name);
        }
        return { ...m, fields: original.fields };
      }
    }
    return m;
  });

  // The lossy bases. A C# class has one base class and one converter, so a
  // base gets the inheritance only when each of its variants is free: the
  // variant extends no other base, and it is not a base itself.
  const variantBases = new Map<string, DiscriminatedBaseUnion>();
  const emitted = new Set(dotnetModels.map((m) => m.name));
  for (const [baseName, union] of lossy) {
    if (!emitted.has(baseName) || discriminatorBases.has(baseName)) continue;
    const variantNames = [...new Set(Object.values(union.discriminator.mapping))];
    const conflict = variantToBase.has(baseName)
      ? `it is a variant of ${variantToBase.get(baseName)}`
      : variantNames
          .map((name) => {
            if (variantToBase.has(name)) return `its variant ${name} is a variant of ${variantToBase.get(name)}`;
            if (discriminatorBases.has(name) || lossy.has(name)) return `its variant ${name} has variants`;
            return undefined;
          })
          .find((reason) => reason !== undefined);
    if (conflict) {
      onConflict(baseName, conflict);
      continue;
    }
    discriminatorBases.add(baseName);
    modelDiscriminators.set(baseName, union.discriminator);
    for (const name of variantNames) variantToBase.set(name, baseName);
    variantBases.set(baseName, union);
  }

  // Build a map of base model name → discriminator wire-property name so the
  // model emitter can mark the discriminator field as internal-set.
  const discriminatorProperties = new Map<string, string>();
  for (const [baseName, disc] of modelDiscriminators) {
    discriminatorProperties.set(baseName, disc.property);
  }

  const discCtx: DiscriminatorContext = { discriminatorBases, variantToBase, discriminatorProperties };
  return { models: dotnetModels, discCtx, modelDiscriminators, variantBases };
}

/**
 * The models as the .NET SDK emits them: enriched from the spec, with
 * discriminated bases keeping their common fields. `models` is the full list
 * of the spec (`ctx.spec.models`), so that each entry point of the emitter
 * gets the same bases.
 */
export function prepareDotnetModels(models: Model[]): DotnetModels {
  return restoreDiscriminatedBases(models, enrichModelsFromSpec(models), findLossyDiscriminatedBases(models));
}

/**
 * Publish the model aliases for an entry point that writes no model: the
 * resources and the tests. `enriched` is `enrichModelsFromSpec(c.spec.models)`.
 *
 * The models of the discriminated families stay out of the aliases, as in
 * `generateModels` (see `discriminatedFamily`). Thus a service and a test name
 * the class that the models have. The function returns the models as the SDK
 * emits them.
 */
function primeSpecModelAliases(c: EmitterContext, enriched: Model[]): DotnetModels {
  const prepared = restoreDiscriminatedBases(c.spec.models, enriched, findLossyDiscriminatedBases(c.spec.models));
  primeModelAliases(
    enriched,
    collectErrorOnlyModelNames({ services: c.spec.services, models: enriched }),
    discriminatedFamily(prepared.discCtx),
  );
  return prepared;
}

export const dotnetEmitter: Emitter = {
  language: 'dotnet',

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
    primeReservedTypeNames(ctx.spec);
    const c = fixNamespace(ctx);
    primeEnumAliases(c.spec.enums);
    const enriched = enrichModelsFromSpec(models);
    // Re-prime after enrichment so synthetic enums from oneOf branches are
    // included in the alias map used by mapTypeRef during model emission.
    const synEnumsForModels = getSyntheticEnums();
    if (synEnumsForModels.length > 0) {
      primeEnumAliases([...c.spec.enums, ...synEnumsForModels]);
    }

    // The lossy bases come from `c.spec.models`, as in `generateTests`, so the
    // models and the tests agree on the bases that decode to a variant.
    const {
      models: dotnetModels,
      discCtx,
      modelDiscriminators,
    } = restoreDiscriminatedBases(models, enriched, findLossyDiscriminatedBases(c.spec.models), (baseName, reason) =>
      console.warn(
        `[oagen:dotnet] ${baseName} decodes to the base class, without the fields of its variants: ${reason}.`,
      ),
    );
    const files = generateModels(dotnetModels, c, discCtx);

    // Generate discriminator converters for oneOf unions with discriminator
    // (union-type references, e.g. a field typed as oneOf with discriminator)
    if (discriminatedUnions.size > 0) {
      for (const disc of discriminatedUnions.values()) {
        const converterName = `${disc.baseClass}DiscriminatorConverter`;
        const lines: string[] = [];
        lines.push(`namespace ${c.namespacePascal}`);
        lines.push('{');
        lines.push('    using System;');
        lines.push('    using Newtonsoft.Json;');
        lines.push('    using Newtonsoft.Json.Linq;');
        lines.push('');
        lines.push(`    /// <summary>`);
        lines.push(`    /// JSON converter that deserializes discriminated union variants`);
        lines.push(`    /// based on the "${escapeXml(disc.property)}" property.`);
        lines.push(`    /// </summary>`);
        lines.push(`    public class ${converterName} : Newtonsoft.Json.JsonConverter`);
        lines.push('    {');
        lines.push('        public override bool CanConvert(Type objectType) => objectType == typeof(object);');
        lines.push('');
        // Override returns `object?` to match Newtonsoft.Json 13+'s nullable
        // signature; `JToken.ToObject<T>` is itself `T?`, so a non-nullable
        // override would trigger CS8603 under <Nullable>enable</Nullable>.
        lines.push(
          '        public override object? ReadJson(Newtonsoft.Json.JsonReader reader, Type objectType, object? existingValue, Newtonsoft.Json.JsonSerializer serializer)',
        );
        lines.push('        {');
        lines.push(...RETURN_NULL_FOR_NULL_TOKEN);
        lines.push('            var jObject = JObject.Load(reader);');
        lines.push(`            var discriminatorValue = jObject[${csLiteral(disc.property)}]?.ToString();`);
        lines.push('            switch (discriminatorValue)');
        lines.push('            {');
        for (const [value, modelName] of Object.entries(disc.mapping)) {
          // Scoped-run gate: only dispatch to a variant whose `Entities/*.cs`
          // file will exist after the run. A brand-new out-of-scope variant is
          // skipped (its `.cs` is never emitted ⇒ CS0246); unmatched discriminator
          // values fall through to the `default` arm below.
          if (!variantFileExistsAfterRun(modelName, c)) continue;
          const csName = modelClassName(resolveModelName(modelName));
          lines.push(`                case ${csLiteral(value)}: return jObject.ToObject<${csName}>(serializer);`);
        }
        lines.push('                default: return jObject.ToObject<object>(serializer);');
        lines.push('            }');
        lines.push('        }');
        lines.push('');
        lines.push(
          '        public override void WriteJson(Newtonsoft.Json.JsonWriter writer, object? value, Newtonsoft.Json.JsonSerializer serializer)',
        );
        lines.push('        {');
        lines.push('            serializer.Serialize(writer, value);');
        lines.push('        }');
        lines.push('    }');
        lines.push('}');

        files.push({
          path: `Client/Utilities/${converterName}.cs`,
          content: lines.join('\n'),
          overwriteExisting: true,
        });
      }
    }

    // Generate converters for discriminated base models: the model-level
    // discriminators detected by enrichModelsFromSpec (e.g. EventSchema) and
    // the lossy bases (e.g. RadarDetectionEvidence).
    // ReadJson uses Populate (not Deserialize) to avoid infinite recursion
    // with the [JsonConverter] attribute applied to the base class.
    // CanWrite is false so serialization uses the default path and never
    // re-enters WriteJson.
    for (const [baseName, disc] of modelDiscriminators) {
      // Skip the converter entirely when the base model's own `Entities/*.cs`
      // won't exist after a scoped run (brand-new out-of-scope base): its
      // `new <baseClass>()` default arm and `[JsonConverter]` attribute would
      // both dangle. When the base is already on disk we still emit it — the
      // untouched base class references this converter by name.
      if (!variantFileExistsAfterRun(baseName, c)) continue;
      const baseClass = modelClassName(baseName);
      const converterName = `${baseClass}DiscriminatorConverter`;
      const lines: string[] = [];
      lines.push(`namespace ${c.namespacePascal}`);
      lines.push('{');
      lines.push('    using System;');
      lines.push('    using Newtonsoft.Json;');
      lines.push('    using Newtonsoft.Json.Linq;');
      lines.push('');
      lines.push(`    /// <summary>`);
      lines.push(`    /// JSON converter that deserializes <see cref="${baseClass}"/> into the`);
      lines.push(`    /// correct variant subclass based on the "${escapeXml(disc.property)}" property.`);
      lines.push(`    /// </summary>`);
      lines.push(`    public class ${converterName} : Newtonsoft.Json.JsonConverter`);
      lines.push('    {');
      lines.push('        public override bool CanWrite => false;');
      lines.push('');
      lines.push(
        `        public override bool CanConvert(Type objectType) => typeof(${baseClass}).IsAssignableFrom(objectType);`,
      );
      lines.push('');
      // See first converter — `object?` matches Newtonsoft 13+ to avoid CS8603.
      lines.push(
        '        public override object? ReadJson(Newtonsoft.Json.JsonReader reader, Type objectType, object? existingValue, Newtonsoft.Json.JsonSerializer serializer)',
      );
      lines.push('        {');
      lines.push(...RETURN_NULL_FOR_NULL_TOKEN);
      lines.push('            var jObject = JObject.Load(reader);');
      lines.push(`            var discriminatorValue = jObject[${csLiteral(disc.property)}]?.ToString();`);
      lines.push('');
      lines.push('            object target;');
      lines.push('            switch (discriminatorValue)');
      lines.push('            {');
      for (const [value, variantModelName] of Object.entries(disc.mapping)) {
        // Scoped-run gate: only construct a variant whose `Entities/*.cs` file
        // will exist after the run. This is the event-registry aggregate
        // (`EventSchema` enumerates every event payload model): a brand-new
        // out-of-scope event type is skipped (its `.cs` is never emitted ⇒
        // CS0246), while a renamed/removed-but-still-on-disk one is retained.
        // Unmatched discriminator values fall through to the `default` arm,
        // which deserializes into the base class.
        if (!variantFileExistsAfterRun(variantModelName, c)) continue;
        const csName = modelClassName(variantModelName);
        lines.push(`                case ${csLiteral(value)}: target = new ${csName}(); break;`);
      }
      lines.push(`                default: target = new ${baseClass}(); break;`);
      lines.push('            }');
      lines.push('');
      lines.push('            serializer.Populate(jObject.CreateReader(), target);');
      lines.push('            return target;');
      lines.push('        }');
      lines.push('');
      lines.push(
        '        public override void WriteJson(Newtonsoft.Json.JsonWriter writer, object? value, Newtonsoft.Json.JsonSerializer serializer)',
      );
      lines.push('        {');
      lines.push(
        '            throw new NotImplementedException("Serialization is handled by the default serializer.");',
      );
      lines.push('        }');
      lines.push('    }');
      lines.push('}');

      files.push({
        path: `Client/Utilities/${converterName}.cs`,
        content: lines.join('\n'),
        overwriteExisting: true,
      });
    }

    return prefixSourcePaths(ensureTrailingNewlines(files));
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    primeReservedTypeNames(ctx.spec);
    const c = fixNamespace(ctx);
    // Ensure synthetic enums are populated regardless of method execution order.
    // enrichModelsFromSpec is idempotent (cached raw spec) and populates the
    // module-level synthetic-enum store consumed by getSyntheticEnums().
    enrichModelsFromSpec(c.spec.models);
    const syntheticEnums = getSyntheticEnums();
    const allEnums = syntheticEnums.length > 0 ? [...enums, ...syntheticEnums] : enums;
    return prefixSourcePaths(ensureTrailingNewlines(generateEnums(allEnums, c)));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    primeReservedTypeNames(ctx.spec);
    const c = fixNamespace(ctx);
    const synEnums = getSyntheticEnums();
    primeEnumAliases(synEnums.length > 0 ? [...c.spec.enums, ...synEnums] : c.spec.enums);
    const enrichedForAliases = enrichModelsFromSpec(c.spec.models);
    primeSpecModelAliases(c, enrichedForAliases);
    const files = generateResources(services, c);

    // Also generate wrapper options classes
    const mountGroups = groupByMount(c);
    for (const [, group] of mountGroups) {
      for (const resolvedOp of group.resolvedOps) {
        if (resolvedOp.wrappers && resolvedOp.wrappers.length > 0) {
          const wrapperOptionsLines = generateWrapperOptionsClasses(resolvedOp, c);
          if (wrapperOptionsLines.length > 0) {
            const mountName = resolvedOp.mountOn;
            const optionsPath = `Services/${mountName}/_interfaces/${mountName}WrapperOptions.cs`;
            const content = [
              `namespace ${c.namespacePascal}`,
              '{',
              '    using System.Collections.Generic;',
              '    using Newtonsoft.Json;',
              '    using STJS = System.Text.Json.Serialization;',
              ...wrapperOptionsLines,
              '}',
            ].join('\n');
            files.push({
              path: optionsPath,
              content,
              overwriteExisting: true,
            });
          }
        }
      }
    }

    return prefixSourcePaths(ensureTrailingNewlines(files));
  },

  generateClient(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    primeReservedTypeNames(ctx.spec);
    const c = fixNamespace(ctx);
    return prefixSourcePaths(ensureTrailingNewlines(generateClient(spec, c)));
  },

  generateErrors(): GeneratedFile[] {
    return [];
  },

  generateTypeSignatures(): GeneratedFile[] {
    return [];
  },

  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    primeReservedTypeNames(ctx.spec);
    const c = fixNamespace(ctx);
    const synEnumsForTests = getSyntheticEnums();
    primeEnumAliases(synEnumsForTests.length > 0 ? [...spec.enums, ...synEnumsForTests] : spec.enums);
    const enrichedForAliases = enrichModelsFromSpec(c.spec.models);
    const { variantBases } = primeSpecModelAliases(c, enrichedForAliases);
    const files = generateTests(spec, c, {
      variantBases,
      variantIsTestable: (name) => variantFileExistsAfterRun(name, c) && fixtureFileExistsAfterRun(name, c),
    });
    return prefixTestPaths(ensureTrailingNewlines(files));
  },

  buildOperationsMap(spec: ApiSpec, ctx: EmitterContext) {
    primeReservedTypeNames(ctx.spec);
    return buildOperationsMap(spec, fixNamespace(ctx));
  },

  fileHeader(): string {
    return `// ${AUTOGEN_NOTICE}`;
  },

  formatCommand(targetDir: string): FormatCommand | null {
    // `dotnet format` applies both whitespace rules and analyzer code fixes
    // (StyleCop, etc.) to the generated files, matching the target project's
    // conventions. We prefer a .sln/.slnx/.csproj workspace so MSBuild loads
    // the analyzer ruleset correctly.
    const workspace = findDotnetWorkspace(targetDir);
    if (!workspace) return null;

    // `dotnet format` expects `--include` paths relative to the workspace
    // (or absolute). Our harness appends absolute paths, which is fine.
    // Run `--no-restore` so formatting doesn't trigger a package restore on
    // every codegen run.
    return {
      cmd: 'dotnet',
      args: ['format', workspace, '--no-restore', '--include'],
      // Keep batches small enough to stay under argv length limits while
      // still amortizing MSBuild startup across many files.
      batchSize: 500,
    };
  },
};

/** Locate a .sln/.slnx/.csproj file in the target directory for `dotnet format`. */
function findDotnetWorkspace(targetDir: string): string | null {
  if (!fs.existsSync(targetDir)) return null;
  const entries = fs.readdirSync(targetDir);
  const sln = entries.find((e) => e.endsWith('.sln') || e.endsWith('.slnx'));
  if (sln) return path.resolve(targetDir, sln);
  const csproj = entries.find((e) => e.endsWith('.csproj'));
  if (csproj) return path.resolve(targetDir, csproj);
  return null;
}
