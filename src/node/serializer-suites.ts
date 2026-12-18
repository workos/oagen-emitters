import fs from 'node:fs';

/**
 * A `serializers.spec.ts` file from an earlier run: its suites and its imports.
 *
 * The generator writes one `describe('<Type>Serializer', ...)` block for each
 * model. A protected type (`@oagen-ignore-file`) can have a custom serializer
 * or type arguments that the spec does not supply, so the generator cannot
 * write the suite of that type again. It copies the block from this file, with
 * the imports that the block uses.
 *
 * The generator copies the block, the comment lines directly above it, and
 * its imports. Other code at the top level of the file belongs in an
 * `@oagen-ignore-start` / `@oagen-ignore-end` region, which the engine keeps.
 */
export interface PriorSerializerSuites {
  /** The lines of each `describe` block, by the name of its type. */
  suites: Map<string, string[]>;
  /** Each import that brings in a name. */
  imports: PriorImport[];
  /**
   * Each import that brings in no name (`import './setup';`), as the file has
   * it. No suite refers to such an import, so a file with a copied suite
   * keeps each of them.
   */
  sideEffectImports: string[];
}

export interface PriorImport {
  /** The statement as the file has it, with a comment that follows it on the line. */
  text: string;
  /** `import type ...`. */
  typeOnly: boolean;
  source: string;
  defaultName?: string;
  namespaceName?: string;
  /** Each named specifier as the file has it (`a`, `a as b`, `type A`), with its local name. */
  named: Array<{ text: string; local: string }>;
}

const SUITE_START_RE = /^describe(?:\.(?:skip|only))?\((['"`])([\w$]+)Serializer\1,/;
const SUITE_END_RE = /^\}\);?\s*$/;
const ONE_LINE_SUITE_RE = /\}\);?\s*$/;
const TOP_LEVEL_STATEMENT_RE = /^(?:import|describe)\b/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*)/;
const SIDE_EFFECT_IMPORT_RE = /^import\s*(['"])[^'"]+\1/;

/** Read the suites and the imports of `file`. Returns undefined when there is no such file. */
export function readPriorSerializerSuites(file: string): PriorSerializerSuites | undefined {
  if (!fs.existsSync(file)) return undefined;
  return parsePriorSerializerSuites(fs.readFileSync(file, 'utf8'));
}

export function parsePriorSerializerSuites(content: string): PriorSerializerSuites {
  // The engine keeps each `@oagen-ignore` region, and the imports of that
  // region, when it writes the file. A suite in a region is not ours to copy.
  const lines = withoutIgnoreRegions(content.replace(/\r\n/g, '\n').split('\n'));
  return { suites: readSuites(lines), ...readImports(lines) };
}

function readSuites(lines: string[]): Map<string, string[]> {
  const suites = new Map<string, string[]>();
  for (let start = 0; start < lines.length; start++) {
    const name = lines[start].match(SUITE_START_RE)?.[2];
    if (!name) continue;
    const end = suiteEnd(lines, start);
    // A block with no end is not a suite that the generator can copy.
    if (end === undefined) continue;
    // A comment directly above the block is a part of the suite (a note, or
    // a directive for the linter).
    let from = start;
    while (from > 0 && COMMENT_LINE_RE.test(lines[from - 1])) from--;
    if (!suites.has(name)) suites.set(name, lines.slice(from, end + 1));
    start = end;
  }
  return suites;
}

/**
 * The line that ends the suite that starts at `start`: the first `});` in the
 * first column that closes each bracket of the block. The text of a template
 * literal can have such a line, and that line does not end the suite.
 *
 * `openBrackets` does not know a regular expression literal. If no line gives
 * a block with each bracket closed, the first `});` in the first column ends
 * the suite.
 */
function suiteEnd(lines: string[], start: number): number | undefined {
  if (ONE_LINE_SUITE_RE.test(lines[start])) return start;
  let first: number | undefined;
  for (let end = start + 1; end < lines.length; end++) {
    if (TOP_LEVEL_STATEMENT_RE.test(lines[end])) {
      // The next statement of the top level is not a part of this suite. The
      // text of a template literal can look like one.
      const open = openBrackets(lines.slice(start, end).join('\n'));
      if (open?.[open.length - 1] !== '`') break;
    }
    if (!SUITE_END_RE.test(lines[end])) continue;
    if (openBrackets(lines.slice(start, end + 1).join('\n'))?.length === 0) return end;
    first ??= end;
  }
  return first;
}

/**
 * The brackets of `text` that have no pair yet, outside each string and each
 * comment. A template literal is a bracket too (`` ` ``), with `${` for each
 * expression in it. Returns undefined when a bracket closes the wrong one.
 */
function openBrackets(text: string): string[] | undefined {
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (open[open.length - 1] === '`') {
      if (char === '\\') i++;
      else if (char === '`') open.pop();
      else if (char === '$' && text[i + 1] === '{') {
        open.push('${');
        i++;
      }
      continue;
    }
    if (char === '/' && text[i + 1] === '/') {
      const lineEnd = text.indexOf('\n', i);
      if (lineEnd < 0) break;
      i = lineEnd;
    } else if (char === '/' && text[i + 1] === '*') {
      const commentEnd = text.indexOf('*/', i + 2);
      if (commentEnd < 0) break;
      i = commentEnd + 1;
    } else if (char === "'" || char === '"') {
      for (i++; i < text.length && text[i] !== char; i++) if (text[i] === '\\') i++;
    } else if (char === '`' || char === '(' || char === '[' || char === '{') {
      open.push(char);
    } else if (char === ')' || char === ']') {
      if (open.pop() !== (char === ')' ? '(' : '[')) return undefined;
    } else if (char === '}') {
      const opener = open.pop();
      if (opener !== '{' && opener !== '${') return undefined;
    }
  }
  return open;
}

function readImports(lines: string[]): Pick<PriorSerializerSuites, 'imports' | 'sideEffectImports'> {
  const imports: PriorImport[] = [];
  const sideEffectImports: string[] = [];
  for (let start = 0; start < lines.length; start++) {
    if (!/^import\b/.test(lines[start])) continue;
    if (SIDE_EFFECT_IMPORT_RE.test(withoutComments(lines[start]))) {
      sideEffectImports.push(lines[start]);
      continue;
    }
    // A statement can have more than one line. It ends at the line that has
    // the name of its module.
    for (let end = start; end < lines.length; end++) {
      if (end > start && TOP_LEVEL_STATEMENT_RE.test(lines[end])) break;
      const statement = parseImport(lines.slice(start, end + 1).join('\n'));
      if (!statement) continue;
      imports.push(statement);
      start = end;
      break;
    }
  }
  return { imports, sideEffectImports };
}

/** Parse one import statement. Returns undefined when `text` is not a full statement that brings in a name. */
function parseImport(text: string): PriorImport | undefined {
  const code = withoutComments(text);
  const required = code.match(/^import\s+([\w$]+)\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)/);
  if (required) return { text, typeOnly: false, source: required[3], defaultName: required[1], named: [] };

  const match = code.match(/^import\s+(type\s+)?([^'"]*?)\s*\bfrom\s*(['"])([^'"]+)\3/);
  if (!match) return undefined;
  const [, typeOnly, clause, , source] = match;
  const statement: PriorImport = { text, typeOnly: typeOnly !== undefined, source, named: [] };
  const braces = clause.match(/\{([^}]*)\}/);
  for (const specifier of braces?.[1].split(',') ?? []) {
    const trimmed = specifier.trim().replace(/\s+/g, ' ');
    if (!trimmed) continue;
    const local = trimmed
      .split(' as ')
      .pop()!
      .replace(/^type /, '');
    statement.named.push({ text: trimmed, local });
  }
  for (const part of clause.replace(/\{[^}]*\}/, '').split(',')) {
    const trimmed = part.trim();
    const namespaceName = trimmed.match(/^\*\s+as\s+([\w$]+)$/)?.[1];
    if (namespaceName) statement.namespaceName = namespaceName;
    else if (/^[\w$]+$/.test(trimmed)) statement.defaultName = trimmed;
  }
  return statement;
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

/**
 * Whether `text` refers to the identifier `name`. A property of the same name
 * (`value.name`) is no reference, and a spread (`...name`) is one.
 *
 * The check reads strings and comments too. Thus it can keep an import that
 * the block does not use, and it never drops one that the block uses.
 */
function identifierUsed(text: string, name: string): boolean {
  const escaped = name.replace(/[$]/g, '\\$');
  return new RegExp(`(?<![\\w$])(?<!(?<!\\.\\.)\\.)${escaped}(?![\\w$])`).test(text);
}

/** `text` without its comments. A string keeps a `//` that it holds. */
function withoutComments(text: string): string {
  return text.replace(/(['"])(?:\\.|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
    match.startsWith('/') ? '' : match,
  );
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
