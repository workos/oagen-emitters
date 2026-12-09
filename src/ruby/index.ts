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
import { generateModels, enrichModelsForRuby } from './models.js';
import { generateWebhookEventDataModels, generateWebhookEventDataModelsTest } from './webhook-events.js';
import { generateEnums } from './enums.js';
import { generateResources } from './resources.js';
import { generateClient } from './client.js';
import { generateTests } from './tests.js';
import { buildOperationsMap } from './manifest.js';
import { generateRbiFiles } from './rbi.js';
import { getSyntheticEnums } from '../shared/model-utils.js';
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

export const rubyEmitter: Emitter = {
  language: 'ruby',

  generateModels(models: Model[], ctx: EmitterContext): GeneratedFile[] {
    const enriched = enrichModelsForRuby(models, ctx.spec.enums);
    const modelFiles = generateModels(enriched, ctx);
    const eventDataModels = generateWebhookEventDataModels(enriched, ctx);
    if (eventDataModels) modelFiles.push(eventDataModels);
    return ensureTrailingNewlines(modelFiles);
  },

  generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
    const syntheticEnums = getSyntheticEnums();
    return ensureTrailingNewlines(generateEnums([...enums, ...syntheticEnums], ctx));
  },

  generateResources(services: Service[], ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateResources(services, ctx));
  },

  generateClient(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    return ensureTrailingNewlines(generateClient(spec, ctx));
  },

  generateErrors(): GeneratedFile[] {
    // Hand-maintained in the target SDK — base_client.rb, errors.rb,
    // configuration.rb, hash_provider.rb, types/list_struct.rb,
    // test/test_helper.rb, and version.rb all carry `@oagen-ignore-file`
    // and are not regenerated.
    return [];
  },

  generateTypeSignatures(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    const rbiFiles = generateRbiFiles(spec, ctx);
    return ensureTrailingNewlines(rbiFiles);
  },

  generateTests(spec: ApiSpec, ctx: EmitterContext): GeneratedFile[] {
    const testFiles = generateTests(spec, ctx);
    const eventDataModelsTest = generateWebhookEventDataModelsTest(enrichModelsForRuby(spec.models, spec.enums), ctx);
    if (eventDataModelsTest) testFiles.push(eventDataModelsTest);
    return ensureTrailingNewlines(testFiles);
  },

  buildOperationsMap(spec: ApiSpec, ctx: EmitterContext) {
    return buildOperationsMap(spec, ctx);
  },

  fileHeader(): string {
    return `# frozen_string_literal: true\n\n# ${AUTOGEN_NOTICE}`;
  },

  formatCommand(targetDir: string): FormatCommand | null {
    void targetDir;
    // The WorkOS Ruby SDK uses standardrb. oagen appends the list of written
    // files as positional args after `args`; we filter to .rb files and pipe
    // them to `bundle exec standardrb --fix`. cwd is set to targetDir by the
    // harness so bundler picks up the SDK's Gemfile.
    //
    // Note: errors are NOT swallowed here — if standardrb fails (missing
    // bundle, syntax error, etc.) the engine surfaces it. Silence only hides
    // the fact that formatting never happened.
    return {
      cmd: 'bash',
      args: [
        '-c',
        'RB_FILES=$(for f in "$@"; do case "$f" in *.rb) echo "$f";; esac; done); ' +
          'if [ -n "$RB_FILES" ]; then printf "%s\\n" "$RB_FILES" | xargs bundle exec standardrb --fix --format quiet; fi',
        '--',
      ],
      batchSize: 1000,
    };
  },
};
