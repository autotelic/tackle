import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Effect } from "effect"
import { waitForDoor } from "./bench.ts"
import { installEnvFile } from "./env.ts"
import { MsbError, type Msb, type SandboxInfo } from "./msb.ts"
import type { GoldenSpec } from "./spec.ts"

/**
 * The golden: one warm bench per project, built once and forked by every workstream.
 *
 * Its `install`, `seed` and `boot` commands are the whole build contract. A golden is retained:
 * deleting the stack snapshots and stops it, never removes it.
 */

export interface GoldenProps extends GoldenSpec {
  readonly hostPort?: number | undefined
}

export interface GoldenAttributes {
  readonly id: string
  readonly status: string
  readonly hostPort: number | undefined
}

export type GoldenResource = Alchemy.Resource<"Tackle.Golden", GoldenProps, GoldenAttributes>

export const Golden = Alchemy.Resource<GoldenResource>("Tackle.Golden", {
  defaultRemovalPolicy: "retain",
})

const attributesOf = (spec: GoldenProps, info: SandboxInfo | undefined): GoldenAttributes => ({
  id: spec.id,
  status: info?.status ?? "Unknown",
  hostPort: spec.hostPort,
})

const runAll = (msb: Msb, id: string, commands: ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    for (const command of commands ?? []) yield* msb.exec(id, ["sh", "-lc", command])
  })

/**
 * The environment comes before the seed: `bench-seed` and supervisord both source
 * /etc/bench/env.sh, and a golden that seeds without it fails on DATABASE_URL.
 */
const installEnv = (msb: Msb, spec: GoldenProps): Effect.Effect<void, MsbError> =>
  spec.env === undefined
    ? Effect.void
    : Effect.tryPromise({
        try: () =>
          installEnvFile({
            id: spec.id,
            env: spec.env as Readonly<Record<string, string>>,
            exec: (argv) => Effect.runPromise(msb.exec(spec.id, argv)),
          }),
        catch: (cause) => new MsbError({ message: "golden env: " + String(cause) }),
      })

export const ensureGolden = (
  msb: Msb,
  spec: GoldenProps,
): Effect.Effect<GoldenAttributes, import("./msb.ts").MsbError> =>
  Effect.gen(function* () {
    yield* msb.configureSnapshots(spec.snapshots.maxFilesystemStateMib)
    const existing = yield* msb.inspect(spec.id)
    if (existing === undefined) {
      const guestPort = spec.frontDoor?.guestPort ?? 8080
      yield* msb.create({
        id: spec.id,
        image: spec.image,
        ...(spec.hostPort === undefined ? {} : { hostPort: spec.hostPort }),
        guestPort,
        cpus: spec.resources.cpus,
        memoryMib: spec.resources.memoryMib,
        ...(spec.resources.rootDiskMib === undefined
          ? {}
          : { rootDiskMib: spec.resources.rootDiskMib }),
      })
      yield* installEnv(msb, spec)
      yield* runAll(msb, spec.id, spec.install)
      yield* runAll(msb, spec.id, spec.seed)
      yield* runAll(msb, spec.id, spec.boot)
    } else if (existing.status.toLowerCase() === "stopped") {
      yield* msb.start(spec.id)
      yield* installEnv(msb, spec)
      yield* runAll(msb, spec.id, spec.boot)
    }
    if (spec.frontDoor !== undefined) yield* waitForDoor(msb, spec.id, spec.frontDoor.guestPort)
    return attributesOf(spec, yield* msb.inspect(spec.id))
  })

export const GoldenProvider = (msb: Msb) =>
  Provider.effect(
    Golden,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: GoldenProps }) {
          const info = yield* msb.inspect(olds.id)
          return info === undefined ? undefined : attributesOf(olds, info)
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: GoldenProps }) {
          return yield* ensureGolden(msb, news)
        }),
        delete: Effect.fn(function* ({ output }: { readonly output: GoldenAttributes }) {
          yield* msb
            .snapshot(output.id, "golden-" + new Date().toISOString().replaceAll(":", "-"))
            .pipe(Effect.catch(() => Effect.void))
          yield* msb.stop(output.id).pipe(Effect.catch(() => Effect.void))
        }),
      }
    }),
  )
