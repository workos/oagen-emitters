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
import { lossyBaseViewOf, rewriteLossyBaseFields } from '../shared/discriminated-base.js';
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

/*
 * Lossy discriminated bases (see `../shared/discriminated-base.ts`).
 *
 * Each entry point reads the view of the run (`lossyBaseViewOf`). In that
 * view, each reference to a lossy discriminated base is the discriminated
 * union of its variants. The generators cast such a union with
 * `Cast.discriminated/3`, as they do for `ApiKey.owner`, so the SDK decodes
 * the reference to the struct of the variant.
 *
 * The generators read `view.prunedCtx`, which has no model for a base that no
 * type names after the rewrite (`view.unreferenced`). Thus the SDK gets no
 * module for a struct that no function returns. A base that a type still
 * names keeps its module.
 */

export const elixirEmitter: Emitter = {
  language: 'elixir',

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
    const view = lossyBaseViewOf(ctx);
    // The rewrite comes after the enrichment, so that it also reads the fields
    // that the enrichment adds.
    const enriched = enrichModelsForElixir(models, ctx.spec.enums);
    const written = rewriteLossyBaseFields(enriched, view.lossy).filter((model) => !view.unreferenced.has(model.name));
    return ensureTrailingNewlines(generateModels(written, view.prunedCtx));
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateEnums([...enums, ...getSyntheticEnums()], ctx));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateResources(services, lossyBaseViewOf(ctx).prunedCtx));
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
    const pruned = lossyBaseViewOf(ctx).prunedCtx;
    return ensureTrailingNewlines(generateTests(pruned.spec, pruned));
  },

  buildOperationsMap(spec: ApiSpec, ctx: EmitterContext) {
    // The view gives the same module names as in `generateResources`: a
    // service takes the `Service` suffix only for a model that the SDK has.
    return buildOperationsMap(spec, lossyBaseViewOf(ctx).prunedCtx);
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
