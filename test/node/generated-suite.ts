import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { GeneratedFile } from '@workos/oagen';

const TSC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/.bin/tsc');

/** Write each generated file below `root`. As the engine does, keep an existing file that has `skipIfExists`. */
export function writeGenerated(root: string, files: GeneratedFile[]): void {
  for (const file of files) {
    const target = path.join(root, file.path);
    if (file.skipIfExists && fs.existsSync(target)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
}

/**
 * Type-check the generated suite `specFile` and each file that it imports,
 * with the strict options of the SDK. Returns the compiler output, which is
 * empty when the suite has no error.
 */
export function typecheckSuite(root: string, specFile: string): string {
  fs.writeFileSync(
    path.join(root, 'suite-globals.d.ts'),
    [
      'declare function describe(name: string, fn: () => void): void;',
      'declare function it(name: string, fn: () => void): void;',
      'declare const expect: { (value: unknown): any; objectContaining(value: unknown): any };',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        resolveJsonModule: true,
        esModuleInterop: true,
        skipLibCheck: true,
        types: [],
      },
      files: [specFile, 'suite-globals.d.ts'],
    }),
  );
  try {
    execFileSync(TSC, ['-p', root], { encoding: 'utf8', stdio: 'pipe' });
    return '';
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return `${stdout ?? ''}${stderr ?? ''}` || String(error);
  }
}

/**
 * Run the generated suite `specFile` against the generated serializers.
 * Returns the name of each test, by result.
 */
export async function runSuite(root: string, specFile: string): Promise<{ passed: string[]; failed: string[] }> {
  const passed: string[] = [];
  const failed: string[] = [];
  const scope: string[] = [];
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { describe: globals.describe, it: globals.it };
  globals.describe = (name: string, fn: () => void) => {
    scope.push(name);
    fn();
    scope.pop();
  };
  globals.it = (name: string, fn: () => void) => {
    const title = [...scope, name].join(' > ');
    try {
      fn();
      passed.push(title);
    } catch (error) {
      failed.push(`${title}: ${(error as Error).message}`);
    }
  };
  try {
    await import(/* @vite-ignore */ pathToFileURL(path.join(root, specFile)).href);
  } finally {
    globals.describe = saved.describe;
    globals.it = saved.it;
  }
  return { passed, failed };
}
