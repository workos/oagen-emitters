import fs from 'node:fs';

/**
 * A `serializers.spec.ts` file from an earlier run: its suites and its imports.
 *
 * The generator writes one `describe('<Type>Serializer', ...)` block for each
 * model. A protected type (`@oagen-ignore-file`) can have a custom serializer
 * or type arguments that the spec does not supply, so the generator cannot
 * write the suite of that type again. It copies the block from this file, with
 * the imports that the block uses.
 */
export interface PriorSerializerSuites {
  /** The lines of each `describe` block, by the name of its type. */
  suites: Map<string, string[]>;
  imports: PriorImport[];
}

export interface PriorImport {
  /** The statement as the file has it. */
  text: string;
  /** `import type ...`. */
  typeOnly: boolean;
  source: string;
  defaultName?: string;
  namespaceName?: string;
  /** Each named specifier as the file has it (`a`, `a as b`, `type A`), with its local name. */
  named: Array<{ text: string; local: string }>;
}

const SUITE_START_RE = /^describe\((['"])([\w$]+)Serializer\1,/;
const SUITE_END_RE = /^\}\);?\s*$/;
const ONE_LINE_SUITE_RE = /\}\);?\s*$/;
const IMPORT_RE = /^import\s+(type\s+)?([^;'"]*?)\s+from\s+(['"])([^'"]+)\3;?[ \t]*$/gm;

/** Read the suites and the imports of `file`. Returns undefined when there is no such file. */
export function readPriorSerializerSuites(file: string): PriorSerializerSuites | undefined {
  if (!fs.existsSync(file)) return undefined;
  return parsePriorSerializerSuites(fs.readFileSync(file, 'utf8'));
}

export function parsePriorSerializerSuites(content: string): PriorSerializerSuites {
  // The engine keeps each `@oagen-ignore` region, and the imports of that
  // region, when it writes the file. A suite in a region is not ours to copy.
  const lines = withoutIgnoreRegions(content.split('\n'));

  const suites = new Map<string, string[]>();
  for (let start = 0; start < lines.length; start++) {
    const name = lines[start].match(SUITE_START_RE)?.[2];
    if (!name) continue;
    let end = start;
    if (!ONE_LINE_SUITE_RE.test(lines[start])) {
      end = lines.findIndex((line, index) => index > start && SUITE_END_RE.test(line));
      // A block with no end is not a suite that the generator can copy.
      if (end < 0) break;
    }
    if (!suites.has(name)) suites.set(name, lines.slice(start, end + 1));
    start = end;
  }

  const imports: PriorImport[] = [];
  for (const match of lines.join('\n').matchAll(IMPORT_RE)) {
    const [text, typeOnly, clause, , source] = match;
    const parsed: PriorImport = { text: text.trimEnd(), typeOnly: typeOnly !== undefined, source, named: [] };
    const braces = clause.match(/\{([^}]*)\}/);
    for (const specifier of braces?.[1].split(',') ?? []) {
      const trimmed = specifier.trim();
      if (!trimmed) continue;
      const local = trimmed
        .split(/\s+as\s+/)
        .pop()!
        .replace(/^type\s+/, '');
      parsed.named.push({ text: trimmed, local });
    }
    for (const part of clause.replace(/\{[^}]*\}/, '').split(',')) {
      const trimmed = part.trim();
      const namespaceName = trimmed.match(/^\*\s+as\s+([\w$]+)$/)?.[1];
      if (namespaceName) parsed.namespaceName = namespaceName;
      else if (/^[\w$]+$/.test(trimmed)) parsed.defaultName = trimmed;
    }
    imports.push(parsed);
  }

  return { suites, imports };
}

/**
 * The import statements that `block` needs from the earlier file, without the
 * names in `declared` (the file has an import of each of those). Each name
 * that a statement brings in goes into `declared`.
 *
 * A statement keeps its text when the block uses each of its names. If not,
 * the statement that this function writes has only the names that it uses.
 */
export function importsForSuite(block: string[], prior: PriorSerializerSuites, declared: Set<string>): PriorImport[] {
  const text = block.join('\n');
  const needed: PriorImport[] = [];
  for (const statement of prior.imports) {
    const use = (local: string | undefined): local is string =>
      local !== undefined && !declared.has(local) && identifierUsed(text, local);
    const named = statement.named.filter((specifier) => use(specifier.local));
    const defaultName = use(statement.defaultName) ? statement.defaultName : undefined;
    const namespaceName = use(statement.namespaceName) ? statement.namespaceName : undefined;
    const locals = [defaultName, namespaceName, ...named.map((specifier) => specifier.local)].filter(
      (local): local is string => local !== undefined,
    );
    if (locals.length === 0) continue;
    for (const local of locals) declared.add(local);

    const whole =
      named.length === statement.named.length &&
      defaultName === statement.defaultName &&
      namespaceName === statement.namespaceName;
    if (whole) {
      needed.push(statement);
      continue;
    }
    const clause = [
      defaultName,
      namespaceName && `* as ${namespaceName}`,
      named.length > 0 && `{ ${named.map((specifier) => specifier.text).join(', ')} }`,
    ].filter(Boolean);
    needed.push({
      ...statement,
      defaultName,
      namespaceName,
      named,
      text: `import ${statement.typeOnly ? 'type ' : ''}${clause.join(', ')} from '${statement.source}';`,
    });
  }
  return needed;
}

function identifierUsed(text: string, name: string): boolean {
  const escaped = name.replace(/[$]/g, '\\$');
  return new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])`).test(text);
}

function withoutIgnoreRegions(lines: string[]): string[] {
  const kept: string[] = [];
  let ignored = false;
  for (const line of lines) {
    if (!ignored && line.includes('@oagen-ignore-start')) {
      ignored = true;
      continue;
    }
    if (ignored) {
      if (line.includes('@oagen-ignore-end')) ignored = false;
      continue;
    }
    kept.push(line);
  }
  return kept;
}
