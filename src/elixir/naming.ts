import type { EmitterContext } from '@workos/oagen';
import { toSnakeCase } from '@workos/oagen';
import { stripUrnPrefix, casingFor, withBrandSpelling } from '../shared/naming-utils.js';

/** The casing functions of this emitter. `ACRONYM_STYLE` gives the acronym style of the language. */
export const { toPascalCase, toCamelCase } = casingFor('elixir');

/**
 * Core generated module short-names that a model/enum must not shadow.
 * A model named `Client` would collide with the generated HTTP client module,
 * so it gets a `Model` suffix (consistently applied at every reference site).
 */
const RESERVED_MODULE_NAMES = new Set([
  'Client',
  'Cast',
  'Page',
  'Error',
  'ApiError',
  'TransportError',
  'ConfigurationError',
  'TestFixtures',
  'MixProject',
]);

/** Elixir reserved words that cannot be used as bare function/variable names. */
const ELIXIR_RESERVED_WORDS = new Set([
  'do',
  'end',
  'fn',
  'def',
  'defp',
  'defmodule',
  'defstruct',
  'if',
  'unless',
  'case',
  'cond',
  'when',
  'and',
  'or',
  'not',
  'in',
  'true',
  'false',
  'nil',
  'after',
  'else',
  'catch',
  'rescue',
  'require',
  'import',
  'alias',
  'use',
  'quote',
  'unquote',
  'receive',
  'try',
  'raise',
  'throw',
  'super',
]);

/** Collapse a snake_case string into a valid Elixir identifier. */
function sanitizeSnake(snake: string): string {
  let s = snake.replace(/[^a-zA-Z0-9_]/g, '_');
  if (/^[0-9]/.test(s)) s = `n_${s}`;
  if (s === '') s = 'value';
  return s;
}

/** PascalCase module short name for a model/enum/service, acronym-fixed and collision-guarded. */
export function moduleName(name: string): string {
  const pascal = toPascalCase(stripUrnPrefix(name));
  return RESERVED_MODULE_NAMES.has(pascal) ? `${pascal}Model` : pascal;
}

/**
 * The SDK's root module name. Consumers conventionally pass a lowercase
 * `--namespace` (e.g. `workos`), so Pascalize when the given namespacePascal
 * carries no casing (`workos` → `WorkOS`, `acme` → `Acme`). A namespace that
 * has capitals keeps the casing that the caller gave (`AcmeAPI`), and only
 * the brand gets its spelling (`Workos` → `WorkOS`). The hand-maintained
 * runtime modules are under `WorkOS`, so the two spellings must give one
 * module name. File paths keep `ctx.namespace`.
 */
export function nsPascal(ctx: EmitterContext): string {
  const raw = ctx.namespacePascal;
  return /[A-Z]/.test(raw) ? withBrandSpelling(raw) : toPascalCase(raw);
}

/** Fully-qualified module name under the SDK namespace (e.g. `WorkOS.Organization`). */
export function fullModuleName(ctx: EmitterContext, name: string): string {
  return `${nsPascal(ctx)}.${moduleName(name)}`;
}

/** snake_case file basename for a model/enum/service module. */
export function fileName(name: string): string {
  return sanitizeSnake(toSnakeCase(moduleName(name)));
}

/**
 * snake_case function name with reserved-word guard. Resolved operation names
 * arrive already snake_case and pass through unchanged — re-splitting via
 * toSnakeCase would corrupt digit-bearing reviewed names ("complete_oauth2"
 * must not become "complete_oauth_2").
 */
export function functionName(name: string): string {
  const snake = sanitizeSnake(/^[a-z][a-z0-9_]*$/.test(name) ? name : toSnakeCase(name));
  return ELIXIR_RESERVED_WORDS.has(snake) ? `${snake}_` : snake;
}

/** snake_case variable/parameter name with reserved-word guard. */
export function varName(name: string): string {
  return functionName(name);
}

/**
 * Struct field name, as an atom without the leading colon.
 *
 * The generated code writes a struct field as an atom (`:after`), as a keyword
 * key (`after: value`) or after a dot (`struct.after`). Elixir accepts a
 * reserved word in each of these positions, so the field keeps its name and
 * gets no reserved-word guard.
 */
export function fieldName(name: string): string {
  return sanitizeSnake(toSnakeCase(name));
}

/**
 * Key of a request `params` map, as an atom without the leading colon.
 *
 * The runtime sends each key of the map as it is (`to_string/1` in
 * `Client.request/5`), so the key must be the wire name. A reserved word such
 * as `after` is a valid atom and a valid map key. Do not use `varName` for
 * such a key: its reserved-word guard writes `after_`, and the API ignores a
 * parameter with that name. Do not use `fieldName` for such a key: it changes
 * the name to snake_case.
 */
export function paramKey(wireName: string): string {
  return /^[a-z_][a-zA-Z0-9_]*$/.test(wireName) ? wireName : `"${escapeString(wireName)}"`;
}

/** snake_case accessor recorded as the manifest `service` field. */
export function servicePropertyName(mountOn: string): string {
  return toSnakeCase(mountOn);
}

/**
 * Render a string as an Elixir atom literal, quoting when necessary.
 *
 * The quoted form is interpolating, exactly like a double-quoted string, so it
 * goes through `escapeString` rather than a hand-rolled subset.
 */
export function atomLiteral(value: string): string {
  if (/^[a-z_][a-zA-Z0-9_]*[?!]?$/.test(value)) return `:${value}`;
  return `:"${escapeString(value)}"`;
}

/** Escape arbitrary text for embedding in an Elixir double-quoted string. */
export function escapeString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/#\{/g, '\\#{').replace(/\n/g, '\\n');
}

/**
 * Escape description text for embedding in a `@moduledoc`/`@doc` heredoc.
 * Heredoc terminators and interpolation markers must not survive verbatim —
 * a description containing `"""` or `#{` would otherwise break the module.
 */
export function escapeDoc(value: string): string {
  return value.replace(/"""/g, '\\"\\"\\"').replace(/#\{/g, '\\#{');
}
