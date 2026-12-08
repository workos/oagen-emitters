import { defaultSdkBehavior } from '@workos/oagen';
import type { ApiSpec, EmitterContext, Operation, ResolvedOperation, Service } from '@workos/oagen';

/**
 * The WorkOS case that showed the defect, for the test of each emitter that
 * prints a class heading.
 *
 * The tag `pipes` holds operations below `/data-integrations` and below
 * `/organizations`. The path split puts them in the services
 * `DataIntegrations` and `Organizations`, and no service is named `Pipes`. An
 * operation hint mounts the `/organizations/...` operation on the class
 * `Pipes`, where it is the first operation. An emitter that takes the heading
 * from the first operation prints "Manage organizations." for the Pipes class.
 */

export const ORGANIZATIONS_TEXT = 'Manage organizations.';
export const PIPES_TEXT = 'Data integration endpoints.';
export const WIDGETS_TEXT = 'Widgets API token management.';

const operation = (name: string, path: string, pathParams: string[] = []): Operation => ({
  name,
  httpMethod: 'get',
  path,
  pathParams: pathParams.map((param) => ({
    name: param,
    type: { kind: 'primitive', type: 'string' },
    required: true,
  })),
  queryParams: [],
  headerParams: [],
  response: { kind: 'primitive', type: 'unknown' },
  errors: [],
  injectIdempotencyKey: false,
});

const resolved = (service: Service, index: number, methodName: string, mountOn: string): ResolvedOperation => ({
  operation: service.operations[index],
  service,
  methodName,
  mountOn,
  defaults: {},
  inferFromClient: [],
  urlBuilder: false,
});

const organizationsTag = { name: 'organizations', serviceName: 'Organizations', description: ORGANIZATIONS_TEXT };
const pipesTag = { name: 'pipes', serviceName: 'Pipes', description: PIPES_TEXT };

/** The tags of the document, with the tag that names the Pipes class. */
export const TAGS_WITH_PIPES: NonNullable<ApiSpec['tags']> = [organizationsTag, pipesTag];
/** The tags of a document that declares no tag with the name of the Pipes class. */
export const TAGS_WITHOUT_PIPES: NonNullable<ApiSpec['tags']> = [organizationsTag];

/**
 * A context with three classes:
 *
 * - `Organizations`: one operation of the service `Organizations`.
 * - `Pipes`: one operation of `Organizations`, then one of `DataIntegrations`.
 * - `ClientApi`: the one operation of the service `Widgets`. No tag has the
 *   name `ClientApi`.
 */
export function mountDocsContext(
  tags: ApiSpec['tags'],
  base: Pick<EmitterContext, 'namespace' | 'namespacePascal'> = { namespace: 'workos', namespacePascal: 'WorkOS' },
): { ctx: EmitterContext; services: Service[] } {
  const organizations: Service = {
    name: 'Organizations',
    description: ORGANIZATIONS_TEXT,
    operations: [
      operation('listOrganizations', '/organizations'),
      operation('listConfigurations', '/organizations/{id}/data_integration_configurations', ['id']),
    ],
  };
  const dataIntegrations: Service = {
    name: 'DataIntegrations',
    description: PIPES_TEXT,
    operations: [operation('listDataIntegrations', '/data-integrations')],
  };
  const widgets: Service = {
    name: 'Widgets',
    description: WIDGETS_TEXT,
    operations: [operation('createToken', '/widgets/token')],
  };
  const services = [organizations, dataIntegrations, widgets];
  const spec: ApiSpec = {
    name: 'Test',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    ...(tags ? { tags } : {}),
    services,
    models: [],
    enums: [],
    sdk: defaultSdkBehavior(),
  };
  return {
    services,
    ctx: {
      ...base,
      spec,
      resolvedOperations: [
        resolved(organizations, 0, 'list_organizations', 'Organizations'),
        resolved(organizations, 1, 'list_organization_data_integration_configurations', 'Pipes'),
        resolved(dataIntegrations, 0, 'list_data_integrations', 'Pipes'),
        resolved(widgets, 0, 'create_token', 'ClientApi'),
      ],
    },
  };
}
