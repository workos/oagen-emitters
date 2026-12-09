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
import { generateEnums } from './enums.js';
import { generateResources } from './resources.js';
import { generateTests } from './tests.js';
import { buildOperationsMap } from './manifest.js';
import { enrichModelsFromSpec, getSyntheticEnums } from '../shared/model-utils.js';
import {
  findLossyDiscriminatedBases,
  rewriteLossyBaseFields,
  rewriteLossyBasesInContext,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';
import { AUTOGEN_NOTICE } from '../shared/file-header.js';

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
 * Flatten oneOf / allOf+oneOf variant fields onto each base model and pick up
 * the synthetic models/enums `enrichModelsFromSpec` produces for inline variant
 * shapes. Elixir emits flat structs (typespec unions carry the variant info),
 * so a discriminated base whose IR fields were stripped has its original
 * fields restored — mirroring the Ruby emitter's enrichment.
 */
function enrichModelsForElixir(models: Model[], enums: Enum[]): Model[] {
  const enriched = enrichModelsFromSpec(models, enums);
  const originalByName = new Map(models.map((m) => [m.name, m]));
  return enriched.map((m) => {
    if ((m as { discriminator?: unknown }).discriminator && m.fields.length === 0) {
      const original = originalByName.get(m.name);
      if (original && original.fields.length > 0) {
        return { ...m, fields: original.fields };
      }
    }
    return m;
  });
}

/** The lossy discriminated bases of a run, and the context that the generators read. */
interface VariantView {
  lossy: LossyDiscriminatedBases;
  ctx: EmitterContext;
}

const variantViews = new WeakMap<EmitterContext, VariantView>();

/**
 * The view of `ctx` in which each reference to a lossy discriminated base is
 * the discriminated union of its variants (see `discriminated-base.ts`). The
 * generators cast such a union with `Cast.discriminated/3`, as they do for
 * `ApiKey.owner`, so the SDK decodes the reference to the struct of the
 * variant.
 *
 * The view has no base model: after the rewrite no type refers to it, and a
 * request body is a plain map. Thus the SDK gets no module for a struct that
 * no function returns.
 *
 * Each entry point of the emitter gets the same view for one `ctx`.
 */
function variantView(ctx: EmitterContext): VariantView {
  let view = variantViews.get(ctx);
  if (!view) {
    const lossy = findLossyDiscriminatedBases(ctx.spec.models);
    view = { lossy, ctx };
    if (lossy.size > 0) {
      const rewritten = rewriteLossyBasesInContext(ctx, lossy);
      const models = rewritten.spec.models.filter((model) => !lossy.has(model.name));
      view.ctx = { ...rewritten, spec: { ...rewritten.spec, models } };
    }
    variantViews.set(ctx, view);
  }
  return view;
}

export const elixirEmitter: Emitter = {
  language: 'elixir',

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
    const view = variantView(ctx);
    // The rewrite comes after the enrichment, so that it also reads the fields
    // that the enrichment adds.
    const enriched = enrichModelsForElixir(models, ctx.spec.enums);
    const written = rewriteLossyBaseFields(enriched, view.lossy).filter((model) => !view.lossy.has(model.name));
    return ensureTrailingNewlines(generateModels(written, view.ctx));
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateEnums([...enums, ...getSyntheticEnums()], ctx));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateResources(services, variantView(ctx).ctx));
  },

  generateClient(): GeneratedFile[] {
    // The entry module, HTTP client, Cast, and Page are hand-maintained in the
    // target SDK (@oagen-ignore-file) — nothing about them is spec-dependent.
    return [];
  },

  generateErrors(): GeneratedFile[] {
    // errors.ex is hand-maintained in the target SDK (@oagen-ignore-file).
    return [];
  },

  generateTypeSignatures(): GeneratedFile[] {
    // Elixir typespecs are inline (@spec/@type in each module) — no separate files.
    return [];
  },

  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    void spec;
    const view = variantView(ctx);
    return ensureTrailingNewlines(generateTests(view.ctx.spec, view.ctx));
  },

  buildOperationsMap(spec: ApiSpec, ctx: EmitterContext) {
    // The view gives the same module names as in `generateResources`: a
    // service takes the `Service` suffix only for a model that the SDK has.
    return buildOperationsMap(spec, variantView(ctx).ctx);
  },

  fileHeader(): string {
    return `# ${AUTOGEN_NOTICE}`;
  },

  formatCommand(targetDir: string): FormatCommand | null {
    void targetDir;
    // mix format only accepts Elixir sources; filter out fixtures/README/etc.
    // cwd is the target dir, so mix picks up the repo's hand-owned .formatter.exs.
    //
    // The formatter runs two times. One pass is not always a fixed point: for
    // a call that is too long for one line and ends with keyword arguments,
    // Elixir 1.20 writes a layout that its next pass changes again. With one
    // pass, `mix format --check-formatted` in the CI of the SDK fails on a
    // file that the generator formatted.
    return {
      cmd: 'bash',
      args: [
        '-c',
        'EX_FILES=$(for f in "$@"; do case "$f" in *.ex|*.exs) echo "$f";; esac; done); ' +
          'if [ -n "$EX_FILES" ]; then for pass in 1 2; do ' +
          'printf "%s\\n" "$EX_FILES" | xargs mix format || exit 1; done; fi',
        '--',
      ],
      batchSize: 1000,
    };
  },
};
