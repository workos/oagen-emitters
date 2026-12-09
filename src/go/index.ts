import type {
  Emitter,
  EmitterContext,
  FormatCommand,
  GeneratedFile,
  ApiSpec,
  Model,
  Enum,
  Service,
  TypeRef,
} from '@workos/oagen';

import { generateModels } from './models.js';
import {
  emittableModelPredicate,
  generateUnions,
  generateUnionTests,
  hasUnionWrapper,
  ownsUnionRegistry,
  prepareGoUnions,
} from './unions.js';
import { enrichModelsFromSpec, getSyntheticEnums, restoreRequiredVariantFields } from '../shared/model-utils.js';
import { flattenDiscriminatedUnionFields } from '../shared/union-flatten.js';
import {
  lossyBaseViewOf,
  referencedLossyBases,
  rewriteLossyBaseFields,
  rewriteLossyBasesInContext,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';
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

/**
 * What a run does with the lossy discriminated bases of its spec (see
 * `../shared/discriminated-base.ts`).
 *
 * A reference to such a base is `{ kind: 'model' }` in the IR, and the base
 * struct has the base fields only. The emitter changes each reference into
 * the discriminated union of the variants. `unions.go` gets a wrapper for that
 * union, as it does for `ApiKey.owner`, and the wrapper decodes the payload
 * into the struct of the variant.
 *
 * One reference does not decode to the variant: a response that is a map of
 * a base. The method of a map response returns only `error`, as it does for
 * each other map response.
 */
interface BaseView {
  /** The bases that have a wrapper in this run, and the union of each one. */
  wrapped: LossyDiscriminatedBases;
  /** The context that the generators read: each reference to a wrapped base is the union. */
  ctx: EmitterContext;
}

/**
 * The view of each run, by its context. The lossy bases of a run and its
 * rewritten context come from `lossyBaseViewOf`. This map is for the part
 * that only the Go emitter has: the bases that got a wrapper in this run.
 * `generateModels` makes the view, because it resolves the wrappers. An entry
 * point that runs with a context that has no view reads the context as it
 * is: no wrapper exists for that run, so each reference stays the base
 * struct. The same applies when the wrappers of another run replaced the
 * ones of this context.
 */
const baseViews = new WeakMap<EmitterContext, BaseView>();

function baseViewOf(ctx: EmitterContext): BaseView {
  const view = baseViews.get(ctx);
  return view && ownsUnionRegistry(ctx) ? view : { wrapped: new Map(), ctx };
}

/**
 * `spec` as the generators read it: each reference to a wrapped base is the
 * union of its variants. An entry point gets its own list of models or
 * services from the engine, which is not always the list of the context (a
 * scoped run), so the view rewrites the argument.
 */
function specOfView(spec: ApiSpec, view: BaseView): ApiSpec {
  return rewriteLossyBasesInContext({ ...view.ctx, spec }, view.wrapped).spec;
}

/** The types that the SDK decodes from the responses of `ctx`: each response and each page item. */
function responseTypesOf(ctx: EmitterContext): TypeRef[] {
  const types: TypeRef[] = [];
  for (const service of ctx.spec.services) {
    for (const op of service.operations) {
      types.push(op.response);
      if (op.pagination) types.push(op.pagination.itemType);
      for (const success of op.successResponses ?? []) types.push(success.type);
    }
  }
  return types;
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
    // A reference to a lossy discriminated base (e.g. RadarDetection.evidence)
    // is a candidate for a wrapper: as the union of its variants, it has the
    // shape of ApiKey.owner. The bases come from the view of the run, so that
    // each entry point finds the same ones.
    const { lossy, ctx: candidateCtx } = lossyBaseViewOf(ctx);
    const candidateModels = rewriteLossyBaseFields(withRequired, lossy);
    // Resolve the discriminated-union wrappers before anything maps a TypeRef:
    // the flatten opt-out below and the type map both read that registry, so
    // they can never disagree about which unions have a wrapper type.
    const unions = prepareGoUnions(
      candidateModels,
      ctx.spec.enums,
      emittableModelPredicate(candidateModels, candidateCtx),
      ctx,
      responseTypesOf(candidateCtx),
    );
    // Only a base that got a wrapper is rewritten. Each other one (a name that
    // is not free, or a scoped run that does not reach the base) stays the base
    // struct, as before: a union that has no wrapper is written as its first
    // variant, which is not the type of the reference.
    const wrapped = new Map([...lossy].filter(([, union]) => hasUnionWrapper(union)));
    const view: BaseView = { wrapped, ctx: rewriteLossyBasesInContext(ctx, wrapped) };
    baseViews.set(ctx, view);
    // A wrapped union (e.g. ApiKey.owner) keeps its union TypeRef so unions.go
    // can see the variants. Anything left still flattens into a superset struct
    // — without that, fields present only on a later variant would be dropped.
    const flatModels = flattenDiscriminatedUnionFields(rewriteLossyBaseFields(withRequired, wrapped), {
      skipUnion: hasUnionWrapper,
    });
    // models.go declares no struct for a wrapped base that no type names after
    // the rewrite: no function returns it, and no field has its type. A base
    // that a type still names keeps its struct (see `referencedLossyBases`).
    const named = referencedLossyBases(ctx, wrapped);
    const written = flatModels.filter((model) => !wrapped.has(model.name) || named.has(model.name));
    return ensureTrailingNewlines([...generateModels(written, view.ctx), ...generateUnions(unions, ctx)]);
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    // Merge synthetic enums produced during model enrichment (inline oneOf
    // definitions) so they get proper type definitions in enums.go.
    const syntheticEnums = getSyntheticEnums();
    return ensureTrailingNewlines(generateEnums([...enums, ...syntheticEnums], ctx));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    assertGoVersionReadsOmitzero(ctx);
    const view = baseViewOf(ctx);
    const viewServices = specOfView({ ...ctx.spec, services }, view).services;
    return ensureTrailingNewlines(generateResources(viewServices, view.ctx));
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
    const view = baseViewOf(ctx);
    // unions_test.go covers the wrappers that generateModels resolved for this run.
    return ensureTrailingNewlines([
      ...generateTests(specOfView(spec, view), view.ctx),
      ...generateUnionTests(ctx, resolveModulePath(ctx)),
    ]);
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
