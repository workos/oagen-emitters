/** Render an interpreted Go string literal, including control characters. */
export function goStringLiteral(value: string): string {
  return JSON.stringify(value);
}

/** Quote tag values separately from the source literal that contains the tags. */
export function goStructTag(tags: Record<string, string>): string {
  const content = Object.entries(tags)
    .map(([key, value]) => `${key}:${goStringLiteral(value)}`)
    .join(' ');
  // Preserve idiomatic raw tags where possible; backticks require an
  // interpreted literal with a second layer of escaping.
  return content.includes('`') ? goStringLiteral(content) : `\`${content}\``;
}

/**
 * JSON tag value of an optional field: the wire name and the option that
 * leaves an unset field out of the encoded object.
 *
 * A slice or a map gets `omitzero` (Go 1.24 and later). That option drops only
 * the nil value, so a caller can send an explicit `[]` or `{}`. `omitempty`
 * drops the empty value too, and the API can give the two a different meaning:
 * an absent `allowed_auth_methods` takes the defaults, an empty one allows
 * none.
 *
 * Every other optional field is a pointer. The two options agree on a pointer,
 * so it keeps `omitempty` and its encoding does not change.
 */
export function optionalJsonTag(wireName: string, goType: string): string {
  const isSliceOrMap = goType.startsWith('[]') || goType.startsWith('map[');
  return `${wireName},${isSliceOrMap ? 'omitzero' : 'omitempty'}`;
}
