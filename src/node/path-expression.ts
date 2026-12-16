import { parsePathTemplate, hasPathParams, type PathSegment } from '../shared/path-template.js';
import { fieldName } from './naming.js';

/**
 * Build the TypeScript expression that the SDK passes as the request path.
 *
 * Every {paramName} placeholder becomes `${encodePathParameter(name)}` inside
 * a template literal. encodePathParameter (the SDK's shared helper in
 * `common/utils/encode-path-parameter`) is encodeURIComponent plus two
 * deviations that bare encodeURIComponent gets wrong for path segments:
 * it rejects the dot-only values "." and ".." (encodeURIComponent passes
 * them through unchanged and the WHATWG URL parser then collapses them,
 * so `getObjectMetadata('..')` would retarget the request to a sibling
 * endpoint while still authenticated with the application's API key), and
 * it preserves a literal ":" (valid RFC 3986 pchar, used by WorkOS RBAC
 * slugs such as `users:read`).
 *
 *   "/orgs"            → `'orgs'`
 *   "/orgs/{id}"       → `` `orgs/${encodePathParameter(id)}` ``
 *   "/orgs/{id}/foo"   → `` `orgs/${encodePathParameter(id)}/foo` ``
 *
 * `paramNameMap` lets a caller override the local variable name used for a
 * spec parameter — used by the options-object code path so the URL template
 * references the SDK's public field name (e.g. `organizationMembershipId`)
 * instead of the spec's path-param name (e.g. `omId`), avoiding a
 * destructure rename in the method body.
 */
export function buildNodePathExpression(rawPath: string, paramNameMap?: Map<string, string>): string {
  const segments = parsePathTemplate(rawPath);
  if (!hasPathParams(segments)) {
    return `'${rawPath}'`;
  }

  let body = '';
  for (const seg of segments) {
    body += renderSegment(seg, paramNameMap);
  }
  return `\`${body}\``;
}

function renderSegment(seg: PathSegment, paramNameMap?: Map<string, string>): string {
  if (seg.kind === 'literal') {
    // Template-literal-safe escapes: backtick, backslash, ${
    return seg.value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  }
  const localName = paramNameMap?.get(seg.name) ?? fieldName(seg.name);
  return `\${encodePathParameter(${localName})}`;
}

/** SDK-relative path of the shared path-param encoding helper. */
export const ENCODE_PATH_PARAMETER_PATH = 'src/common/utils/encode-path-parameter.ts';

/**
 * Source of the helper, emitted only when the target SDK does not already
 * carry a hand-written copy (the live-surface filter drops the emission when
 * a headerless file exists on disk, so the SDK's copy always wins). Keep this
 * byte-identical to workos-node `src/common/utils/encode-path-parameter.ts`.
 */
export const ENCODE_PATH_PARAMETER_SOURCE = `/**
 * Encode a caller-supplied identifier for safe interpolation into a single URL
 * path segment.
 *
 * SDK path templates interpolate caller-supplied identifiers (user IDs,
 * invitation tokens, MFA factor IDs, organization IDs, external IDs, role and
 * permission slugs, ...) into the request path. Without encoding, a value such
 * as \`../../user_management/users/user_01ABC\` would be resolved by the WHATWG
 * \`URL\` parser (see \`HttpClient.getResourceURL\`) into a different API path,
 * letting an attacker who influences one identifier retarget the request to an
 * arbitrary same-verb endpoint. \`encodeURIComponent\` neutralizes this by
 * percent-encoding the path/query/fragment metacharacters (\`/\`, \`?\`, \`#\`, ...)
 * that enable the injection, keeping one parameter mapped to exactly one path
 * segment.
 *
 * \`encodeURIComponent\` alone is not sufficient for the two dot-only segments
 * \`.\` and \`..\`: it leaves them unchanged, and the WHATWG \`URL\` parser then
 * removes them as relative path segments (even when a value like \`..\` is a
 * single segment, a template such as \`/feature-flags/\${slug}/enable\` supplies
 * the trailing segment, so \`..\` still climbs and retargets the request).
 * Percent-encoding the dots does not help because the parser also treats the
 * \`%2e\` forms as dot segments. A \`.\` or \`..\` is never a valid WorkOS
 * identifier, so we fail closed and throw rather than emit an ambiguous path.
 *
 * The one deviation from \`encodeURIComponent\` is that a literal \`:\` is kept
 * unescaped. Colons are valid path-segment characters (RFC 3986 \`pchar\`) and
 * are used by WorkOS RBAC slugs (e.g. \`users:read\`); an interpolated value is
 * always preceded by a \`/\`-delimited segment, so a \`:\` can never be read as a
 * URL scheme. Preserving it keeps the wire format identical for existing slugs.
 */
export function encodePathParameter(value: string): string {
  const encoded = encodeURIComponent(value).replace(/%3A/gi, ':');

  if (encoded === '.' || encoded === '..') {
    throw new TypeError(
      'Invalid path parameter: a path parameter must not be "." or "..".',
    );
  }

  return encoded;
}
`;
