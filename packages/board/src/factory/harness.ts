import { treadleHarness, type RunSessionOptions, type SessionOutcome } from "@autotelic/treadle"
import { Data } from "effect"

/**
 * The harness the kernel runs a turn on.
 *
 * A conversation names its harness (`pi` or `opencode`); the kernel only knows the seam. Pi is
 * treadle's implementation. OpenCode's is `@alchemy.run/opencode` (sessions in its own storage,
 * coding tools in the session's sandbox); an unwired kind is a refusal, never a fallback to Pi.
 */
export type HarnessKind = "pi" | "opencode"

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
): Promise<SessionOutcome> =>
  kind === "pi"
    ? treadleHarness().run(options)
    : Promise.reject(
        new HarnessUnavailable({
          kind,
          message:
            "the OpenCode harness is provided by @alchemy.run/opencode; it is not wired into the kernel yet",
        }),
      )
