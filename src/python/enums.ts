import { pythonStringLiteral, pythonDocstring } from './strings.js';
import type { Enum, EmitterContext, GeneratedFile } from '@workos/oagen';
import { toUpperSnakeCase } from '@workos/oagen';
import { className, fileName, buildMountDirMap, dirToModule } from './naming.js';
import { computeSchemaPlacement } from './shared-schemas.js';
import { isEnumInScope, forcedEnumNamesWithCanonicals } from '../shared/resolved-ops.js';

/**
 * Convert a PascalCase class name to a human-readable lowercase string,
 * preserving known acronyms instead of splitting them character-by-character.
 */
function humanizeClassName(name: string): string {
  // Insert spaces before uppercase runs, but keep acronyms together
  let result = name.replace(/([a-z])([A-Z])/g, '$1 $2');
  // Split consecutive uppercase letters from following lowercase: "SSOProvider" -> "SSO Provider"
  result = result.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return result.toLowerCase();
}

/**
 * Generate Python enum class files from IR Enum definitions.
 * Uses `(str, Enum)` for type-safe enum values (Python 3.10+).
 */
export function generateEnums(enums: Enum[], ctx: EmitterContext): GeneratedFile[] {
  if (enums.length === 0) return [];

  // Tests sometimes pass enums that aren't in ctx.spec.enums, so synthesize a
  // spec view with the passed-in enums to keep the placement logic accurate.
  const placementSpec = enums === ctx.spec.enums ? ctx.spec : { ...ctx.spec, enums };
  const placement = computeSchemaPlacement(placementSpec, ctx);
  const enumToService = placement.enumToService;
  const mountDirMap = buildMountDirMap(ctx);
  const resolveDir = (irService: string | undefined) =>
    irService ? (mountDirMap.get(irService) ?? 'common') : 'common';
  const files: GeneratedFile[] = [];
  const compatAliases = collectCompatEnumAliases(enums, ctx);

  const aliasOf = placement.enumAliases;
  // A scoped run also writes the enums a forced model reaches (see
  // forcedModelNames), with the canonical an aliased one points at.
  const forcedEnums = forcedEnumNamesWithCanonicals(ctx, (name) => aliasOf.get(name));

  for (const enumDef of enums) {
    const service = enumToService.get(enumDef.name);
    const dirName = resolveDir(service);
    // FR-1.4: write per-enum FILES only when in scope; the enum barrel is built
    // separately (collectGeneratedEnumSymbolsByDir over the full set), so an
    // out-of-scope enum left on disk stays exported and importable.
    const enumInScope = isEnumInScope(enumDef.name, ctx) || forcedEnums.has(enumDef.name);

    // If this enum is an alias for a canonical enum, generate a type alias file
    const canonicalName = aliasOf.get(enumDef.name);
    if (canonicalName) {
      // Skip when alias and canonical produce the same file name (self-import)
      if (fileName(enumDef.name) === fileName(canonicalName)) continue;
      const canonicalService = enumToService.get(canonicalName);
      const canonicalDir = resolveDir(canonicalService);
      const canonicalCls = className(canonicalName);
      const aliasCls = className(enumDef.name);
      const lines: string[] = [];
      // Use explicit __all__ to prevent ruff F401 from stripping the re-export
      // Always use direct file import to avoid barrel dependency on the canonical
      if (canonicalDir === dirName) {
        lines.push(`from typing import ${enumDef.values.length > 0 ? 'Literal, ' : ''}TypeAlias`);
        lines.push(`from .${fileName(canonicalName)} import ${canonicalCls}`);
        lines.push('');
        lines.push(`${aliasCls}: TypeAlias = ${canonicalCls}`);
      } else {
        // Cross-service enum aliases use TYPE_CHECKING + __getattr__ to avoid
        // circular imports caused by service __init__.py eagerly re-exporting
        // all models (e.g. common → radar → common cycle).
        const modPath = `${ctx.namespace}.${dirToModule(canonicalDir)}.models.${fileName(canonicalName)}`;
        lines.push(`from typing import TYPE_CHECKING${enumDef.values.length > 0 ? ', Literal, TypeAlias' : ''}`);
        lines.push('');
        lines.push('if TYPE_CHECKING:');
        lines.push(`    from ${modPath} import ${canonicalCls} as ${aliasCls}`);
        lines.push('else:');
        lines.push('    def __getattr__(name: str):');
        lines.push(`        if name == "${aliasCls}":`);
        lines.push(`            from ${modPath} import ${canonicalCls}`);
        lines.push(`            return ${canonicalCls}`);
        lines.push('        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")');
      }
      if (enumDef.values.length > 0) {
        const values = [...new Set(enumDef.values.map((v) => String(v.value)))].map(pythonStringLiteral);
        lines.push(`${aliasCls}Literal: TypeAlias = Literal[${values.join(', ')}]`);
      }
      lines.push(`__all__ = ["${aliasCls}"${enumDef.values.length > 0 ? `, "${aliasCls}Literal"` : ''}]`);
      if (enumInScope) {
        files.push({
          path: `src/${ctx.namespace}/${dirName}/models/${fileName(enumDef.name)}.py`,
          content: lines.join('\n'),
          integrateTarget: true,
          overwriteExisting: true,
        });
      }

      // Also generate compat alias files for dedup aliases (they may have compat aliases too)
      for (const aliasName of compatAliases.get(enumDef.name) ?? []) {
        const compatContent =
          canonicalDir === dirName
            ? renderCompatAliasFile(aliasName, canonicalCls, { file: fileName(canonicalName) }, enumDef)
            : renderCompatAliasFile(
                aliasName,
                canonicalCls,
                { modPath: `${ctx.namespace}.${dirToModule(canonicalDir)}.models.${fileName(canonicalName)}` },
                enumDef,
              );
        if (enumInScope) {
          files.push({
            path: `src/${ctx.namespace}/${dirName}/models/${fileName(aliasName)}.py`,
            content: compatContent,
            integrateTarget: true,
            overwriteExisting: true,
          });
        }
      }

      continue;
    }

    const cls = className(enumDef.name);
    const lines: string[] = [];

    const readable = humanizeClassName(enumDef.name);
    lines.push(`"""Enumeration of ${readable} values."""`);
    lines.push('');
    lines.push('from __future__ import annotations');
    lines.push('');

    if (enumDef.values.length === 0) {
      lines.push('from typing import Union');
      lines.push('from typing import TypeAlias');
      lines.push('');
      lines.push(`${cls}: TypeAlias = str`);
    } else {
      // Deduplicate values that produce the same string
      const seenValues = new Set<string>();
      const uniqueValues: typeof enumDef.values = [];
      for (const value of enumDef.values) {
        const valueStr = String(value.value);
        if (!seenValues.has(valueStr)) {
          seenValues.add(valueStr);
          uniqueValues.push({ ...value, value: valueStr });
        }
      }

      // Determine if all values are strings or all integers
      const allStrings = uniqueValues.every((v) => typeof v.value === 'string');
      const allIntegers = uniqueValues.every((v) => typeof v.value === 'number' && Number.isInteger(v.value));

      if (allStrings) {
        lines.push('from enum import Enum');
        lines.push('from typing import Optional');
        lines.push('from typing import Literal, TypeAlias');
        lines.push('');
        lines.push('');
        lines.push(`class ${cls}(str, Enum):`);
        lines.push(`    """Known values for ${cls}."""`);
        lines.push('');
      } else if (allIntegers) {
        lines.push('from enum import IntEnum');
        lines.push('from typing import Literal, TypeAlias');
        lines.push('');
        lines.push('');
        lines.push(`class ${cls}(IntEnum):`);
        lines.push(`    """Known values for ${cls}."""`);
        lines.push('');
      } else {
        // Mixed types — fall back to Union[Literal[...], str]
        lines.push('from typing import Union');
        lines.push('from typing import Literal, TypeAlias');
        lines.push('');
        const literals = uniqueValues.map((v) =>
          typeof v.value === 'string'
            ? pythonStringLiteral(v.value)
            : typeof v.value === 'boolean'
              ? v.value
                ? 'True'
                : 'False'
              : String(v.value),
        );
        lines.push(`${cls}: TypeAlias = Union[Literal[${literals.join(', ')}], str]`);
        files.push({
          path: `src/${ctx.namespace}/${dirName}/models/${fileName(enumDef.name)}.py`,
          content: lines.join('\n'),
          integrateTarget: true,
          overwriteExisting: true,
        });
        continue;
      }

      const usedNames = new Set<string>();
      for (const v of uniqueValues) {
        let memberName = toUpperSnakeCase(String(v.value));
        // Python identifiers cannot start with a digit (e.g. wire value
        // "1_MONTH"); a leading underscore would make the member private to
        // the Enum machinery, so prefix those too.
        if (!/^[A-Z]/i.test(memberName)) memberName = `VALUE_${memberName}`;
        if (usedNames.has(memberName)) {
          let suffix = 2;
          while (usedNames.has(`${memberName}_${suffix}`)) suffix++;
          memberName = `${memberName}_${suffix}`;
        }
        usedNames.add(memberName);
        const valueStr =
          typeof v.value === 'string'
            ? pythonStringLiteral(v.value)
            : typeof v.value === 'boolean'
              ? v.value
                ? 'True'
                : 'False'
              : String(v.value);
        lines.push(`    ${memberName} = ${valueStr}`);
        if (v.description || v.deprecated) {
          const parts: string[] = [];
          if (v.description) parts.push(v.description);
          if (v.deprecated) parts.push('.. deprecated::');
          lines.push(`    """${pythonDocstring(parts.join('\n\n    '))}"""`);
        }
      }
      if (allStrings) {
        lines.push('');
        lines.push('    @classmethod');
        lines.push(`    def _missing_(cls, value: object) -> Optional["${cls}"]:`);
        lines.push('        if not isinstance(value, str):');
        lines.push('            return None');
        lines.push('        unknown = str.__new__(cls, value)');
        lines.push('        unknown._name_ = value.upper()');
        lines.push('        unknown._value_ = value');
        lines.push('        return unknown');
      }
      lines.push('');
      lines.push(
        `${cls}Literal: TypeAlias = Literal[${uniqueValues
          .map((v) =>
            typeof v.value === 'string'
              ? pythonStringLiteral(v.value)
              : typeof v.value === 'boolean'
                ? v.value
                  ? 'True'
                  : 'False'
                : String(v.value),
          )
          .join(', ')}]`,
      );
    }

    if (enumInScope) {
      files.push({
        path: `src/${ctx.namespace}/${dirName}/models/${fileName(enumDef.name)}.py`,
        content: lines.join('\n'),
        integrateTarget: true,
        overwriteExisting: true,
      });

      for (const aliasName of compatAliases.get(enumDef.name) ?? []) {
        files.push({
          path: `src/${ctx.namespace}/${dirName}/models/${fileName(aliasName)}.py`,
          content: renderCompatAliasFile(aliasName, cls, { file: fileName(enumDef.name) }, enumDef),
          integrateTarget: true,
          overwriteExisting: true,
        });
      }
    }
  }

  return files;
}

export function collectCompatEnumAliases(enums: Enum[], ctx: EmitterContext): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  // Every name the enum emitter itself produces for these enums, as Python
  // renders them: the raw IR name, the `str, Enum` class and its `*Literal`
  // TypeAlias (see generateEnums). A baseline symbol under one of those names
  // IS the enum about to be emitted, not a renamed predecessor that needs an
  // alias file. Comparing rendered names matters: an IR name that differs from
  // the class only by acronym casing (`...OidcOptions...` vs `...OIDCOptions...`)
  // used to slip through, and its `*Literal` then reached the barrel twice —
  // once from the enum module, once from a spurious alias module (ruff F811).
  //
  // The `*Literal` of the raw IR name is in the set for the same reason. The
  // SDK as shipped has it when a later acronym makes the class name different
  // from the IR name (`...IpRiskLiteral`, and the class is `...IPRisk` now).
  // The barrel keys that symbol by the IR name, thus an alias file for it gets
  // no export and stays as an orphan module.
  const generatedNames = new Set<string>();
  for (const enumDef of enums) {
    const cls = className(enumDef.name);
    generatedNames.add(enumDef.name);
    generatedNames.add(`${enumDef.name}Literal`);
    generatedNames.add(cls);
    generatedNames.add(`${cls}Literal`);
  }
  const normalizedHashToEnum = new Map<string, string>();

  for (const enumDef of enums) {
    normalizedHashToEnum.set(enumValueHash(enumDef), enumDef.name);
  }

  for (const baselineEnum of Object.values(ctx.apiSurface?.enums ?? {})) {
    if (generatedNames.has(baselineEnum.name)) continue;
    const hash = Object.values(baselineEnum.members)
      .map((value) => String(value))
      .sort()
      .join('|');
    const target = normalizedHashToEnum.get(hash);
    if (!target) continue;
    if (!aliases.has(target)) aliases.set(target, []);
    aliases.get(target)!.push(baselineEnum.name);
  }

  // An alias file already defines `<Alias>Literal` beside the alias class
  // (generateEnums), so a baseline `<Alias>Literal` symbol is covered by the
  // alias it belongs to and must not become an alias file of its own.
  for (const [target, names] of aliases) {
    const covered = new Set(names.map((name) => `${name}Literal`));
    const kept = names.filter((name) => !covered.has(name));
    if (kept.length > 0) aliases.set(target, kept);
    else aliases.delete(target);
  }

  return aliases;
}

export function collectGeneratedEnumSymbolsByDir(enums: Enum[], ctx: EmitterContext): Map<string, string[]> {
  const placementSpec = enums === ctx.spec.enums ? ctx.spec : { ...ctx.spec, enums };
  const enumToService = computeSchemaPlacement(placementSpec, ctx).enumToService;
  const mountDirMap = buildMountDirMap(ctx);
  const resolveDir = (irService: string | undefined) =>
    irService ? (mountDirMap.get(irService) ?? 'common') : 'common';
  const compatAliases = collectCompatEnumAliases(enums, ctx);
  const symbolsByDir = new Map<string, string[]>();

  for (const enumDef of enums) {
    const service = enumToService.get(enumDef.name);
    const dirName = resolveDir(service);
    if (!symbolsByDir.has(dirName)) symbolsByDir.set(dirName, []);
    symbolsByDir.get(dirName)!.push(enumDef.name);
    if (enumDef.values.length > 0) {
      symbolsByDir.get(dirName)!.push(`${enumDef.name}Literal`);
    }
    for (const aliasName of compatAliases.get(enumDef.name) ?? []) {
      symbolsByDir.get(dirName)!.push(aliasName);
      const literal = compatAliasLiteralName(aliasName, enumDef);
      if (literal) symbolsByDir.get(dirName)!.push(literal);
    }
  }

  return symbolsByDir;
}

/**
 * The `Literal` companion a compat alias file defines beside its class alias,
 * or undefined when there is nothing to define: the enum has no values, or the
 * baseline name is itself a `*Literal` TypeAlias and so already plays that
 * role for its own class alias.
 */
export function compatAliasLiteralName(aliasName: string, enumDef: Enum): string | undefined {
  if (enumDef.values.length === 0 || aliasName.endsWith('Literal')) return undefined;
  return `${aliasName}Literal`;
}

/**
 * A compat alias file: `<Alias>: TypeAlias = <Canonical>` for a baseline name
 * the spec no longer produces, imported directly (`file`) or lazily across
 * services (`modPath`), plus the `<Alias>Literal` companion the baseline also
 * carried, so `from ... import <Alias>Literal` keeps resolving after a rename.
 */
function renderCompatAliasFile(
  aliasName: string,
  canonicalCls: string,
  source: { file: string } | { modPath: string },
  enumDef: Enum,
): string {
  const literal = compatAliasLiteralName(aliasName, enumDef);
  const literalLines = literal ? [literalTypeAlias(literal, enumDef)] : [];
  const exported = [aliasName, ...(literal ? [literal] : [])].map((name) => `"${name}"`).join(', ');
  if ('file' in source) {
    return [
      `from typing import ${literal ? 'Literal, ' : ''}TypeAlias`,
      `from .${source.file} import ${canonicalCls}`,
      '',
      `${aliasName}: TypeAlias = ${canonicalCls}`,
      ...literalLines,
      `__all__ = [${exported}]`,
    ].join('\n');
  }
  // Cross-service: TYPE_CHECKING + __getattr__ avoids the circular import a
  // service barrel's eager re-exports would otherwise trigger.
  return [
    `from typing import TYPE_CHECKING${literal ? ', Literal, TypeAlias' : ''}`,
    '',
    'if TYPE_CHECKING:',
    `    from ${source.modPath} import ${canonicalCls} as ${aliasName}`,
    'else:',
    '    def __getattr__(name: str):',
    `        if name == "${aliasName}":`,
    `            from ${source.modPath} import ${canonicalCls}`,
    `            return ${canonicalCls}`,
    '        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")',
    ...literalLines,
    `__all__ = [${exported}]`,
  ].join('\n');
}

/** `<name>: TypeAlias = Literal[...]` over the enum's distinct wire values. */
function literalTypeAlias(name: string, enumDef: Enum): string {
  const seen = new Set<string>();
  const literals: string[] = [];
  for (const v of enumDef.values) {
    const key = String(v.value);
    if (seen.has(key)) continue;
    seen.add(key);
    literals.push(
      typeof v.value === 'string'
        ? pythonStringLiteral(v.value)
        : typeof v.value === 'boolean'
          ? v.value
            ? 'True'
            : 'False'
          : key,
    );
  }
  return `${name}: TypeAlias = Literal[${literals.join(', ')}]`;
}

function enumValueHash(enumDef: Enum): string {
  return [...enumDef.values]
    .map((value) => String(value.value))
    .sort()
    .join('|');
}
