import { describe, it, expect } from 'vitest';
import { buildOperationsMap } from '../../src/python/manifest.js';
import type { ApiSpec, EmitterContext, Service, Model } from '@workos/oagen';
import { defaultSdkBehavior } from '@workos/oagen';

const models: Model[] = [
  {
    name: 'Organization',
    fields: [{ name: 'id', type: { kind: 'primitive', type: 'string' }, required: true }],
  },
];

const services: Service[] = [
  {
    name: 'Organizations',
    operations: [
      {
        name: 'listOrganizations',
        httpMethod: 'get',
        path: '/organizations',
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'Organization' },
        errors: [],
        injectIdempotencyKey: false,
      },
    ],
  },
  {
    name: 'OrganizationsApiKeys',
    operations: [
      {
        name: 'listOrganizationApiKeys',
        httpMethod: 'get',
        path: '/organizations/api_keys',
        pathParams: [],
        queryParams: [],
        headerParams: [],
        response: { kind: 'model', name: 'Organization' },
        errors: [],
        injectIdempotencyKey: false,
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

const ctx: EmitterContext = {
  namespace: 'workos',
  namespacePascal: 'WorkOS',
  spec,
};

describe('buildOperationsMap', () => {
  it('uses flat client access paths (no dotted namespaces)', () => {
    const ops = buildOperationsMap(spec, ctx);

    const orgEntry = ops['GET /organizations'] as { sdkMethod: string; service: string };
    expect(orgEntry.service).toBe('organizations');
    // Flat: no dotted access, each service has its own accessor
    const apiKeysEntry = ops['GET /organizations/api_keys'] as { sdkMethod: string; service: string };
    expect(apiKeysEntry.service).toBe('organizations_api_keys');
  });

  it('records the accessor of the mount target when no IR service has the name of the target', () => {
    // `Pipes` is only a mount target here: `DataIntegrations` mounts on it as a
    // service, and one `Organizations` operation mounts on it by itself.
    const dataIntegrations: Service = {
      name: 'DataIntegrations',
      operations: [{ ...services[0].operations[0], name: 'listDataIntegrations', path: '/data-integrations' }],
    };
    const organizations: Service = {
      name: 'Organizations',
      operations: [
        services[0].operations[0],
        {
          ...services[0].operations[0],
          name: 'listOrganizationDataIntegrationConfigurations',
          path: '/organizations/{organizationId}/data_integration_configurations',
        },
      ],
    };
    const splitSpec: ApiSpec = { ...spec, services: [organizations, dataIntegrations] };
    const splitCtx: EmitterContext = {
      ...ctx,
      spec: splitSpec,
      resolvedOperations: [
        {
          operation: organizations.operations[0],
          service: organizations,
          methodName: 'list_organizations',
          mountOn: 'Organizations',
        },
        {
          operation: organizations.operations[1],
          service: organizations,
          methodName: 'list_organization_data_integration_configurations',
          mountOn: 'Pipes',
        },
        {
          operation: dataIntegrations.operations[0],
          service: dataIntegrations,
          methodName: 'list_data_integrations',
          mountOn: 'Pipes',
        },
      ] as any,
    };

    const ops = buildOperationsMap(splitSpec, splitCtx) as Record<string, { sdkMethod: string; service: string }>;

    expect(ops['GET /organizations'].service).toBe('organizations');
    expect(ops['GET /data-integrations'].service).toBe('pipes');
    expect(ops['GET /organizations/{organizationId}/data_integration_configurations'].service).toBe('pipes');
  });
});
