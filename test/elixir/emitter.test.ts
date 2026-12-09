import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { elixirEmitter } from '../../src/elixir/index.js';
import { makeSpec, makeCtx } from './helpers.js';

/**
 * Run the format command with a `mix` that only records its arguments, one
 * line for each call. `status` is the exit status of that `mix`.
 */
function runFormatCommand(files: string[], status = 0): { calls: string[]; exitStatus: number | null } {
  const dir = mkdtempSync(join(tmpdir(), 'oagen-elixir-format-'));
  try {
    const log = join(dir, 'calls.log');
    const mix = join(dir, 'mix');
    writeFileSync(mix, `#!/bin/sh\necho "$@" >> "${log}"\nexit ${status}\n`);
    chmodSync(mix, 0o755);
    writeFileSync(log, '');
    const { cmd, args } = elixirEmitter.formatCommand!(dir)!;
    const result = spawnSync(cmd, [...args, ...files], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    return { calls, exitStatus: result.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('elixir/emitter', () => {
  it('generateClient returns empty array (client, Cast, and Page are hand-maintained in the target SDK)', () => {
    const spec = makeSpec();
    expect(elixirEmitter.generateClient!(spec, makeCtx(spec))).toEqual([]);
  });

  it('generateErrors returns empty array (errors.ex is hand-maintained in the target SDK)', () => {
    expect(elixirEmitter.generateErrors!(makeCtx(makeSpec()))).toEqual([]);
  });

  it('formats the Elixir sources two times, because one pass of mix format is not always a fixed point', () => {
    const { calls, exitStatus } = runFormatCommand(['lib/acme/a.ex', 'test/fixtures/b.json', 'test/acme/c_test.exs']);
    expect(exitStatus).toBe(0);
    expect(calls).toEqual(['format lib/acme/a.ex test/acme/c_test.exs', 'format lib/acme/a.ex test/acme/c_test.exs']);
  });

  it('does not call mix format when the batch has no Elixir source', () => {
    const { calls, exitStatus } = runFormatCommand(['test/fixtures/b.json', 'README.md']);
    expect(exitStatus).toBe(0);
    expect(calls).toEqual([]);
  });

  it('stops and fails when mix format fails', () => {
    const { calls, exitStatus } = runFormatCommand(['lib/acme/a.ex'], 1);
    expect(exitStatus).not.toBe(0);
    expect(calls).toEqual(['format lib/acme/a.ex']);
  });
});
