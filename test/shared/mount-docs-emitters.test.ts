import { describe, expect, it } from 'vitest';
import type { ApiSpec, GeneratedFile } from '@workos/oagen';
import { generateResources as generateKotlinResources } from '../../src/kotlin/resources.js';
import { generateResources as generateElixirResources } from '../../src/elixir/resources.js';
import { nodeEmitter } from '../../src/node/index.js';
import {
  mountDocsContext,
  ORGANIZATIONS_TEXT,
  PIPES_TEXT,
  TAGS_WITH_PIPES,
  TAGS_WITHOUT_PIPES,
  WIDGETS_TEXT,
} from './mount-docs-fixture.js';

// Each emitter that prints a heading for a resource class must take it from
// the same source (`mountTargetDescription`). The fixture is the WorkOS case:
// the first operation of the Pipes class is an operation of the service
// `Organizations`. An emitter that took the heading from the first operation
// printed "Manage organizations." for the Pipes class.
//
// The other emitters (Go, Python, Ruby, PHP, .NET, Rust, Android, iOS) print
// no description of a service, so they have no heading to get wrong.

interface HeadingEmitter {
  language: string;
  generate(tags: ApiSpec['tags']): GeneratedFile[];
  /** The path of the file of a class, from its mount target. */
  file: Record<'Organizations' | 'Pipes' | 'ClientApi', string>;
  /** The text of the generic heading of the Pipes class. `null` when the emitter prints no heading then. */
  genericPipesHeading: string | null;
  /** The line that starts the declaration of the Pipes class. */
  pipesDeclaration: string;
}

const emitters: HeadingEmitter[] = [
  {
    language: 'kotlin',
    generate: (tags) => {
      const { ctx, services } = mountDocsContext(tags);
      return generateKotlinResources(services, ctx);
    },
    file: {
      Organizations: 'src/main/kotlin/com/workos/organizations/Organizations.kt',
      Pipes: 'src/main/kotlin/com/workos/pipes/Pipes.kt',
      ClientApi: 'src/main/kotlin/com/workos/clientapi/ClientApi.kt',
    },
    genericPipesHeading: 'API accessor for Pipes.',
    pipesDeclaration: 'class Pipes(',
  },
  {
    language: 'elixir',
    generate: (tags) => {
      const { ctx, services } = mountDocsContext(tags, { namespace: 'acme', namespacePascal: 'Acme' });
      return generateElixirResources(services, ctx);
    },
    file: {
      Organizations: 'lib/acme/organizations.ex',
      Pipes: 'lib/acme/pipes.ex',
      ClientApi: 'lib/acme/client_api.ex',
    },
    genericPipesHeading: 'Operations for the Pipes API.',
    pipesDeclaration: 'defmodule Acme.Pipes do',
  },
  {
    language: 'node',
    generate: (tags) => {
      const { ctx, services } = mountDocsContext(tags);
      return nodeEmitter.generateResources(services, ctx);
    },
    file: {
      Organizations: 'src/organizations/organizations.ts',
      Pipes: 'src/pipes/pipes.ts',
      ClientApi: 'src/client-api/client-api.ts',
    },
    genericPipesHeading: null,
    pipesDeclaration: 'export class Pipes {',
  },
];

/**
 * The heading of a class: the doc text next to its declaration. A heading
 * above the declaration ends on the line before it. A heading below the
 * declaration starts on the line after it.
 */
function headingOf(files: GeneratedFile[], path: string, declaration: string): string {
  const file = files.find((f) => f.path === path);
  if (!file) throw new Error(`no file ${path} among ${files.map((f) => f.path).join(', ')}`);
  const lines = file.content.split('\n');
  const at = lines.findIndex((line) => line.startsWith(declaration));
  if (at === -1) throw new Error(`no line starts with "${declaration}" in ${path}`);
  return lines.slice(Math.max(0, at - 6), at + 4).join('\n');
}

describe.each(emitters)('$language: the heading of a class that groups two or more services', (emitter) => {
  it('is the text of the declared tag with the name of the class', () => {
    const files = emitter.generate(TAGS_WITH_PIPES);
    const heading = headingOf(files, emitter.file.Pipes, emitter.pipesDeclaration);
    expect(heading).toContain(PIPES_TEXT);
    expect(heading).not.toContain(ORGANIZATIONS_TEXT);
  });

  it('is not the text of the first operation when no tag has the name of the class', () => {
    const files = emitter.generate(TAGS_WITHOUT_PIPES);
    const heading = headingOf(files, emitter.file.Pipes, emitter.pipesDeclaration);
    // The class has operations of two services. The emitter does not make a
    // selection between their descriptions.
    expect(heading).not.toContain(ORGANIZATIONS_TEXT);
    expect(heading).not.toContain(PIPES_TEXT);
    if (emitter.genericPipesHeading === null) {
      // No doc comment ends on the line before the declaration.
      const [above] = heading.split(`\n${emitter.pipesDeclaration}`);
      expect(above).not.toContain('*/');
    } else {
      expect(heading).toContain(emitter.genericPipesHeading);
    }
  });

  it('is the same when the document has no tags', () => {
    const withoutTag = headingOf(emitter.generate(TAGS_WITHOUT_PIPES), emitter.file.Pipes, emitter.pipesDeclaration);
    const withoutTags = headingOf(emitter.generate(undefined), emitter.file.Pipes, emitter.pipesDeclaration);
    expect(withoutTags).toBe(withoutTag);
  });

  it('does not put the text of the Pipes class into the files of the other classes', () => {
    const files = emitter.generate(TAGS_WITH_PIPES);
    const content = (path: string) => files.find((f) => f.path === path)!.content;
    expect(content(emitter.file.Organizations)).toContain(ORGANIZATIONS_TEXT);
    expect(content(emitter.file.Organizations)).not.toContain(PIPES_TEXT);
  });

  it('is the description of the service when the class has one service only', () => {
    for (const tags of [TAGS_WITH_PIPES, undefined]) {
      const files = emitter.generate(tags);
      expect(files.find((f) => f.path === emitter.file.ClientApi)!.content).toContain(WIDGETS_TEXT);
    }
  });
});
