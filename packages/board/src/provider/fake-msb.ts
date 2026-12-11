import { Effect } from "effect"
import type { ExecResult, Msb } from "./msb.ts"

export const execOk = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" })

/** A fake engine: every verb is a no-op unless a test replaces it. */
export const fakeMsb = (overrides: Partial<Msb> = {}): Msb => ({
  list: Effect.succeed([]),
  inspect: () => Effect.succeed(undefined),
  create: () => Effect.void,
  fork: () => Effect.void,
  start: () => Effect.void,
  stop: () => Effect.void,
  remove: () => Effect.void,
  pause: () => Effect.void,
  resume: () => Effect.void,
  snapshot: () => Effect.void,
  exec: () => Effect.succeed(execOk()),
  configureSnapshots: () => Effect.void,
  ...overrides,
})
