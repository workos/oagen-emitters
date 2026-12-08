import { describe, expect, it } from 'vitest';
import type { EmitterContext, Service } from '@workos/oagen';
import { mountTargetDescription } from '../../src/shared/mount-docs.js';
import { toPascalCase } from '../../src/shared/naming-utils.js';
import { groupByMount } from '../../src/shared/resolved-ops.js';
import {
  mountDocsContext,
  ORGANIZATIONS_TEXT,
  PIPES_TEXT,
  TAGS_WITH_PIPES,
  TAGS_WITHOUT_PIPES,
  WIDGETS_TEXT,
} from './mount-docs-fixture.js';

/** The heading of a class of the fixture, with the services of its mount group. */
function headingOf(ctx: EmitterContext, mountName: string): string | undefined {
  const group = groupByMount(ctx).get(mountName)!;
  return mountTargetDescription(
    ctx,
    mountName,
    group.resolvedOps.map((r) => r.service),
  );
}

const service = (name: string, description?: string): Service => ({
  name,
  ...(description !== undefined ? { description } : {}),
  operations: [],
});

describe('mountTargetDescription', () => {
  it('takes the text of the declared tag with the name of the class, and not the text of the first service', () => {
    const { ctx } = mountDocsContext(TAGS_WITH_PIPES);
    // The first operation of the Pipes class is an operation of `Organizations`.
    expect(groupByMount(ctx).get('Pipes')!.resolvedOps[0].service.name).toBe('Organizations');
    expect(headingOf(ctx, 'Pipes')).toBe(PIPES_TEXT);
    expect(headingOf(ctx, 'Organizations')).toBe(ORGANIZATIONS_TEXT);
  });

  it('gives no text for a class of two or more services when no tag has its name', () => {
    const { ctx } = mountDocsContext(TAGS_WITHOUT_PIPES);
    expect(headingOf(ctx, 'Pipes')).toBeUndefined();
  });

  it('gives no text for a class of two or more services when the spec has no tags', () => {
    const { ctx } = mountDocsContext(undefined);
    expect('tags' in ctx.spec).toBe(false);
    expect(headingOf(ctx, 'Pipes')).toBeUndefined();
  });

  it('takes the description of the service when all operations of the class come from one service', () => {
    for (const tags of [TAGS_WITH_PIPES, undefined]) {
      const { ctx } = mountDocsContext(tags);
      expect(headingOf(ctx, 'ClientApi')).toBe(WIDGETS_TEXT);
    }
  });

  it('counts a service once when it gives two or more operations', () => {
    const { ctx } = mountDocsContext(undefined);
    const widgets = service('Widgets', WIDGETS_TEXT);
    expect(mountTargetDescription(ctx, 'ClientApi', [widgets, widgets, widgets])).toBe(WIDGETS_TEXT);
  });

  it('does not take the text of a service that only has the name of the class', () => {
    // The path split can make a service with the name of the class from the
    // operations of a different tag. That service shows the text of that tag.
    const { ctx } = mountDocsContext(TAGS_WITHOUT_PIPES);
    const carved = service('UserManagement', 'Manage API keys for environments.');
    const users = service('UserManagementUsers', 'Manage users.');
    expect(mountTargetDescription(ctx, 'UserManagement', [users, carved])).toBeUndefined();
  });

  it('accepts the two forms that a mount target can have', () => {
    const text = 'Manage CORS origins.';
    const { ctx } = mountDocsContext([
      { name: 'user-management.cors-origins', serviceName: 'UserManagementCorsOrigins', description: text },
    ]);
    const services = [service('Origins', 'Manage origins.'), service('Allowlist', 'Manage the allowlist.')];
    // The name as the IR has it, and the name in the shared PascalCase form.
    expect(toPascalCase('UserManagementCorsOrigins')).toBe('UserManagementCORSOrigins');
    expect(mountTargetDescription(ctx, 'UserManagementCorsOrigins', services)).toBe(text);
    expect(mountTargetDescription(ctx, 'UserManagementCORSOrigins', services)).toBe(text);
    expect(mountTargetDescription(ctx, 'UserManagementOrigins', services)).toBeUndefined();
  });

  it('ignores a tag and a service that have no text', () => {
    const { ctx } = mountDocsContext([
      { name: 'pipes', serviceName: 'Pipes', description: '   ' },
      { name: 'widgets', serviceName: 'ClientApi' },
    ]);
    expect(headingOf(ctx, 'Pipes')).toBeUndefined();
    // The tag has no text, so the one service of the class gives the text.
    expect(headingOf(ctx, 'ClientApi')).toBe(WIDGETS_TEXT);
    expect(mountTargetDescription(ctx, 'ClientApi', [service('Widgets', '  ')])).toBeUndefined();
    expect(mountTargetDescription(ctx, 'ClientApi', [service('Widgets')])).toBeUndefined();
    expect(mountTargetDescription(ctx, 'ClientApi', [])).toBeUndefined();
  });
});
