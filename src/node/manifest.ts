import type { ApiSpec, EmitterContext, OperationsMap, OperationsMapEntry } from '@workos/oagen';
import { resolveMethodName, servicePropertyName, resolveServiceName, toCamelCase } from './naming.js';
import { buildResolvedLookup, lookupResolved } from '../shared/resolved-ops.js';

/**
 * The members of the SDK that a run leaves on disk: the service accessors of
 * the client and the methods of each class.
 */
export interface SdkMembers {
  /** Accessor of the client → the class that it returns. */
  accessors: Map<string, string>;
  /** Class → its methods. */
  methods: Map<string, Set<string>>;
}

// A service accessor of the client: `readonly sso = new SSO(this);`,
// `readonly userManagement: UserManagement;` or `get sso(): SSO {`.
const ACCESSOR_RE =
  /^\s+(?:(?:public|protected|override)\s+)*(?:readonly\s+([a-zA-Z_$][\w$]*)\s*(?::\s*([A-Z][\w$]*)\s*[;=]|=\s*new\s+([A-Z][\w$]*)\s*\()|get\s+([a-zA-Z_$][\w$]*)\s*\(\s*\)\s*:\s*([A-Z][\w$]*))/gm;

/** The service accessors that the text of the client declares, with the class of each. */
export function clientAccessorsIn(text: string): Map<string, string> {
  const accessors = new Map<string, string>();
  for (const m of text.matchAll(ACCESSOR_RE)) {
    const name = m[1] ?? m[4];
    const type = m[2] ?? m[3] ?? m[5];
    if (name && type) accessors.set(name, type);
  }
  return accessors;
}

/**
 * Build the operation-to-SDK-method mapping for the manifest.
 *
 * The `service` is the accessor of the client (`directorySync`) and the
 * `sdkMethod` is the method on the class that the accessor returns.
 *
 * Most of the Node SDK is hand-maintained, and the emitter does not write the
 * client. A name that the emitter resolves is thus not always a member of the
 * SDK: the class can have no method for the operation, or the client can have
 * no accessor for the class. With `sdk`, the map holds only the names that the
 * SDK has after the run. A reader of the manifest can then use each name
 * without a check of the source.
 *
 * The Node emitter keeps the method of an operation when it adds union split
 * wrappers, so that method is the entry of the operation. A hand-written
 * class can have the wrappers without that method (`authenticateWithCode`
 * and no `createAuthenticate`). The entry is then the wrappers that the class
 * has, as an array when there is more than one.
 */
export function buildOperationsMap(spec: ApiSpec, ctx: EmitterContext, sdk?: SdkMembers): OperationsMap {
  const manifest: OperationsMap = {};
  const resolvedLookup = buildResolvedLookup(ctx);
  const present = ({ service, sdkMethod }: OperationsMapEntry): boolean => {
    if (!sdk) return true;
    const className = sdk.accessors.get(service);
    return className !== undefined && sdk.methods.get(className)?.has(sdkMethod) === true;
  };

  for (const service of spec.services) {
    // Accessor name reflects the un-suffixed service mount target so the
    // manifest matches `client.organizationMembership` (not the suffixed
    // class name used to dodge model collisions).
    const serviceProp = servicePropertyName(resolveServiceName(service, ctx));
    for (const op of service.operations) {
      const httpKey = `${op.httpMethod.toUpperCase()} ${op.path}`;

      // Use per-operation mountOn when it differs from the service default
      const resolved = lookupResolved(op, resolvedLookup);
      const propName = resolved ? servicePropertyName(resolved.mountOn) : serviceProp;

      const own: OperationsMapEntry = { sdkMethod: resolveMethodName(op, service, ctx), service: propName };
      if (present(own)) {
        manifest[httpKey] = own;
        continue;
      }
      const wrappers = (resolved?.wrappers ?? [])
        .map((wrapper): OperationsMapEntry => ({ sdkMethod: toCamelCase(wrapper.name), service: propName }))
        .filter(present);
      if (wrappers.length === 1) manifest[httpKey] = wrappers[0];
      else if (wrappers.length > 1) manifest[httpKey] = wrappers;
    }
  }

  return manifest;
}
