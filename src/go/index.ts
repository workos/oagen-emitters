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

import { generateModels } from './models.js';
import {
  emittableModelPredicate,
  generateUnions,
  generateUnionTests,
  hasUnionWrapper,
  prepareGoUnions,
} from './unions.js';
import { enrichModelsFromSpec, getSyntheticEnums, restoreRequiredVariantFields } from '../shared/model-utils.js';
import { flattenDiscriminatedUnionFields } from '../shared/union-flatten.js';
import { generateEnums } from './enums.js';
import { generateResources } from './resources.js';
import { generateClient } from './client.js';
import { generateTests, resolveModulePath } from './tests.js';
import { buildOperationsMap } from './manifest.js';
import { assertGoVersionReadsOmitzero } from './go-version.js';

/** Ensure every generated file's content ends with a trailing newline. */
function ensureTrailingNewlines(files: GeneratedFile[]): GeneratedFile[] {
  for (const f of files) {
    if (f.content && !f.content.endsWith('\n')) {
      f.content += '\n';
    }
  }
  return files;
}

export const goEmitter: Emitter = {
  language: 'go',

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
    assertGoVersionReadsOmitzero(ctx);
    // Enrich models by flattening oneOf/allOf+oneOf variant fields from the raw
    // spec. Pass the IR enums so enrichment seeds their names and does NOT mint a
    // synthetic enum that duplicates one the parser already emitted (e.g. an
    // inline `error` enum). Go writes every enum into a single enums.go, so a
    // duplicate name becomes a `type X = Y` redeclaration and fails to compile.
    // Ruby and PHP already pass `enums` here for the same reason.
    const enriched = enrichModelsFromSpec(models, ctx.spec.enums);
    // Go has no sum types, so discriminated union base models (e.g. EventSchema)
    // need their base fields preserved. enrichModelsFromSpec clears fields for
    // discriminated models so dispatcher-capable languages can generate sealed
    // classes; restore the original fields here since Go just emits flat structs.
    const originalByName = new Map(models.map((m) => [m.name, m]));
    const goModels = enriched.map((m) => {
      if ((m as any).discriminator && m.fields.length === 0) {
        const original = originalByName.get(m.name);
        if (original && original.fields.length > 0) {
          return { ...m, fields: original.fields };
        }
      }
      return m;
    });
    // A discriminated oneOf schema (e.g. the vended credential) is merged into
    // one flat model with every field optional; a field every variant requires
    // is required on the struct, not a pointer.
    const withRequired = restoreRequiredVariantFields(goModels);
    // Resolve the discriminated-union wrappers before anything maps a TypeRef:
    // the flatten opt-out below and the type map both read that registry, so
    // they can never disagree about which unions have a wrapper type.
    const unions = prepareGoUnions(withRequired, ctx.spec.enums, emittableModelPredicate(withRequired, ctx), ctx);
    // A wrapped union (e.g. ApiKey.owner) keeps its union TypeRef so unions.go
    // can see the variants. Anything left still flattens into a superset struct
    // — without that, fields present only on a later variant would be dropped.
    const flatModels = flattenDiscriminatedUnionFields(withRequired, { skipUnion: hasUnionWrapper });
    return ensureTrailingNewlines([...generateModels(flatModels, ctx), ...generateUnions(unions, ctx)]);
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    // Merge synthetic enums produced during model enrichment (inline oneOf
    // definitions) so they get proper type definitions in enums.go.
    const syntheticEnums = getSyntheticEnums();
    return ensureTrailingNewlines(generateEnums([...enums, ...syntheticEnums], ctx));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    assertGoVersionReadsOmitzero(ctx);
    return ensureTrailingNewlines(generateResources(services, ctx));
  },

  generateClient(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateClient(spec, ctx));
  },

  generateErrors(): GeneratedFile[] {
    return [];
  },

  generateTypeSignatures(): GeneratedFile[] {
    // Go uses inline type annotations -- no separate type signature files needed
    return [];
  },

  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    // unions_test.go covers the wrappers that generateModels resolved for this run.
    return ensureTrailingNewlines([...generateTests(spec, ctx), ...generateUnionTests(ctx, resolveModulePath(ctx))]);
  },

  buildOperationsMap(spec: ApiSpec, ctx: EmitterContext) {
    return buildOperationsMap(spec, ctx);
  },

  fileHeader(): string {
    // Go-specific: this exact form matches the standard generated-file regex
    // (`^// Code generated .* DO NOT EDIT\.$`) that gofmt, gopls, golangci-lint,
    // and other Go tooling use to classify a file as generated. It intentionally
    // does NOT use the shared AUTOGEN_NOTICE, which would break that detection.
    return '// Code generated by oagen. DO NOT EDIT.';
  },

  formatCommand(_targetDir: string): FormatCommand | null {
    // oagen appends all generated file paths (including .json fixtures) to the
    // format command. gofmt errors on non-.go files, so filter them out.
    // Same pattern as the Python emitter's ruff wrapper.
    return {
      cmd: 'bash',
      args: [
        '-c',
        'GO_FILES=$(printf "%s\\n" "$@" | grep "\\.go$"); [ -n "$GO_FILES" ] && echo "$GO_FILES" | xargs gofmt -w',
        '--',
      ],
      batchSize: 999999,
    };
  },
};
