import { treadleHarness, type RunSessionOptions, type SessionOutcome } from "@autotelic/treadle"
import { Data } from "effect"

/**
 * The harness the kernel runs a turn on.
 *
 * A conversation names its harness (`pi` or `opencode`); the kernel only knows the seam. Pi is
 * treadle's implementation. OpenCode is `@alchemy.run/opencode`'s harness, with the bench as
 * its sandbox; an unwired kind is a refusal, never a fallback to Pi.
 */
export type HarnessKind = "pi" | "opencode"

/** What a harness needs beyond the turn itself. */
export interface HarnessContext {
  /**
   * The bench OpenCode runs its tools in. Pi works on `cwd` directly, so it ignores this;
   * OpenCode refuses without it rather than silently working on the host.
   */
  readonly bench?: string | undefined
}

export class HarnessUnavailable extends Data.TaggedError("HarnessUnavailable")<{
  readonly kind: HarnessKind
  readonly message: string
}> {}

/** The kind a `harness:<kind>` worker names, or undefined when the worker is not a harness. */
export const harnessKind = (worker: string): HarnessKind | undefined => {
  if (!worker.startsWith("harness:")) return undefined
  const kind = worker.slice("harness:".length)
  return kind === "pi" || kind === "opencode" ? kind : undefined
}

export const runHarness = (
  kind: HarnessKind,
  options: RunSessionOptions,
  context: HarnessContext = {},
): Promise<SessionOutcome> => {
  if (kind === "pi") return treadleHarness().run(options)
  if (context.bench === undefined)
    return Promise.reject(
      new HarnessUnavailable({
        kind,
        message: "the OpenCode harness needs a bench; this pass named none",
      }),
    )
  // Imported here: the Pi path must not load the OpenCode host, its SQLite or its model layer.
  return import("./opencode.ts").then(({ openCodeHarness }) =>
    openCodeHarness({ bench: context.bench as string }, options),
  )
}
