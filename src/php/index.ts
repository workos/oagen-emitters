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

import { generateModels } from './models.js';
import { generateEnums } from './enums.js';
import { generateResources } from './resources.js';
import { generateClient } from './client.js';
import { generateRuntime } from './runtime.js';
import { generateTests } from './tests.js';
import { buildOperationsMap } from './manifest.js';
import { initializeEnumDedup } from './naming.js';
import { enrichModelsFromSpec, getSyntheticEnums } from '../shared/model-utils.js';
import {
  findLossyDiscriminatedBases,
  rewriteLossyBaseFields,
  rewriteLossyBaseOperation,
  rewriteLossyBasesInContext,
  type LossyDiscriminatedBases,
} from '../shared/discriminated-base.js';
import { AUTOGEN_NOTICE } from '../shared/file-header.js';

/** Initialize enum deduplication from spec data. */
function ensureNamingInitialized(ctx: EmitterContext): void {
  initializeEnumDedup(ctx.spec.enums);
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

/**
 * Flatten oneOf / allOf+oneOf variant fields onto each base model and pull
 * in synthetic models / enums for inline variant shapes. PHP emits flat
 * classes (no sum types), so a discriminated base whose IR fields the
 * parser stripped (post-allOf-aware detection) gets its original fields
 * restored to avoid silently dropping variant data.
 *
 * `enums` is forwarded to seed `enrichModelsFromSpec`'s collision set: an
 * inline oneOf enum whose synthetic name (`Parent_field`) snake-collapses
 * onto an existing IR enum (e.g. `DataIntegrationAccessTokenResponse_error`
 * vs `DataIntegrationAccessTokenResponseError`) must NOT spawn a duplicate
 * synthetic. Otherwise both collapse to the same `lib/Resource/X.php` path
 * and the later writer wins by array order — which differs between a full
 * and a scoped (`--services`) run, producing a non-deterministic case order.
 */
function enrichModelsForPhp(models: Model[], enums: Enum[]): Model[] {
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
 * generators decode such a union with a `match` on the discriminator, as they
 * do for `ApiKey.owner`, so the SDK decodes the reference to the class of the
 * variant.
 *
 * The view keeps the base models. The class of a base is the type of a value
 * whose discriminator value the mapping does not have (see
 * `unionDispatchExpr`), and a parameter or a request body can refer to it.
 *
 * Each entry point of the emitter gets the same view for one `ctx`.
 */
function variantView(ctx: EmitterContext): VariantView {
  let view = variantViews.get(ctx);
  if (!view) {
    const lossy = findLossyDiscriminatedBases(ctx.spec.models);
    view = { lossy, ctx: rewriteLossyBasesInContext(ctx, lossy) };
    variantViews.set(ctx, view);
  }
  return view;
}

/**
 * `services` with the response types of the view. The engine gives an entry
 * point its own list of services (the surface of a scoped run), so the list is
 * rewritten, and not replaced by the list of the view.
 */
function viewServices(services: Service[], view: VariantView): Service[] {
  if (view.lossy.size === 0) return services;
  return services.map((service) => ({
    ...service,
    operations: service.operations.map((op) => rewriteLossyBaseOperation(op, view.lossy)),
  }));
}

export const phpEmitter: Emitter = {
  language: 'php',

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
    ensureNamingInitialized(ctx);
    const view = variantView(ctx);
    // The rewrite comes after the enrichment, so that it also reads the fields
    // that the enrichment adds.
    const enriched = enrichModelsForPhp(models, ctx.spec.enums);
    return ensureTrailingNewlines(generateModels(rewriteLossyBaseFields(enriched, view.lossy), view.ctx));
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    ensureNamingInitialized(ctx);
    const syntheticEnums = getSyntheticEnums();
    return ensureTrailingNewlines(generateEnums([...enums, ...syntheticEnums], ctx));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    ensureNamingInitialized(ctx);
    const view = variantView(ctx);
    return ensureTrailingNewlines(generateResources(viewServices(services, view), view.ctx));
  },

  generateClient(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    ensureNamingInitialized(ctx);
    // The runtime helpers ride with the client: every generated model and
    // service may call them, and the client is emitted on every run.
    return ensureTrailingNewlines([...generateClient(spec, ctx), ...generateRuntime(ctx)]);
  },

  generateErrors(): GeneratedFile[] {
    return [];
  },

  generateTypeSignatures(_spec: ApiSpec, _ctx: EmitterContext): GeneratedFile[] {
    // PHP uses inline type hints — no separate type signature files needed
    return [];
  },

  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    ensureNamingInitialized(ctx);
    const view = variantView(ctx);
    // The engine gives the reachable models and the surface services of the
    // run, so `spec` is rewritten, and not replaced by the spec of the view.
    const written =
      view.lossy.size === 0
        ? spec
        : {
            ...spec,
            models: rewriteLossyBaseFields(spec.models, view.lossy),
            services: viewServices(spec.services, view),
          };
    return ensureTrailingNewlines(generateTests(written, view.ctx));
  },

  buildOperationsMap(spec: ApiSpec, ctx: EmitterContext) {
    ensureNamingInitialized(ctx);
    return buildOperationsMap(spec, ctx);
  },

  fileHeader(): string {
    return `<?php\n\ndeclare(strict_types=1);\n\n// ${AUTOGEN_NOTICE}`;
  },

  formatCommand(targetDir: string): FormatCommand | null {
    const hasPhpCsFixer =
      fs.existsSync(path.join(targetDir, '.php-cs-fixer.dist.php')) ||
      fs.existsSync(path.join(targetDir, '.php-cs-fixer.php'));
    if (hasPhpCsFixer) {
      return {
        cmd: 'bash',
        args: ['-c', 'php vendor/bin/php-cs-fixer fix --using-cache=no --quiet . || true'],
        batchSize: 999999,
      };
    }
    return null;
  },
};
