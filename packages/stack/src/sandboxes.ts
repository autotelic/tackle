import { Effect } from "effect"
import type { Msb, ExecResult, ExecOptions } from "./msb.ts"
import type { FrontDoor } from "./spec.ts"

/**
 * The three verbs a harness needs: open, suspend, remove.
 *
 * `open` returns a handle with `exec` and `start`; everything above it is a Layer. This is the
 * same shape `AI.Sandboxes` expects, kept dependency-free until that package is adopted.
 */

export interface SandboxHandle {
  readonly exec: (
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
  ) => Effect.Effect<ExecResult, import("./msb.ts").MsbError>
  readonly start: (
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
  ) => Effect.Effect<ExecResult, import("./msb.ts").MsbError>
}

export interface Sandboxes {
  readonly open: (key: string) => Effect.Effect<SandboxHandle, import("./msb.ts").MsbError>
  readonly suspend: (key: string) => Effect.Effect<void, import("./msb.ts").MsbError>
  readonly remove: (key: string) => Effect.Effect<void, import("./msb.ts").MsbError>
}

export interface SandboxesInput {
  readonly msb: Msb
  readonly golden: string
  readonly frontDoor: FrontDoor
  /** The leased host port for a key; the ledger owns it, not this module. */
  readonly hostPortOf: (key: string) => number
  readonly boot?: ReadonlyArray<string> | undefined
}

const nameOf = (key: string): string => "sbx-" + key

export const makeSandboxes = (input: SandboxesInput): Sandboxes => ({
  open: (key) =>
    Effect.gen(function* () {
      const name = nameOf(key)
      const existing = yield* input.msb.inspect(name)
      if (existing === undefined) {
        yield* input.msb
          .fork({
            source: input.golden,
            id: name,
            hostPort: input.hostPortOf(key),
            guestPort: input.frontDoor.guestPort,
          })
          .pipe(
            Effect.catch(() =>
              Effect.gen(function* () {
                yield* input.msb.create({
                  id: name,
                  image: input.golden,
                  hostPort: input.hostPortOf(key),
                  guestPort: input.frontDoor.guestPort,
                  cpus: 2,
                  memoryMib: 1536,
                  from: { name: input.golden, checkpoint: "ready" },
                })
                yield* input.msb.exec(name, ["sh", "-lc", (input.boot ?? ["true"]).join(" && ")])
              }),
            ),
          )
      } else if (existing.status.toLowerCase() === "stopped") {
        yield* input.msb.start(name)
      }
      return {
        exec: (argv, options) => input.msb.exec(name, argv, options),
        start: (argv, options) => input.msb.exec(name, argv, options),
      }
    }),

  suspend: (key) => input.msb.pause(nameOf(key)),
  remove: (key) => input.msb.remove(nameOf(key)),
})
