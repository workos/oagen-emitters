import type { EmitterContext } from '@workos/oagen';
import { readPriorFile } from './flat-merge.js';

/** The first Go release in which `encoding/json` reads the `omitzero` tag option. */
const MIN_GO_VERSION = { major: 1, minor: 24 };

/**
 * Refuse to generate into an SDK whose `go.mod` permits a Go release older
 * than {@link MIN_GO_VERSION}.
 *
 * Optional slices and maps carry `omitzero` (see `optionalJsonTag`). An older
 * release does not report an unknown tag option: it ignores `omitzero` and
 * encodes each nil slice or map as `null`. The SDK then sends `null` for each
 * list that the caller did not set, and the build and the tests of the SDK on a
 * newer release show nothing. The `go` directive is the one control that keeps
 * an older release from compiling the package, so it must rise first.
 *
 * An output directory without a `go.mod` (a new SDK, a scratch run, a unit
 * test) has no declared minimum and is not checked.
 */
export function assertGoVersionReadsOmitzero(ctx: EmitterContext): void {
  const goMod = readPriorFile('go.mod', ctx);
  if (goMod === null) return;

  // A `go.mod` with no `go` directive means Go 1.16 to the toolchain.
  const match = goMod.match(/^go\s+(\d+)\.(\d+)/m);
  const declared = match ? { major: Number(match[1]), minor: Number(match[2]) } : { major: 1, minor: 16 };
  const supported =
    declared.major > MIN_GO_VERSION.major ||
    (declared.major === MIN_GO_VERSION.major && declared.minor >= MIN_GO_VERSION.minor);
  if (supported) return;

  const minimum = `${MIN_GO_VERSION.major}.${MIN_GO_VERSION.minor}`;
  const found = match ? `"go ${declared.major}.${declared.minor}"` : 'no go directive';
  throw new Error(
    `Go emitter: go.mod in ${ctx.outputDir} has ${found}, and the generated code needs Go ${minimum} or later. ` +
      'Optional slices and maps use the omitzero JSON tag option. An older Go release ignores that option ' +
      'and sends null for each list that the caller did not set. ' +
      `Set the go directive to ${minimum} or later, then generate again.`,
  );
}
