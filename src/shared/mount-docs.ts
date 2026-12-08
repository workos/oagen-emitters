import type { EmitterContext, Service } from '@workos/oagen';
import { toPascalCase } from './naming-utils.js';

/**
 * The heading of the SDK class for a mount target: the text that the document
 * gives for that name. `undefined` when the document gives none. The emitter
 * then prints its generic heading.
 *
 * A class can hold the operations of two or more services, because mount
 * rules and operation hints group them. The description of one of those
 * services is not the description of the class. "The first service" is not a
 * stable choice either: the order changes when an unrelated operation joins
 * the class. The Pipes class got the heading "Manage organizations." that
 * way, when two `/organizations/...` operations became its first operations.
 *
 * "The service with the name of the class" is not a safe choice. The path
 * split can make a service with that name from the operations of a different
 * tag. Such a service shows the text of that tag: `UserManagement` showed
 * "Manage API keys for environments.".
 *
 * Thus the rule does not look at the order or at the names of the services:
 *
 * 1. The tag that the document declares with the name of the mount target
 *    (`ctx.spec.tags`). A mount target can have one of two forms (see
 *    `deduplicateByMount`), and the comparison accepts the two.
 * 2. The description of the service, when all operations of the class come
 *    from one service. The class is then that service.
 * 3. No description.
 *
 * @param services The service of each operation of the class. A service can
 *   be in the list more than once.
 */
export function mountTargetDescription(
  ctx: EmitterContext,
  mountName: string,
  services: Iterable<Service>,
): string | undefined {
  const tag = ctx.spec.tags?.find(
    ({ serviceName }) => serviceName === mountName || toPascalCase(serviceName) === mountName,
  );
  if (hasText(tag?.description)) return tag.description;

  const distinct = new Set(services);
  if (distinct.size !== 1) return undefined;
  const [only] = distinct;
  return hasText(only.description) ? only.description : undefined;
}

function hasText(text: string | undefined): text is string {
  return text !== undefined && text.trim() !== '';
}
