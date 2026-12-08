import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateModels } from '../../src/python/models.js';
import { generateTests } from '../../src/python/tests.js';
import type { EmitterContext, ApiSpec, Service, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';

// A scoped run selects the `Widgets` mount and pulls in only `WidgetA`. The
// spec ALSO contains models belonging to the out-of-scope `Gadgets` service:
//   - GadgetBrandNew  : brand-new, NOT in the prior manifest  → must NOT be
//                       referenced by any aggregate (the ADDITION bug).
//   - GadgetOnDisk    : already on disk (recorded in the prior manifest) →
//                       must be RETAINED by the barrel.
// The prior manifest also records `gadget_renamed.py`, a per-model file for a
// model that the current spec no longer produces (renamed/removed) → must be
// RETAINED via a wholesale `import *` so stale out-of-scope code still resolves.
const services: Service[] = [
  {
    name: 'Widgets',
    operations: [
      {
        name: 'getWidget',
        httpMethod: 'get',
        path: '/widgets/{id}',
        pathParams: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'WidgetA' },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  },
  {
    name: 'Gadgets',
    operations: [
      {
        name: 'getGadgetBrandNew',
        httpMethod: 'get',
        path: '/gadgets/brand-new/{id}',
        pathParams: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'GadgetBrandNew' },
        errors: [],
        injectIdempotencyKey: false,
      },
      {
        name: 'getGadgetOnDisk',
        httpMethod: 'get',
        path: '/gadgets/on-disk/{id}',
        pathParams: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'GadgetOnDisk' },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  },
];

const models: Model[] = [
  {
    name: 'WidgetA',
    fields: [
      {
        name: 'id',
        type: { kind: 'primitive', type: 'string' },
        required: true,
      },
      {
        name: 'name',
        type: { kind: 'primitive', type: 'string' },
        required: true,
      },
    ],
  },
  {
    name: 'GadgetBrandNew',
    fields: [
      {
        name: 'id',
        type: { kind: 'primitive', type: 'string' },
        required: true,
      },
      {
        name: 'color',
        type: { kind: 'primitive', type: 'string' },
        required: true,
      },
    ],
  },
  {
    name: 'GadgetOnDisk',
    fields: [
      {
        name: 'id',
        type: { kind: 'primitive', type: 'string' },
        required: true,
      },
      {
        name: 'size',
        type: { kind: 'primitive', type: 'string' },
        required: true,
      },
    ],
  },
];

const spec: ApiSpec = {
  name: 'TestAPI',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services,
  models,
  enums: [],
  sdk: defaultSdkBehavior(),
};

// Scoped to the Widgets mount: only WidgetA is in-scope. The prior manifest
// records GadgetOnDisk's file plus a now-removed gadget_renamed.py file.
function scopedCtx(): EmitterContext {
  return {
    namespace: 'workos',
    namespacePascal: 'WorkOS',
    spec,
    scopedServices: new Set(['Widgets']),
    scopedModelNames: new Set(['WidgetA']),
    scopedEnumNames: new Set<string>(),
    priorTargetManifestPaths: new Set([
      'src/workos/widgets/models/widget_a.py',
      'src/workos/gadgets/models/gadget_on_disk.py',
      'src/workos/gadgets/models/gadget_renamed.py',
      // Fixtures live under tests/fixtures/ and are recorded in the manifest too;
      // the on-disk gadget's fixture is retained the same way its model file is.
      'tests/fixtures/widget_a.json',
      'tests/fixtures/gadget_on_disk.json',
    ]),
  } as EmitterContext;
}

describe('python scoped aggregates', () => {
  describe('models barrel (__init__.py)', () => {
    it('writes only the in-scope per-model file', () => {
      const files = generateModels(models, scopedCtx());
      const modelFiles = files.filter((f) => f.path.endsWith('.py') && f.path.includes('/models/'));
      const writtenModelFiles = modelFiles.filter((f) => !f.path.endsWith('__init__.py'));
      // Only WidgetA's file is emitted; the two out-of-scope gadget files are not.
      expect(writtenModelFiles.map((f) => f.path)).toEqual(['src/workos/widgets/models/widget_a.py']);
    });

    it('does NOT reference a brand-new out-of-scope model in any barrel (ADDITION fix)', () => {
      const files = generateModels(models, scopedCtx());
      const barrels = files.filter((f) => f.path.endsWith('__init__.py'));
      for (const barrel of barrels) {
        expect(barrel.content).not.toContain('GadgetBrandNew');
        expect(barrel.content).not.toContain('gadget_brand_new');
      }
    });

    it('RETAINS an on-disk out-of-scope model in its barrel (no dangling drop)', () => {
      const files = generateModels(models, scopedCtx());
      const gadgetBarrel = files.find((f) => f.path === 'src/workos/gadgets/models/__init__.py');
      expect(gadgetBarrel).toBeDefined();
      // GadgetOnDisk is still in the spec but out of scope; its file already
      // exists on disk (prior manifest), so the barrel keeps re-exporting it.
      expect(gadgetBarrel!.content).toContain('from .gadget_on_disk import GadgetOnDisk as GadgetOnDisk');
    });

    it('RETAINS a renamed/removed on-disk file via wholesale import (REMOVAL fix)', () => {
      const files = generateModels(models, scopedCtx());
      const gadgetBarrel = files.find((f) => f.path === 'src/workos/gadgets/models/__init__.py');
      expect(gadgetBarrel).toBeDefined();
      // gadget_renamed.py is on disk (prior manifest) but no longer produced by
      // the spec; retain it wholesale so stale out-of-scope imports resolve.
      expect(gadgetBarrel!.content).toContain('from .gadget_renamed import *  # noqa: F401,F403');
    });

    it('still references the in-scope model in its own barrel', () => {
      const files = generateModels(models, scopedCtx());
      const widgetBarrel = files.find((f) => f.path === 'src/workos/widgets/models/__init__.py');
      expect(widgetBarrel).toBeDefined();
      expect(widgetBarrel!.content).toContain('from .widget_a import WidgetA as WidgetA');
    });
  });

  describe('round-trip test + fixtures', () => {
    // A scoped run regenerates the SELECTED service's per-dir round-trip file in
    // lockstep with its models, covering ONLY in-scope models, and leaves
    // out-of-scope services' files untouched (not emitted → scoped no-prune
    // keeps them). This replaces the old wholesale skip that left one shared
    // file asserting the old shape of a just-regenerated model.
    it('emits the selected service dir round-trip file covering only in-scope models', () => {
      const files = generateTests(spec, scopedCtx());
      const widgetRoundTrip = files.find((f) => f.path === 'tests/test_widgets_models_round_trip.py');
      expect(widgetRoundTrip).toBeDefined();
      expect(widgetRoundTrip!.content).toContain('def test_widget_a_round_trip(self):');
      expect(widgetRoundTrip!.content).toContain('from workos.widgets.models import WidgetA');
      // The out-of-scope gadget models get no test — their untouched on-disk
      // models are never asserted against with a fresh (possibly drifted) fixture.
      expect(widgetRoundTrip!.content).not.toContain('GadgetBrandNew');
      expect(widgetRoundTrip!.content).not.toContain('GadgetOnDisk');
    });

    it('does NOT emit a round-trip file for an out-of-scope service dir', () => {
      const files = generateTests(spec, scopedCtx());
      expect(files.find((f) => f.path === 'tests/test_gadgets_models_round_trip.py')).toBeUndefined();
    });

    it('does not resurrect the pre-split monolith when it is absent from disk', () => {
      const files = generateTests(spec, scopedCtx());
      expect(files.find((f) => f.path === 'tests/test_models_round_trip.py')).toBeUndefined();
    });

    it('overwrites the pre-split monolith with an inert placeholder while it is still on disk', () => {
      const ctx = scopedCtx();
      ctx.priorTargetManifestPaths!.add('tests/test_models_round_trip.py');
      const files = generateTests(spec, ctx);
      const legacy = files.find((f) => f.path === 'tests/test_models_round_trip.py');
      expect(legacy).toBeDefined();
      expect(legacy!.content).toContain('moved to per-service');
      // Inert: no test classes or functions, so it passes as it awaits pruning.
      expect(legacy!.content).not.toContain('class Test');
      expect(legacy!.content).not.toContain('def test_');
    });

    it('emits a fixture ONLY for the selected in-scope model', () => {
      const files = generateTests(spec, scopedCtx());
      // The selected service's model gets its fixture.
      expect(files.find((f) => f.path === 'tests/fixtures/widget_a.json')).toBeDefined();
      // No fixture for the brand-new out-of-scope model.
      expect(files.find((f) => f.path === 'tests/fixtures/gadget_brand_new.json')).toBeUndefined();
      // The on-disk out-of-scope model is NOT re-fixtured: minimal scoped
      // generation leaves every other service's fixtures untouched on disk,
      // even ones recorded in the prior manifest.
      expect(files.find((f) => f.path === 'tests/fixtures/gadget_on_disk.json')).toBeUndefined();
    });
  });

  describe('full (non-scoped) run is unaffected', () => {
    it('references every model in its barrel and round-trip test', () => {
      const fullCtx: EmitterContext = {
        namespace: 'workos',
        namespacePascal: 'WorkOS',
        spec,
      };
      const modelFiles = generateModels(models, fullCtx);
      const gadgetBarrel = modelFiles.find((f) => f.path === 'src/workos/gadgets/models/__init__.py');
      expect(gadgetBarrel!.content).toContain('GadgetBrandNew');
      expect(gadgetBarrel!.content).toContain('GadgetOnDisk');
      // No retention import on a full run.
      expect(gadgetBarrel!.content).not.toContain('import *');

      const testFiles = generateTests(spec, fullCtx);
      // Full run emits a per-dir round-trip file for every service dir.
      const roundTrip = testFiles.find((f) => f.path === 'tests/test_gadgets_models_round_trip.py');
      expect(roundTrip!.content).toContain('GadgetBrandNew');
      expect(testFiles.find((f) => f.path === 'tests/fixtures/gadget_brand_new.json')).toBeDefined();
    });
  });

  // A service the spec just added that the SDK has never generated (no files in
  // the prior manifest) and that this scoped run did not select must not get a
  // stray empty `<svc>/models/__init__.py`. Without the guard the empty-barrel
  // pass — which walks the full spec — would materialize one, leaving an "Agents"
  // package in a Pipes-only PR.
  // Regression guard: a dir's aggregate round-trip file is regenerated because
  // ONE of its models is in scope, then must NOT be overwritten with only that
  // in-scope subset — the dir's other models, out of scope this run but still
  // present on disk (model + fixture untouched, never pruned), must keep their
  // round-trip coverage. This is the scoped-drop bug: a real batch scoped to
  // user_management deleted ~330 round-trip tests for on-disk event models
  // (SessionCreated, InvitationCreated, ...) that share the user_management dir.
  describe('round-trip coverage retention for same-dir out-of-scope models', () => {
    const mkOp = (name: string, path: string, model: string) => ({
      name,
      httpMethod: 'get' as const,
      path,
      pathParams: [
        {
          name: 'id',
          type: { kind: 'primitive' as const, type: 'string' as const },
          required: true,
        },
      ],
      queryParams: [],
      headerParams: [],
      response: { kind: 'model' as const, name: model },
      errors: [],
      injectIdempotencyKey: false,
    });
    const localModels: Model[] = [
      // In scope this run.
      {
        name: 'WidgetA',
        fields: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
      // Out of scope this run, but its model + fixture are on disk (prior manifest).
      {
        name: 'WidgetLegacy',
        fields: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
      // Out of scope AND brand-new (no fixture on disk) → nothing to test.
      {
        name: 'WidgetBrandNew',
        fields: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
    ];
    const localSpec: ApiSpec = {
      name: 'TestAPI',
      version: '1.0.0',
      baseUrl: 'https://api.workos.com',
      services: [
        {
          name: 'Widgets',
          operations: [
            mkOp('getWidget', '/widgets/{id}', 'WidgetA'),
            mkOp('getWidgetLegacy', '/widgets/legacy/{id}', 'WidgetLegacy'),
            mkOp('getWidgetBrandNew', '/widgets/brand-new/{id}', 'WidgetBrandNew'),
          ],
        },
      ],
      models: localModels,
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    // Scoped to Widgets; only WidgetA is regenerated this run. The prior manifest
    // records WidgetLegacy's model + fixture (left untouched on disk), but NOT
    // WidgetBrandNew's.
    const RT_PATH = 'tests/test_widgets_models_round_trip.py';
    const mkCtx = (outputDir: string) =>
      ({
        namespace: 'workos',
        namespacePascal: 'WorkOS',
        spec: localSpec,
        outputDir,
        scopedServices: new Set(['Widgets']),
        scopedModelNames: new Set(['WidgetA']),
        scopedEnumNames: new Set<string>(),
        priorTargetManifestPaths: new Set([
          RT_PATH,
          'src/workos/widgets/models/widget_a.py',
          'src/workos/widgets/models/widget_legacy.py',
          'tests/fixtures/widget_a.json',
          'tests/fixtures/widget_legacy.json',
        ]),
      }) as EmitterContext;

    /** Seed a prior round-trip file carrying a model's method group. */
    const seedPrior = (methodBody: string[], imports = 'WidgetLegacy'): string => {
      const outputDir = mkdtempSync(join(tmpdir(), 'oagen-py-rt-'));
      const abs = join(outputDir, RT_PATH);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(
        abs,
        [
          '"""Model round-trip tests: from_dict(to_dict()) preserves data."""',
          '',
          'import pytest',
          '',
          'from tests.generated_helpers import load_fixture',
          '',
          `from workos.widgets.models import ${imports}`,
          '',
          '',
          'class TestModelRoundTrip:',
          '',
          ...methodBody,
          '',
        ].join('\n'),
      );
      return outputDir;
    };

    it('RETAINS the out-of-scope on-disk model and excludes the brand-new one', () => {
      // The out-of-scope model's coverage is carried over from the prior on-disk
      // file, so seed one — with a `legacy_only` assertion the current spec
      // wouldn't produce, proving the group is frozen rather than re-rendered.
      const outputDir = seedPrior([
        '    def test_widget_legacy_round_trip(self):',
        '        data = load_fixture("widget_legacy.json")',
        '        instance = WidgetLegacy.from_dict(data)',
        '        serialized = instance.to_dict()',
        '        assert serialized == data',
        '        assert "legacy_only" not in serialized',
      ]);

      const files = generateTests(localSpec, mkCtx(outputDir));
      const rt = files.find((f) => f.path === RT_PATH);
      expect(rt).toBeDefined();
      // In-scope model is covered, refreshed from the current spec.
      expect(rt!.content).toContain('def test_widget_a_round_trip(self):');
      // Out-of-scope model still on disk → coverage retained (the regression),
      // frozen to its prior group, with its import carried over.
      expect(rt!.content).toContain('def test_widget_legacy_round_trip(self):');
      expect(rt!.content).toContain('WidgetLegacy');
      expect(rt!.content).toContain('assert "legacy_only" not in serialized');
      // Out-of-scope model with no on-disk fixture → no test, no dangling import.
      expect(rt!.content).not.toContain('WidgetBrandNew');

      rmSync(outputDir, { recursive: true, force: true });
    });

    it.each(['WidgetRenamed', '(WidgetRenamed,)', '(\n    WidgetRenamed,\n    WidgetUnused,\n)'])(
      'retains imports for a removed model from %s',
      (imports) => {
        const method = [
          '    def test_widget_renamed_round_trip(self):',
          '        assert WidgetRenamed.from_dict({"id": "legacy"}).to_dict() == {"id": "legacy"}',
        ];
        const outputDir = seedPrior(method, imports);
        try {
          const ctx = mkCtx(outputDir);
          ctx.priorTargetManifestPaths!.add('src/workos/widgets/models/widget_renamed.py');
          const rt = generateTests(localSpec, ctx).find((f) => f.path === RT_PATH);
          expect(rt!.content).toContain(method.join('\n'));
          expect(rt!.content).toContain('from workos.widgets.models import WidgetA, WidgetRenamed');
          expect(rt!.content).not.toContain('WidgetUnused');
        } finally {
          rmSync(outputDir, { recursive: true, force: true });
        }
      },
    );

    it.each([
      { scope: ['WidgetA', 'WidgetLegacy'], moved: true },
      { scope: ['WidgetLegacy'], moved: true },
      { scope: ['WidgetA'], moved: false },
      { scope: [], moved: false },
    ])('reconciles a model moving to another service with scope $scope', ({ scope, moved }) => {
      const outputDir = seedPrior(
        ['    def test_widget_legacy_round_trip(self):', '        assert WidgetLegacy.from_dict({"id": "legacy"})'],
        '(\n    WidgetLegacy,\n)',
      );
      try {
        const movedSpec: ApiSpec = {
          ...localSpec,
          services: [
            { name: 'Gadgets', operations: [mkOp('getSharedWidget', '/gadgets/{id}', 'WidgetLegacy')] },
            ...localSpec.services,
          ],
        };
        const ctx = { ...mkCtx(outputDir), spec: movedSpec, scopedModelNames: new Set(scope) };
        const files = generateTests(movedSpec, ctx);
        const oldFile = files.find((f) => f.path === RT_PATH);
        const newFile = files.find((f) => f.path === 'tests/test_gadgets_models_round_trip.py');
        if (scope.length === 0) {
          expect(oldFile).toBeUndefined();
          expect(newFile).toBeUndefined();
          return;
        }
        expect(oldFile).toBeDefined();
        if (moved) {
          expect(oldFile!.content).not.toContain('WidgetLegacy');
          expect(oldFile!.content).not.toContain('test_widget_legacy_');
          expect(newFile!.content).toContain('def test_widget_legacy_round_trip(self):');
          expect(newFile!.content).toContain('from workos.gadgets.models import WidgetLegacy');
        } else {
          expect(oldFile!.content).toContain('from workos.widgets.models import WidgetA, WidgetLegacy');
          expect(oldFile!.content).toContain('assert WidgetLegacy.from_dict({"id": "legacy"})');
          expect(newFile).toBeUndefined();
        }
      } finally {
        rmSync(outputDir, { recursive: true, force: true });
      }
    });

    it.each([false, true])(
      'preserves service-local coverage across normalized-name collisions (active dir: %s)',
      (activeDir) => {
        const method = [
          '    def test_widget_legacy_round_trip(self):',
          '        assert WidgetLegacy.from_dict({"id": "legacy"})',
        ];
        const outputDir = seedPrior(method, '(\n    WidgetLegacy,\n)');
        try {
          const collisionSpec: ApiSpec = {
            ...localSpec,
            services: [
              ...localSpec.services,
              { name: 'Gadgets', operations: [mkOp('getGadget', '/gadgets/{id}', 'widget_legacy')] },
            ],
            models: [
              ...localModels,
              {
                name: 'widget_legacy',
                fields: [{ name: 'other_id', type: { kind: 'primitive', type: 'string' }, required: true }],
              },
            ],
          };
          const ctx = {
            ...mkCtx(outputDir),
            spec: collisionSpec,
            scopedServices: new Set(activeDir ? ['Widgets', 'Gadgets'] : ['Gadgets']),
            scopedModelNames: new Set(activeDir ? ['WidgetA', 'widget_legacy'] : ['widget_legacy']),
          };
          const modelFiles = generateModels(collisionSpec.models, ctx).map((file) => file.path);
          expect(modelFiles).toContain('src/workos/gadgets/models/widget_legacy.py');
          expect(modelFiles).not.toContain('src/workos/widgets/models/widget_legacy.py');
          const files = generateTests(collisionSpec, ctx);
          const oldFile = files.find((f) => f.path === RT_PATH);
          if (activeDir) {
            expect(oldFile!.content).toContain(method.join('\n'));
            expect(oldFile!.content).toContain('from workos.widgets.models import WidgetA, WidgetLegacy');
            expect(oldFile!.content).not.toContain('other_id');
          } else {
            expect(oldFile).toBeUndefined();
          }
        } finally {
          rmSync(outputDir, { recursive: true, force: true });
        }
      },
    );

    it('freezes an out-of-scope group instead of re-synthesizing payloads from the current spec', () => {
      // The bug: the payload assertions below are synthesized from the CURRENT
      // spec, but an out-of-scope model's `.py` was NOT regenerated this run —
      // so a spec-added field landed in `data` while `to_dict()` never emits it
      // (`KeyError`). Re-rendering must not happen; the prior group stands.
      const drifted: ApiSpec = {
        ...localSpec,
        models: localModels.map((m) =>
          m.name === 'WidgetLegacy'
            ? {
                ...m,
                fields: [
                  ...m.fields,
                  // Added to the spec after the on-disk model was last written.
                  {
                    name: 'waitlist_id',
                    type: {
                      kind: 'nullable' as const,
                      inner: {
                        kind: 'primitive' as const,
                        type: 'string' as const,
                      },
                    },
                    required: false,
                  },
                ],
              }
            : m,
        ),
      };

      // A FULL run does pick the new field up — it regenerates the model too.
      const fullRt = generateTests(drifted, {
        namespace: 'workos',
        namespacePascal: 'WorkOS',
        spec: drifted,
      } as EmitterContext).find((f) => f.path === RT_PATH);
      expect(fullRt!.content).toContain('waitlist_id');

      const outputDir = seedPrior([
        '    def test_widget_legacy_round_trip(self):',
        '        data = load_fixture("widget_legacy.json")',
        '        instance = WidgetLegacy.from_dict(data)',
        '        serialized = instance.to_dict()',
        '        assert serialized == data',
      ]);
      const scopedCtx = {
        ...mkCtx(outputDir),
        spec: drifted,
      } as EmitterContext;
      const rt = generateTests(drifted, scopedCtx).find((f) => f.path === RT_PATH);
      // Coverage retained...
      expect(rt!.content).toContain('def test_widget_legacy_round_trip(self):');
      // ...but the spec-added field is NOT asserted against the untouched model.
      expect(rt!.content).not.toContain('waitlist_id');

      rmSync(outputDir, { recursive: true, force: true });
    });

    describe('prior signatures ruff wrapped past the line length', () => {
      // The prior file is ruff-formatted. A model name this long pushes
      // `    def test_<name>_round_trip(self):` past 88 columns, so ruff splits
      // the signature after the opening parenthesis.
      const LONG = 'WidgetWithAnExtraordinarilyLongNameThatRuffWrapsOntoThreeLines';
      const LONG_KEY = 'widget_with_an_extraordinarily_long_name_that_ruff_wraps_onto_three_lines';
      const wrappedDef = (method: string) => [`    def test_${method}(`, '        self,', '    ):'];
      const count = (content: string, needle: string) => content.split(needle).length - 1;

      const longSpec: ApiSpec = {
        ...localSpec,
        services: [
          {
            name: 'Widgets',
            operations: [...localSpec.services[0].operations, mkOp('getWidgetLong', '/widgets/long/{id}', LONG)],
          },
        ],
        models: [
          ...localModels,
          {
            name: LONG,
            fields: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
          },
        ],
      };
      // The long-named model's file and fixture are already on disk.
      const mkLongCtx = (outputDir: string, scopedModelNames: string[]) => {
        const ctx = {
          ...mkCtx(outputDir),
          spec: longSpec,
          scopedModelNames: new Set(scopedModelNames),
        } as EmitterContext;
        ctx.priorTargetManifestPaths!.add(`src/workos/widgets/models/${LONG_KEY}.py`);
        ctx.priorTargetManifestPaths!.add(`tests/fixtures/${LONG_KEY}.json`);
        return ctx;
      };

      it('emits an in-scope model once when its frozen neighbor precedes it', () => {
        // WidgetLegacy is out of scope (frozen); the long-named model is in
        // scope (re-rendered). Its stale prior group must be replaced, not
        // kept at the tail of WidgetLegacy's group next to the fresh one.
        const outputDir = seedPrior(
          [
            '    def test_widget_legacy_round_trip(self):',
            '        data = load_fixture("widget_legacy.json")',
            '        assert "legacy_only" not in WidgetLegacy.from_dict(data).to_dict()',
            '',
            ...wrappedDef(`${LONG_KEY}_round_trip`),
            `        data = load_fixture("${LONG_KEY}.json")`,
            `        assert "stale_long_copy" not in ${LONG}.from_dict(data).to_dict()`,
            '',
            ...wrappedDef(`${LONG_KEY}_minimal_payload`),
            `        assert ${LONG}.from_dict({"id": "stale"}).to_dict() is not None`,
          ],
          `WidgetLegacy, ${LONG}`,
        );
        try {
          const rt = generateTests(longSpec, mkLongCtx(outputDir, ['WidgetA', LONG])).find((f) => f.path === RT_PATH);
          expect(count(rt!.content, `def test_${LONG_KEY}_round_trip(`)).toBe(1);
          expect(count(rt!.content, `def test_${LONG_KEY}_minimal_payload(`)).toBe(1);
          expect(rt!.content).not.toContain('stale_long_copy');
          // The frozen neighbor keeps its own group.
          expect(rt!.content).toContain('assert "legacy_only" not in WidgetLegacy.from_dict(data).to_dict()');
        } finally {
          rmSync(outputDir, { recursive: true, force: true });
        }
      });

      it('retains an out-of-scope model when its in-scope neighbor precedes it', () => {
        // WidgetA is in scope (re-rendered); the long-named model is out of
        // scope but still on disk, so its prior group is frozen verbatim.
        const longGroup = [
          ...wrappedDef(`${LONG_KEY}_round_trip`),
          `        data = load_fixture("${LONG_KEY}.json")`,
          `        assert "long_only" not in ${LONG}.from_dict(data).to_dict()`,
        ];
        const outputDir = seedPrior(
          [
            '    def test_widget_a_round_trip(self):',
            '        data = load_fixture("widget_a.json")',
            '        assert "stale_widget_a_copy" not in WidgetA.from_dict(data).to_dict()',
            '',
            ...longGroup,
          ],
          `WidgetA, ${LONG}`,
        );
        try {
          const rt = generateTests(longSpec, mkLongCtx(outputDir, ['WidgetA'])).find((f) => f.path === RT_PATH);
          expect(rt!.content).toContain(longGroup.join('\n'));
          expect(rt!.content).toContain(`from workos.widgets.models import WidgetA, ${LONG}`);
          expect(rt!.content).not.toContain('stale_widget_a_copy');
        } finally {
          rmSync(outputDir, { recursive: true, force: true });
        }
      });

      it('retains a removed dispatcher when an in-scope model retires the group before it', () => {
        // WidgetA used to be a dispatcher and is in scope, so its prior
        // dispatch group is retired. The group after it belongs to a model the
        // spec no longer produces (its file is untouched on disk) and must be
        // carried over on its own, not retired along with WidgetA's.
        const removedGroup = [
          ...wrappedDef(`${LONG_KEY}_removed_dispatches_known_variant`),
          `        data = load_fixture("widget_a.json")`,
          `        assert isinstance(${LONG}Removed.from_dict(data), WidgetA)`,
        ];
        const outputDir = seedPrior(
          [
            '    def test_widget_a_round_trip(self):',
            '        assert WidgetA.from_dict({"id": "a"}).to_dict() == {"id": "a"}',
            '',
            '',
            'class TestDiscriminatorDispatch:',
            '',
            '    def test_widget_a_dispatches_known_variant(self):',
            '        assert "stale_widget_a_dispatch" not in WidgetA.from_dict({"id": "a"}).to_dict()',
            '',
            ...removedGroup,
          ],
          `WidgetA, ${LONG}Removed`,
        );
        try {
          const rt = generateTests(localSpec, mkCtx(outputDir)).find((f) => f.path === RT_PATH);
          expect(rt!.content).toContain(removedGroup.join('\n'));
          expect(rt!.content).toContain(`from workos.widgets.models import WidgetA, ${LONG}Removed`);
          expect(rt!.content).not.toContain('stale_widget_a_dispatch');
        } finally {
          rmSync(outputDir, { recursive: true, force: true });
        }
      });
    });
  });

  describe('brand-new out-of-scope service gets no empty models barrel', () => {
    const localServices: Service[] = [
      {
        name: 'Widgets',
        operations: [
          {
            name: 'getWidget',
            httpMethod: 'get',
            path: '/widgets/{id}',
            pathParams: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'WidgetA' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
      {
        name: 'Agents',
        operations: [
          {
            name: 'getAgent',
            httpMethod: 'get',
            path: '/agents/{id}',
            pathParams: [
              {
                name: 'id',
                type: { kind: 'primitive', type: 'string' },
                required: true,
              },
            ],
            queryParams: [],
            headerParams: [],
            response: { kind: 'model', name: 'AgentThing' },
            errors: [],
            injectIdempotencyKey: false,
          },
        ],
      },
    ];
    const localModels: Model[] = [
      {
        name: 'WidgetA',
        fields: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
      {
        name: 'AgentThing',
        // Shaped unlike WidgetA on purpose: identical shapes would make WidgetA
        // an alias of AgentThing, and a scoped run then has to write the
        // canonical its alias imports — which is a different test.
        fields: [
          {
            name: 'id',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
          {
            name: 'name',
            type: { kind: 'primitive', type: 'string' },
            required: true,
          },
        ],
      },
    ];
    const localSpec: ApiSpec = {
      name: 'TestAPI',
      version: '1.0.0',
      baseUrl: 'https://api.workos.com',
      services: localServices,
      models: localModels,
      enums: [],
      sdk: defaultSdkBehavior(),
    };
    // Scoped to Widgets; the prior manifest has no record of Agents at all.
    const ctx = {
      namespace: 'workos',
      namespacePascal: 'WorkOS',
      spec: localSpec,
      scopedServices: new Set(['Widgets']),
      scopedModelNames: new Set(['WidgetA']),
      scopedEnumNames: new Set<string>(),
      priorTargetManifestPaths: new Set(['src/workos/widgets/models/widget_a.py']),
    } as EmitterContext;

    it('skips the empty barrel for the never-generated, out-of-scope service', () => {
      const files = generateModels(localModels, ctx);
      expect(files.find((f) => f.path === 'src/workos/agents/models/__init__.py')).toBeUndefined();
      // The selected service's barrel is still produced.
      expect(files.find((f) => f.path === 'src/workos/widgets/models/__init__.py')).toBeDefined();
    });
  });
});
