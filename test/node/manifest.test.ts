import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ApiSpec, EmitterContext, Operation, OperationsMap, Service } from '@workos/oagen';
import { defaultSdkBehavior, generate } from '@workos/oagen';
import { initTempRepo } from '../shared/git.js';
import { buildOperationsMap, clientAccessorsIn, type SdkMembers } from '../../src/node/manifest.js';
import { classesThatMergeExtends, classMethodsIn } from '../../src/node/live-surface.js';
import { nodeEmitter } from '../../src/node/index.js';

function operation(name: string, httpMethod: Operation['httpMethod'], opPath: string): Operation {
  return {
    name,
    httpMethod,
    path: opPath,
    pathParams: [],
    queryParams: [],
    headerParams: [],
    response: { kind: 'primitive', type: 'unknown' },
    errors: [],
    injectIdempotencyKey: false,
  };
}

const listOrganizations = operation('listOrganizations', 'get', '/organizations');
const createOrganization = operation('createOrganization', 'post', '/organizations');
const listConfigurations = operation(
  'listOrganizationDataIntegrationConfigurations',
  'get',
  '/organizations/{organizationId}/data_integration_configurations',
);
const authenticate = operation('createAuthenticate', 'post', '/user_management/authenticate');

const organizations: Service = {
  name: 'Organizations',
  operations: [listOrganizations, createOrganization, listConfigurations],
};
const userManagement: Service = { name: 'UserManagement', operations: [authenticate] };

const spec: ApiSpec = {
  name: 'Test',
  version: '1.0.0',
  baseUrl: 'https://api.workos.com',
  services: [organizations, userManagement],
  models: [],
  enums: [],
  sdk: defaultSdkBehavior(),
};

const ctx: EmitterContext = {
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec,
  resolvedOperations: [
    {
      operation: listOrganizations,
      service: organizations,
      methodName: 'list_organizations',
      mountOn: 'Organizations',
    },
    {
      operation: createOrganization,
      service: organizations,
      methodName: 'create_organization',
      mountOn: 'Organizations',
    },
    {
      operation: listConfigurations,
      service: organizations,
      methodName: 'list_organization_data_integration_configurations',
      mountOn: 'Pipes',
    },
    {
      operation: authenticate,
      service: userManagement,
      methodName: 'create_authenticate',
      mountOn: 'UserManagement',
      wrappers: [{ name: 'authenticate_with_password' }, { name: 'authenticate_with_code' }],
    },
    // The map reads only the names of a resolved operation.
  ] as unknown as EmitterContext['resolvedOperations'],
};

const members = (accessors: Record<string, string>, methods: Record<string, string[]>): SdkMembers => ({
  accessors: new Map(Object.entries(accessors)),
  methods: new Map(Object.entries(methods).map(([name, names]) => [name, new Set(names)])),
});

describe('node buildOperationsMap', () => {
  it('records the client accessor and the method of each operation', () => {
    expect(buildOperationsMap(spec, ctx)).toEqual({
      'GET /organizations': { sdkMethod: 'listOrganizations', service: 'organizations' },
      'POST /organizations': { sdkMethod: 'createOrganization', service: 'organizations' },
      // The operation mounts on another class than the rest of its service.
      'GET /organizations/{organizationId}/data_integration_configurations': {
        sdkMethod: 'listOrganizationDataIntegrationConfigurations',
        service: 'pipes',
      },
      // The emitter keeps the method of the operation beside its wrappers.
      'POST /user_management/authenticate': { sdkMethod: 'createAuthenticate', service: 'userManagement' },
    });
  });

  it('keeps only the names that the SDK has after the run', () => {
    const sdk = members(
      { organizations: 'Organizations', userManagement: 'UserManagement' },
      {
        // The hand-written class has no method for `POST /organizations`.
        Organizations: ['listOrganizations'],
        // The client has no `pipes` accessor, so a caller cannot reach this class.
        Pipes: ['listOrganizationDataIntegrationConfigurations'],
        UserManagement: ['authenticateWithPassword', 'authenticateWithCode'],
      },
    );

    expect(buildOperationsMap(spec, ctx, sdk)).toEqual({
      'GET /organizations': { sdkMethod: 'listOrganizations', service: 'organizations' },
      // The class has the wrappers and not the method of the operation.
      'POST /user_management/authenticate': [
        { sdkMethod: 'authenticateWithPassword', service: 'userManagement' },
        { sdkMethod: 'authenticateWithCode', service: 'userManagement' },
      ],
    });
  });

  it('records one wrapper as a plain entry and prefers the method of the operation', () => {
    const one = members({ userManagement: 'UserManagement' }, { UserManagement: ['authenticateWithCode'] });
    expect(buildOperationsMap(spec, ctx, one)).toEqual({
      'POST /user_management/authenticate': { sdkMethod: 'authenticateWithCode', service: 'userManagement' },
    });

    const all = members(
      { userManagement: 'UserManagement' },
      { UserManagement: ['createAuthenticate', 'authenticateWithPassword', 'authenticateWithCode'] },
    );
    expect(buildOperationsMap(spec, ctx, all)).toEqual({
      'POST /user_management/authenticate': { sdkMethod: 'createAuthenticate', service: 'userManagement' },
    });
  });

  it('follows the class that the accessor returns, not the name of the service', () => {
    // The client names the accessor `organizations`, and it returns another class.
    const sdk = members({ organizations: 'LegacyOrganizations' }, { Organizations: ['listOrganizations'] });
    expect(buildOperationsMap(spec, ctx, sdk)).toEqual({});
  });
});

describe('clientAccessorsIn', () => {
  it('reads each form of a service accessor', () => {
    const text = [
      'export class WorkOS {',
      '  readonly baseURL: string;',
      '  private readonly hasApiKey: boolean;',
      '  readonly actions: Actions;',
      '  readonly sso = new SSO(this);',
      '  readonly userManagement: UserManagement;',
      '  get vault(): Vault {',
      '    return this.lazyVault;',
      '  }',
      '  get version() {',
      "    return '1.0.0';",
      '  }',
      '}',
    ].join('\n');

    expect([...clientAccessorsIn(text)]).toEqual([
      ['actions', 'Actions'],
      ['sso', 'SSO'],
      ['userManagement', 'UserManagement'],
      ['vault', 'Vault'],
    ]);
  });
});

describe('classMethodsIn', () => {
  it('reads the public methods of a class whose comments hold braces', () => {
    const text = [
      'export class Sso {',
      '  constructor(private readonly workos: WorkOS) {}',
      '',
      '  /**',
      '   * @returns {Promise<Profile>}',
      '   * @example { "unbalanced": "}"',
      '   */',
      '  async getProfile(id: string): Promise<Profile> {',
      '    const path = `/sso/${id}`;',
      '    return deserializeProfile(await this.workos.get(path));',
      '  }',
      '',
      '  async getProfileAndToken<T extends Record<string, unknown> = UnknownRecord>(',
      '    options: Options,',
      '  ): Promise<ProfileAndToken<T>> {',
      '    return this.exchange(options);',
      '  }',
      '',
      '  getAuthorizationUrl(options: Options): string {',
      "    return '';",
      '  }',
      '',
      '  private exchange(options: Options) {',
      '    return options;',
      '  }',
      '',
      '  get name() {',
      "    return 'sso';",
      '  }',
      '}',
      '',
      'export class Other {',
      '  async list() {}',
      '}',
    ].join('\n');

    expect(classMethodsIn(text)).toEqual(
      new Map([
        ['Sso', new Set(['getProfile', 'getProfileAndToken', 'getAuthorizationUrl'])],
        ['Other', new Set(['list'])],
      ]),
    );
  });
});

describe('classesThatMergeExtends', () => {
  const existing = [
    'export class WorkOS {',
    '  readonly sso = new SSO(this);',
    '}',
    '',
    'export class Sso {',
    '  constructor(private readonly workos: WorkOS) {}',
    '}',
  ].join('\n');
  const generated = [
    'export class WorkOS {',
    '  readonly widgets = new Widgets(this);',
    '}',
    '',
    'export class Sso {',
    '  async getProfile() {',
    "    return this.workos.get('/sso/profile');",
    '  }',
    '}',
    '',
    'export class Widgets {',
    '  async list() {}',
    '}',
  ].join('\n');

  it('keeps a class that the two texts declare when no member refers to this.<name>', () => {
    // `Sso` refers to `this.workos`, and the existing text does not declare `Widgets`.
    expect(classesThatMergeExtends(existing, generated)).toBe(
      ['export class WorkOS {', '  readonly widgets = new Widgets(this);', '}'].join('\n'),
    );
  });

  it('keeps no class when the existing text has an ignore region', () => {
    const withRegion = existing.replace(
      '  readonly sso = new SSO(this);',
      ['  // @oagen-ignore-start', '  readonly sso = new SSO(this);', '  // @oagen-ignore-end'].join('\n'),
    );
    expect(classesThatMergeExtends(withRegion, generated)).toBe('');
  });
});

/** Write `lines` to the file at `relPath` of `root`. */
function writeLines(root: string, relPath: string, lines: string[]): void {
  const filePath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, [...lines, ''].join('\n'));
}

/** The members that the SDK at `root` has on disk: the source of truth for a manifest. */
function membersOnDisk(root: string): SdkMembers {
  const methods = new Map<string, Set<string>>();
  const read = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) read(entryPath);
      else if (entry.name.endsWith('.ts')) {
        for (const [name, found] of classMethodsIn(fs.readFileSync(entryPath, 'utf8'))) methods.set(name, found);
      }
    }
  };
  read(path.join(root, 'src'));
  return { accessors: clientAccessorsIn(fs.readFileSync(path.join(root, 'src', 'workos.ts'), 'utf8')), methods };
}

/** The operations map that the engine wrote to the manifest of `root`. */
function manifestOperations(root: string): OperationsMap {
  return JSON.parse(fs.readFileSync(path.join(root, '.oagen-manifest.json'), 'utf8')).operations;
}

function expectEachNameOnDisk(operations: OperationsMap, sdk: SdkMembers): void {
  for (const entry of Object.values(operations).flat()) {
    const className = sdk.accessors.get(entry.service);
    expect(className, `accessor ${entry.service}`).toBeDefined();
    expect(sdk.methods.get(className!)?.has(entry.sdkMethod), `${className}.${entry.sdkMethod}`).toBe(true);
  }
}

describe('node emitter operations map of an engine run', () => {
  const runSpec: ApiSpec = {
    ...spec,
    services: [
      { name: 'Organizations', operations: [listOrganizations, createOrganization] },
      {
        name: 'UserManagement',
        operations: [authenticate, operation('listUsers', 'get', '/user_management/users')],
      },
      { name: 'Widgets', operations: [operation('listWidgets', 'get', '/widgets')] },
    ],
  };

  it('has each name of an SDK that the run writes in full', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-manifest-'));
    try {
      // The first run writes each file. The second run replaces each of them.
      for (let run = 0; run < 2; run++) {
        await generate(runSpec, nodeEmitter, { namespace: 'WorkOS', outputDir: root });
        const operations = manifestOperations(root);
        expect(Object.keys(operations).sort()).toEqual([
          'GET /organizations',
          'GET /user_management/users',
          'GET /widgets',
          'POST /organizations',
          'POST /user_management/authenticate',
        ]);
        expectEachNameOnDisk(operations, membersOnDisk(root));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('tells about the SDK of the target when the output directory is a staging directory', async () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'node-manifest-staging-'));
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'node-manifest-target-'));
    try {
      writeLines(target, 'src/workos.ts', [
        "import { Organizations } from './organizations/organizations';",
        "import { UserManagement } from './user-management/user-management';",
        'export class WorkOS {',
        '  readonly organizations = new Organizations(this);',
        '  readonly userManagement: UserManagement;',
        '}',
      ]);
      writeLines(target, 'src/organizations/organizations.ts', [
        'export class Organizations {',
        '  constructor(private readonly workos: WorkOS) {}',
        '  async listOrganizations() {',
        '    return [];',
        '  }',
        '}',
      ]);
      writeLines(target, 'src/user-management/user-management.ts', [
        '// @oagen-ignore-file',
        'export class UserManagement {',
        '  constructor(private readonly workos: WorkOS) {}',
        '  async createAuthenticate() {',
        '    return {};',
        '  }',
        '}',
      ]);
      initTempRepo(target);

      // The baseline client has the two accessors, so the staged client has
      // only the accessor of the new service.
      const apiSurface = {
        classes: {
          WorkOS: {
            name: 'WorkOS',
            methods: {},
            properties: {
              organizations: { name: 'organizations', type: 'Organizations' },
              userManagement: { name: 'userManagement', type: 'UserManagement' },
            },
          },
        },
      } as unknown as Parameters<typeof generate>[2]['apiSurface'];
      await generate(runSpec, nodeEmitter, { namespace: 'WorkOS', outputDir: staging, target, apiSurface });
      expect(clientAccessorsIn(fs.readFileSync(path.join(staging, 'src', 'workos.ts'), 'utf8'))).toEqual(
        new Map([['widgets', 'Widgets']]),
      );

      const operations = manifestOperations(target);
      expect(operations).toEqual({
        // The client and the class of the target have these names before the run.
        'GET /organizations': { sdkMethod: 'listOrganizations', service: 'organizations' },
        'POST /user_management/authenticate': { sdkMethod: 'createAuthenticate', service: 'userManagement' },
        // The engine adds the accessor to the client of the target and writes the new class.
        'GET /widgets': { sdkMethod: 'listWidgets', service: 'widgets' },
      });
      expect(manifestOperations(staging)).toEqual(operations);

      const sdk = membersOnDisk(target);
      expectEachNameOnDisk(operations, sdk);
      // The engine does not add `createOrganization`: the method refers to
      // `this.workos`, which is not a member of the class. It does not change
      // a file with `@oagen-ignore-file`. These two operations get no entry.
      expect(sdk.methods.get('Organizations')).toEqual(new Set(['listOrganizations']));
      expect(sdk.methods.get('UserManagement')).toEqual(new Set(['createAuthenticate']));
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(target, { recursive: true, force: true });
    }
  });
});

describe('node emitter operations map', () => {
  it('has each resolved name when the run has no client to read', () => {
    const ops = nodeEmitter.buildOperationsMap!(spec, ctx);
    expect(Object.keys(ops)).toHaveLength(4);
  });

  it('reads the hand-maintained SDK on disk and drops the names that it does not have', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-manifest-'));
    try {
      const src = path.join(root, 'src');
      fs.mkdirSync(path.join(src, 'organizations'), { recursive: true });
      fs.mkdirSync(path.join(src, 'user-management'), { recursive: true });
      fs.writeFileSync(
        path.join(src, 'workos.ts'),
        [
          "import { Organizations } from './organizations/organizations';",
          "import { UserManagement } from './user-management/user-management';",
          'export class WorkOS {',
          '  readonly organizations = new Organizations(this);',
          '  readonly userManagement: UserManagement;',
          '}',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(src, 'organizations', 'organizations.ts'),
        [
          'export class Organizations {',
          '  constructor(private readonly workos: WorkOS) {}',
          '  async listOrganizations() {',
          '    return [];',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(src, 'user-management', 'user-management.ts'),
        [
          'export class UserManagement {',
          '  constructor(private readonly workos: WorkOS) {}',
          '  async authenticateWithCode() {',
          '    return {};',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      initTempRepo(root);

      expect(nodeEmitter.buildOperationsMap!(spec, { ...ctx, outputDir: root })).toEqual({
        'GET /organizations': { sdkMethod: 'listOrganizations', service: 'organizations' },
        'POST /user_management/authenticate': { sdkMethod: 'authenticateWithCode', service: 'userManagement' },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
