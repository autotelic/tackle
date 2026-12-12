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

const exit = (result: ExecResult): void => {
  if (result.code !== 0)
    throw new CapabilityError({
      message: "capability command exited " + result.code + ": " + result.stderr.trim(),
    })
}

const output = (result: ExecResult): string => {
  exit(result)
  return result.stdout.trim()
}

/**
 * The value path. Only a sink that genuinely needs the literal value in an environment map
 * uses it: a host worker or a guest cannot reach Deadbolt's host-pid-scoped broker (ADR 0025),
 * so `read` is the one delivery channel there. Anything that can wrap its command instead
 * should use `probeCapability`, which never returns a value.
 */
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

/**
 * The broker path: prove a reference resolves without returning its value.
 *
 * `deadbolt run --broker` is a one-shot command wrapper, not a handle: its `--route` needs an
 * upstream URL per alias, and a `CapabilityRef` carries only a `deadbolt://` locator. `run
 * --env NAME=REF` is the generic wrap that follows from the ref alone: Deadbolt resolves the
 * ref and injects it into the child, and this process never sees it. The child is `true`
 * because minting a lease proves the ref, it does not perform the use.
 */
const deadboltProbe = (
  entry: CapabilityRef,
  exec: CapabilityExec,
): Effect.Effect<void, CapabilityError> =>
  Effect.gen(function* () {
    if (entry.ref === undefined)
      return yield* Effect.fail(
        new CapabilityError({ message: "deadbolt needs a deadbolt:// ref" }),
      )
    const result = yield* Effect.tryPromise({
      try: () => exec(["deadbolt", "run", "--env", "DEADBOLT_PROBE=" + entry.ref, "--", "true"]),
      catch: (cause) =>
        new CapabilityError({
          message: "deadbolt: " + (cause instanceof Error ? cause.message : String(cause)),
        }),
    })
    // Deliberately no `output(result)`: the child's stdout is never read here, so even a
    // command that echoed its environment cannot put a value into this process.
    yield* Effect.try({
      try: () => exit(result),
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

/**
 * Resolve a reference to the literal value. This is the environment sink: a worker or guest
 * that receives its configuration as an env map, and cannot wrap its own command in Deadbolt.
 */
export const resolveCapability = (
  entry: CapabilityRef,
  exec: CapabilityExec,
): Effect.Effect<string, CapabilityError> =>
  entry.via === "deadbolt"
    ? deadbolt(entry, exec)
    : entry.via === "doppler"
      ? doppler(entry, exec)
      : environment(entry)

/**
 * Prove a reference resolves without handing its value to this process. A lease is a grant,
 * not a value: callers that will make the use themselves (HTTP egress, a command they can
 * wrap) take this path.
 */
export const probeCapability = (
  entry: CapabilityRef,
  exec: CapabilityExec,
): Effect.Effect<void, CapabilityError> =>
  entry.via === "deadbolt"
    ? deadboltProbe(entry, exec)
    : entry.via === "doppler"
      ? doppler(entry, exec).pipe(Effect.asVoid)
      : environment(entry).pipe(Effect.asVoid)

export const leaseOf = (input: {
  readonly entry: CapabilityRef
  readonly exec: CapabilityExec
  readonly ttlSeconds: number
  readonly now?: number | undefined
}): Effect.Effect<ResolvedLease, CapabilityError> =>
  Effect.gen(function* () {
    yield* probeCapability(input.entry, input.exec)
    const now = input.now ?? Date.now()
    return {
      id: randomUUID(),
      account: input.entry.account,
      tier: input.entry.tier,
      expiresAt: new Date(now + input.ttlSeconds * 1000).toISOString(),
    }
  })

/** Where a value lands. HTTP egress is brokered; a protocol without headers gets the env. */
export type Sink = "egress" | "env"

export const sinkFor = (backend: Backend): Sink => (backend === "e2b" ? "env" : "egress")
