import type { EmitterContext, GeneratedFile, Model, TypeRef } from '@workos/oagen';
import { className, fileName } from './naming.js';
import { buildModelAliasMap, modelDirResolver } from './models.js';
import { variantModels } from './discriminated-base.js';
import { buildListScaffoldingSkip } from '../shared/model-utils.js';
import { fileExistsAfterRun, forcedModelNames, isModelInScope } from '../shared/resolved-ops.js';

/** The generated file that holds the data model of each webhook event. */
export const WEBHOOK_EVENT_DATA_MODELS_PATH = 'lib/workos/webhook_event_data_models.rb';

/** The generated test of {@link WEBHOOK_EVENT_DATA_MODELS_PATH}. */
export const WEBHOOK_EVENT_DATA_MODELS_TEST_PATH = 'test/workos/test_webhook_event_data_models.rb';

/** One event of the spec, with the model that its `data` has. */
export interface WebhookEventDataModel {
  /** The type of the event, as the `event` field of a payload has it: `user.created`. */
  event: string;
  /** The name of the IR model of the `data` of the event. */
  model: string;
}

/**
 * True for a model that is the envelope of one event: it has the fields
 * `id`, `event`, `created_at` and `data`, and `event` is one string. The
 * Kotlin emitter has the same rule for its `WorkOSEvent` interface.
 */
function eventOf(model: Model): string | undefined {
  const names = new Set(model.fields.map((field) => field.name));
  if (!names.has('id') || !names.has('created_at') || !names.has('data')) return undefined;
  const event = model.fields.find((field) => field.name === 'event');
  if (event?.type.kind !== 'literal' || typeof event.type.value !== 'string') return undefined;
  return event.type.value;
}

/** The model that `type` is, under a nullable wrapper, or undefined for each other type. */
function modelOf(type: TypeRef): string | undefined {
  const bare = type.kind === 'nullable' ? type.inner : type;
  return bare.kind === 'model' ? bare.name : undefined;
}

/**
 * The events of the spec that have a model for their `data`, in the order of
 * their names. `models` are the enriched models, as `generateModels` gets
 * them.
 *
 * An event is in the list only when the class of its data model exists after
 * the run. A scoped run writes the models of the selected services only, so
 * a new event of another service has no class yet. The list then leaves the
 * event out, and the next run that writes the class adds it.
 *
 * An event with `data` that is no model (a map, a string) is not in the
 * list: there is no class to make. The same is true for `data` that is a
 * lossy discriminated base (see discriminated-base.ts). The map has one class
 * for each event, and the base has no class that holds each field. The data
 * of that event stays a Hash, which has each field.
 */
export function webhookEventDataModels(models: Model[], ctx: EmitterContext): WebhookEventDataModel[] {
  const dirFor = modelDirResolver(models, ctx);
  // The models that have a class, as `generateModels` writes them.
  const written = variantModels(models, ctx);
  const byName = new Map(written.map((model) => [model.name, model]));
  const skipScaffolding = buildListScaffoldingSkip(written, ctx.spec.services);
  const aliasOf = buildModelAliasMap(written, ctx);
  const forced = forcedModelNames(written, aliasOf, ctx);

  const classExistsAfterRun = (name: string): boolean => {
    const model = byName.get(name);
    if (!model || skipScaffolding(model)) return false;
    const path = `lib/workos/${dirFor(name)}/${fileName(name)}.rb`;
    return fileExistsAfterRun(path, isModelInScope(name, ctx) || forced.has(name), ctx);
  };

  const byEvent = new Map<string, string>();
  for (const model of written) {
    const event = eventOf(model);
    if (event === undefined || byEvent.has(event)) continue;
    const data = modelOf(model.fields.find((field) => field.name === 'data')!.type);
    if (data === undefined || !classExistsAfterRun(data)) continue;
    byEvent.set(event, data);
  }
  return [...byEvent]
    .map(([event, model]) => ({ event, model }))
    .sort((a, b) => (a.event < b.event ? -1 : a.event > b.event ? 1 : 0));
}

/** A Ruby string in double quotes, with no interpolation and no way out of the quotes. */
function rubyString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/#/g, '\\#')}"`;
}

/**
 * The file `lib/workos/webhook_event_data_models.rb`: the module
 * `WorkOS::WebhookEventDataModels` with the map `BY_EVENT`, from the type of
 * an event to the name of the class of its `data`.
 *
 * The hand-maintained `WorkOS::WebhookEvent` reads the map to give
 * `event.data` its type. Before, that class had its own list, which fell
 * behind the spec: a new event got a Hash until a person added a line.
 *
 * A value is the name of the class, not the class: the file then loads no
 * model class, and Zeitwerk loads a model only when an event of its type
 * comes.
 *
 * Returns null when the spec has no such event.
 */
export function generateWebhookEventDataModels(models: Model[], ctx: EmitterContext): GeneratedFile | null {
  const events = webhookEventDataModels(models, ctx);
  if (events.length === 0) return null;

  const lines: string[] = [];
  lines.push('module WorkOS');
  lines.push('  # The data model of each webhook event, by the type of the event.');
  lines.push('  # WorkOS::WebhookEvent reads this map to give the data of an event its type.');
  lines.push('  module WebhookEventDataModels');
  lines.push('    BY_EVENT = {');
  events.forEach(({ event, model }, index) => {
    const separator = index === events.length - 1 ? '' : ',';
    lines.push(`      ${rubyString(event)} => ${rubyString(`WorkOS::${className(model)}`)}${separator}`);
  });
  lines.push('    }.freeze');
  lines.push('  end');
  lines.push('end');

  return {
    path: WEBHOOK_EVENT_DATA_MODELS_PATH,
    content: lines.join('\n'),
    integrateTarget: true,
    overwriteExisting: true,
  };
}

/**
 * The test of the map: each value is the name of a model class of the SDK.
 * A name that is not a class does not raise in `WorkOS::WebhookEvent` (the
 * event gets a Hash), so only a test shows it.
 *
 * Returns null when the map is not written.
 */
export function generateWebhookEventDataModelsTest(models: Model[], ctx: EmitterContext): GeneratedFile | null {
  if (webhookEventDataModels(models, ctx).length === 0) return null;

  const lines: string[] = [];
  lines.push(`require 'test_helper'`);
  lines.push('');
  lines.push('class WebhookEventDataModelsTest < Minitest::Test');
  lines.push('  def test_each_event_has_a_model_class_of_the_sdk');
  lines.push('    WorkOS::WebhookEventDataModels::BY_EVENT.each do |event, model_name|');
  lines.push('      model = Object.const_get(model_name)');
  lines.push('');
  lines.push('      assert_operator model, :<, WorkOS::Types::BaseModel, "#{event} => #{model_name}"');
  lines.push('    end');
  lines.push('  end');
  lines.push('');
  lines.push('  def test_the_map_is_frozen');
  lines.push('    assert_predicate WorkOS::WebhookEventDataModels::BY_EVENT, :frozen?');
  lines.push('  end');
  lines.push('end');

  return {
    path: WEBHOOK_EVENT_DATA_MODELS_TEST_PATH,
    content: lines.join('\n'),
    integrateTarget: true,
    overwriteExisting: true,
  };
}
