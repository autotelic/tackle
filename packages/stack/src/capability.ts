import { randomUUID } from "node:crypto"
import { Data, Effect } from "effect"
import type { ExecResult } from "./msb.ts"
import type { Backend, CapabilityRef, ResolvedLease } from "./spec.ts"

/**
 * Capability leases.
 *
 * A provider resolves a reference; the kernel decides which sink receives the value. Deadbolt is
 * the human's vault, Doppler is the fleet's config, `env` is the CI replay lane. Nothing here
 * writes a value to the ledger or the stack.
 */

export class CapabilityError extends Data.TaggedError("CapabilityError")<{
  readonly message: string
}> {}

export type CapabilityExec = (argv: ReadonlyArray<string>) => Promise<ExecResult>

const output = (result: ExecResult): string => {
  if (result.code !== 0)
    throw new CapabilityError({
      message: "capability command exited " + result.code + ": " + result.stderr.trim(),
    })
  return result.stdout.trim()
}

const deadbolt = (
  entry: CapabilityRef,
  exec: CapabilityExec,
): Effect.Effect<string, CapabilityError> =>
  Effect.gen(function* () {
    if (entry.ref === undefined)
      return yield* Effect.fail(
        new CapabilityError({ message: "deadbolt needs a deadbolt:// ref" }),
      )
    const result = yield* Effect.tryPromise({
      try: () => exec(["deadbolt", "read", entry.ref as string]),
      catch: (cause) =>
        new CapabilityError({
          message: "deadbolt: " + (cause instanceof Error ? cause.message : String(cause)),
        }),
    })
    return yield* Effect.try({
      try: () => output(result),
      catch: (cause) =>
        cause instanceof CapabilityError ? cause : new CapabilityError({ message: String(cause) }),
    })
  })

const doppler = (
  entry: CapabilityRef,
  exec: CapabilityExec,
): Effect.Effect<string, CapabilityError> =>
  Effect.gen(function* () {
    if (entry.ref === undefined)
      return yield* Effect.fail(new CapabilityError({ message: "doppler needs a KEY reference" }))
    const result = yield* Effect.tryPromise({
      try: () => exec(["doppler", "secrets", "get", entry.ref as string, "--plain"]),
      catch: (cause) =>
        new CapabilityError({
          message: "doppler: " + (cause instanceof Error ? cause.message : String(cause)),
        }),
    })
    return yield* Effect.try({
      try: () => output(result),
      catch: (cause) =>
        cause instanceof CapabilityError ? cause : new CapabilityError({ message: String(cause) }),
    })
  })

const environment = (entry: CapabilityRef): Effect.Effect<string, CapabilityError> =>
  Effect.gen(function* () {
    if (entry.ref === undefined)
      return yield* Effect.fail(new CapabilityError({ message: "env needs a variable name" }))
    const value = process.env[entry.ref]
    return value === undefined || value === ""
      ? yield* Effect.fail(new CapabilityError({ message: entry.ref + " is not set" }))
      : value
  })

export const resolveCapability = (
  entry: CapabilityRef,
  exec: CapabilityExec,
): Effect.Effect<string, CapabilityError> =>
  entry.via === "deadbolt"
    ? deadbolt(entry, exec)
    : entry.via === "doppler"
      ? doppler(entry, exec)
      : environment(entry)

export const leaseOf = (input: {
  readonly entry: CapabilityRef
  readonly exec: CapabilityExec
  readonly ttlSeconds: number
  readonly now?: number | undefined
}): Effect.Effect<ResolvedLease, CapabilityError> =>
  Effect.gen(function* () {
    const value = yield* resolveCapability(input.entry, input.exec)
    const now = input.now ?? Date.now()
    return {
      id: randomUUID(),
      account: input.entry.account,
      tier: input.entry.tier,
      expiresAt: new Date(now + input.ttlSeconds * 1000).toISOString(),
      value,
    }
  })

/** Where a value lands. HTTP egress is brokered; a protocol without headers gets the env. */
export type Sink = "egress" | "env"

export const sinkFor = (backend: Backend): Sink => (backend === "e2b" ? "env" : "egress")
