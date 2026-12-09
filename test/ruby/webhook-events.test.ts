import { describe, it, expect } from 'vitest';
import type { ApiSpec, EmitterContext, Model, Service, TypeRef } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';
import { rubyEmitter } from '../../src/index.js';
import { enrichModelsForRuby, generateModels } from '../../src/ruby/models.js';
import {
  WEBHOOK_EVENT_DATA_MODELS_PATH,
  WEBHOOK_EVENT_DATA_MODELS_TEST_PATH,
  generateWebhookEventDataModels,
  generateWebhookEventDataModelsTest,
  webhookEventDataModels,
} from '../../src/ruby/webhook-events.js';

/**
 * The Ruby SDK gives the `data` of a webhook event its type from a map: the
 * type of the event to the class of the data. The map was a hand-written
 * list in `lib/workos/webhook_event.rb`, and it had 82 of the 151 events of
 * the spec. The emitter now writes the map from the event models.
 */

const str: TypeRef = { kind: 'primitive', type: 'string' };
const model = (name: string): TypeRef => ({ kind: 'model', name });

/** The envelope of one event: `id`, `event`, `created_at` and `data`. */
function envelope(name: string, event: string, data: TypeRef): Model {
  return {
    name,
    fields: [
      { name: 'object', type: { kind: 'literal', value: 'event' }, required: true },
      { name: 'id', type: str, required: true },
      { name: 'event', type: { kind: 'literal', value: event }, required: true },
      { name: 'data', type: data, required: true },
      { name: 'created_at', type: str, required: true },
    ],
  };
}

const dataModel = (name: string, field: string): Model => ({
  name,
  fields: [{ name: field, type: str, required: true }],
});

const models: Model[] = [
  envelope('VaultDataCreated', 'vault.data.created', model('VaultDataCreatedData')),
  dataModel('VaultDataCreatedData', 'kv_name'),
  // The data of an event can be a model that an operation returns too.
  envelope('UserCreated', 'user.created', model('User')),
  dataModel('User', 'email'),
  // A nullable data model is still that model.
  envelope('ApiKeyRevoked', 'api_key.revoked', { kind: 'nullable', inner: model('ApiKeyRevokedData') }),
  dataModel('ApiKeyRevokedData', 'key_id'),
  // No model for the data: the event keeps a Hash.
  envelope('RawThing', 'raw.thing', { kind: 'map', valueType: str }),
  // The base that the events share: `event` is each string, so it is no event.
  {
    name: 'EventSchema',
    fields: [
      { name: 'id', type: str, required: true },
      { name: 'event', type: str, required: true },
      { name: 'data', type: { kind: 'map', valueType: str }, required: true },
      { name: 'created_at', type: str, required: true },
    ],
  },
  // A literal `event` and no envelope fields: no event.
  {
    name: 'AuditLogAction',
    fields: [
      { name: 'event', type: { kind: 'literal', value: 'audit.action' }, required: true },
      { name: 'data', type: model('User'), required: true },
    ],
  },
];

const services: Service[] = [
  {
    name: 'UserManagement',
    operations: [
      {
        name: 'getUser',
        httpMethod: 'get',
        path: '/user_management/users/{id}',
        pathParams: [{ name: 'id', type: str, required: true }],
        queryParams: [],
        headerParams: [],
        response: model('User'),
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  },
];

function contextFor(specModels: Model[]): EmitterContext {
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: '',
    services,
    models: specModels,
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return { namespace: 'workos', namespacePascal: 'WorkOS', spec };
}

const ctx = contextFor(models);
const enriched = enrichModelsForRuby(models, []);

describe('ruby: the data model of each webhook event', () => {
  it('lists each event that has a data model, in the order of the event names', () => {
    expect(webhookEventDataModels(enriched, ctx)).toEqual([
      { event: 'api_key.revoked', model: 'ApiKeyRevokedData' },
      { event: 'user.created', model: 'User' },
      { event: 'vault.data.created', model: 'VaultDataCreatedData' },
    ]);
  });

  it('writes the map as a module that Zeitwerk loads from the name of the file', () => {
    const file = generateWebhookEventDataModels(enriched, ctx)!;
    expect(file.path).toBe('lib/workos/webhook_event_data_models.rb');
    expect(file.content).toBe(
      [
        'module WorkOS',
        '  # The data model of each webhook event, by the type of the event.',
        '  # WorkOS::WebhookEvent reads this map to give the data of an event its type.',
        '  module WebhookEventDataModels',
        '    BY_EVENT = {',
        '      "api_key.revoked" => "WorkOS::ApiKeyRevokedData",',
        '      "user.created" => "WorkOS::User",',
        '      "vault.data.created" => "WorkOS::VaultDataCreatedData"',
        '    }.freeze',
        '  end',
        'end',
      ].join('\n'),
    );
  });

  it('names the class that the model file of the data defines', () => {
    const file = generateWebhookEventDataModels(enriched, ctx)!;
    const modelFiles = generateModels(enriched, ctx);
    for (const [, className] of file.content.matchAll(/=> "WorkOS::(\w+)"/g)) {
      const definitions = modelFiles.filter((f) => new RegExp(`^  class ${className} < `, 'm').test(f.content));
      expect(definitions, className).toHaveLength(1);
    }
  });

  it('leaves out an event with data that is no model, the shared base, and a model that is no envelope', () => {
    const content = generateWebhookEventDataModels(enriched, ctx)!.content;
    expect(content).not.toContain('raw.thing');
    expect(content).not.toContain('EventSchema');
    expect(content).not.toContain('audit.action');
  });

  it('keeps the first model when two envelopes have one event type', () => {
    const twice = [...models, envelope('UserCreatedAgain', 'user.created', model('VaultDataCreatedData'))];
    const events = webhookEventDataModels(enrichModelsForRuby(twice, []), contextFor(twice));
    expect(events.filter((entry) => entry.event === 'user.created')).toEqual([
      { event: 'user.created', model: 'User' },
    ]);
  });

  it('writes no file and no test for a spec that has no event', () => {
    const noEvents = models.filter((m) => !m.fields.some((f) => f.name === 'created_at'));
    const noEventsCtx = contextFor(noEvents);
    expect(generateWebhookEventDataModels(enrichModelsForRuby(noEvents, []), noEventsCtx)).toBeNull();
    expect(generateWebhookEventDataModelsTest(enrichModelsForRuby(noEvents, []), noEventsCtx)).toBeNull();
  });

  it('writes a test that each name in the map is a model class of the SDK', () => {
    const file = generateWebhookEventDataModelsTest(enriched, ctx)!;
    expect(file.path).toBe('test/workos/test_webhook_event_data_models.rb');
    expect(file.content).toContain('class WebhookEventDataModelsTest < Minitest::Test');
    expect(file.content).toContain('WorkOS::WebhookEventDataModels::BY_EVENT.each do |event, model_name|');
    expect(file.content).toContain('assert_operator model, :<, WorkOS::Types::BaseModel');
  });

  it('is a part of the model files and the test files of the emitter', () => {
    const modelPaths = rubyEmitter.generateModels(models, ctx).map((f) => f.path);
    expect(modelPaths.filter((path) => path === WEBHOOK_EVENT_DATA_MODELS_PATH)).toHaveLength(1);
    const testPaths = rubyEmitter.generateTests(ctx.spec, ctx).map((f) => f.path);
    expect(testPaths.filter((path) => path === WEBHOOK_EVENT_DATA_MODELS_TEST_PATH)).toHaveLength(1);
  });
});

describe('ruby: the event map in a scoped run', () => {
  // A scoped run writes the model files of the selected models only. The map
  // names a class only when the file of that class exists after the run.
  const scoped = (prior: string[]): EmitterContext =>
    ({
      ...ctx,
      scopedServices: new Set(['UserManagement']),
      scopedModelNames: new Set(['User', 'UserCreated']),
      scopedEnumNames: new Set<string>(),
      priorTargetManifestPaths: new Set(prior),
    }) as EmitterContext;

  it('leaves out a new event of a service that the run does not write', () => {
    expect(webhookEventDataModels(enriched, scoped([]))).toEqual([{ event: 'user.created', model: 'User' }]);
  });

  it('keeps an event with a data model that is on disk from an earlier run', () => {
    const onDisk = generateModels(enriched, ctx)
      .map((f) => f.path)
      .filter((path) => path.endsWith('/vault_data_created_data.rb'));
    expect(onDisk).toHaveLength(1);
    expect(webhookEventDataModels(enriched, scoped(onDisk))).toEqual([
      { event: 'user.created', model: 'User' },
      { event: 'vault.data.created', model: 'VaultDataCreatedData' },
    ]);
  });
});
