import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Effect } from "effect"
import { factoryHome } from "./config.ts"
import { installEnvFile } from "./env.ts"
import { MsbError, type Msb, type SandboxInfo } from "./msb.ts"
import { leasePort, readPorts, releasePort, PortConflict, type PortRange } from "./ports.ts"
import type { BenchProps } from "./spec.ts"

/**
 * A workstream's bench: a fork of a golden, one published port, one boot command.
 *
 * `reconcile` converges: adopt a running sandbox, start a stopped one, or fork the golden when
 * there is none. The boot command is the one thing every bench runs — `supervisord -c …` — so
 * services come back after a restart instead of depending on an ad-hoc exec.
 */

export interface BenchAttributes {
  readonly id: string
  readonly backend: import("./spec.ts").Backend
  readonly status: string
  readonly hostPort: number
  readonly url: string
  readonly home: string
}

export type BenchResource = Alchemy.Resource<"Tackle.Bench", BenchProps, BenchAttributes>

export const Bench = Alchemy.Resource<BenchResource>("Tackle.Bench", {
  defaultRemovalPolicy: "retain",
})

export const benchAttributes = (
  spec: BenchProps,
  info: SandboxInfo | undefined,
  hostPort: number,
): BenchAttributes => ({
  id: spec.id,
  backend: spec.backend,
  status: info?.status ?? "Unknown",
  hostPort,
  url: "https://" + (spec.domain ?? "127.0.0.1") + ":" + hostPort,
  home: homeOf(spec),
})

const defaultBoot: ReadonlyArray<string> = ["supervisord -c /etc/supervisor/supervisord.conf"]

/** The port range a bench leases from when the project does not fix one. */
export const defaultPortRange: PortRange = { start: 32100, end: 32200 }

const homeOf = (spec: BenchProps): string => spec.home ?? factoryHome()

/** The port a bench already owns: fixed by the project, or the one its lease records. */
export const readHostPort = (spec: BenchProps): Effect.Effect<number | undefined, never> =>
  spec.hostPort !== undefined
    ? Effect.succeed(spec.hostPort)
    : Effect.promise(async () => {
        const rows = await readPorts(homeOf(spec))
        return rows.find((row) => row.id === spec.id)?.port
      })

/**
 * Lease the port before anything starts. A declared port wins; otherwise the lease is
 * idempotent per bench id, so a reconcile after a restart returns the same number.
 */
const acquireHostPort = (spec: BenchProps): Effect.Effect<number, PortConflict> =>
  spec.hostPort !== undefined
    ? Effect.succeed(spec.hostPort)
    : Effect.tryPromise({
        try: () =>
          leasePort({
            home: homeOf(spec),
            id: spec.id,
            range: spec.portRange ?? defaultPortRange,
          }).then((lease) => lease.port),
        catch: (cause) =>
          cause instanceof PortConflict ? cause : new PortConflict({ message: String(cause) }),
      })

/** Write the bench's environment before anything reads it. */
const installEnv = (msb: Msb, spec: BenchProps): Effect.Effect<void, MsbError> =>
  spec.env === undefined
    ? Effect.void
    : Effect.tryPromise({
        try: () =>
          installEnvFile({
            id: spec.id,
            env: spec.env as Readonly<Record<string, string>>,
            exec: (argv) => Effect.runPromise(msb.exec(spec.id, argv)),
          }),
        catch: (cause) => new MsbError({ message: "bench env: " + String(cause) }),
      })

const runAll = (
  msb: Msb,
  id: string,
  commands: ReadonlyArray<string> | undefined,
): Effect.Effect<void, MsbError> =>
  Effect.gen(function* () {
    for (const command of commands ?? []) yield* msb.exec(id, ["sh", "-lc", command])
  })

/**
 * Wait for the front door to answer. The front door is a TCP passthrough to the app's TLS
 * listener, so the probe is https; the shell exits non-zero when it never answers, and that
 * exit code is the failure — discarding it turns a dead bench into a successful reconcile.
 */
export const waitForDoor = (msb: Msb, id: string, port: number): Effect.Effect<void, MsbError> =>
  Effect.gen(function* () {
    const result = yield* msb.exec(
      id,
      [
        "sh",
        "-lc",
        `for i in $(seq 1 300); do node -e 'fetch("https://127.0.0.1:${port}/").then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))' && exit 0; sleep 0.2; done; exit 1`,
      ],
      { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } },
    )
    if (result.code !== 0)
      return yield* Effect.fail(
        new MsbError({ message: `bench ${id}: the front door on ${port} did not answer` }),
      )
  })

export const ensureBench = (
  msb: Msb,
  spec: BenchProps,
): Effect.Effect<BenchAttributes, MsbError | PortConflict> =>
  Effect.gen(function* () {
    yield* msb.configureSnapshots(spec.snapshots.maxFilesystemStateMib)
    const hostPort = yield* acquireHostPort(spec)
    const existing = yield* msb.inspect(spec.id)
    if (existing === undefined) {
      const guestPort = spec.frontDoor?.guestPort ?? 8080
      yield* msb.fork({ source: spec.golden, id: spec.id, hostPort, guestPort }).pipe(
        Effect.catch((forkError) =>
          Effect.gen(function* () {
            // A cold create from the image has no repo inside it. Without an install and a
            // seed there is nothing to boot, and a silent empty bench is worse than a refusal.
            if ((spec.install?.length ?? 0) === 0 && (spec.seed?.length ?? 0) === 0)
              return yield* Effect.fail(
                new MsbError({
                  message:
                    `bench ${spec.id}: fork of ${spec.golden} failed (` +
                    forkError.message +
                    ") and the bench declares no install/seed to build itself",
                }),
              )
            yield* msb.create({
              id: spec.id,
              image: spec.image ?? spec.golden,
              hostPort,
              guestPort,
              cpus: spec.resources.cpus,
              memoryMib: spec.resources.memoryMib,
              ...(spec.resources.rootDiskMib === undefined
                ? {}
                : { rootDiskMib: spec.resources.rootDiskMib }),
              from: { name: spec.golden, checkpoint: "ready" },
            })
            yield* installEnv(msb, spec)
            yield* runAll(msb, spec.id, spec.install)
            yield* runAll(msb, spec.id, spec.seed)
            yield* runAll(msb, spec.id, spec.boot ?? defaultBoot)
          }),
        ),
      )
      // A fork inherits the golden's services and environment. The file is rewritten anyway so
      // a later restart reads this bench's values, and the seed rewrites per-bench data (the
      // OAuth redirect URIs are the measured case) without restarting the app.
      yield* installEnv(msb, spec)
      yield* runAll(msb, spec.id, spec.seed)
    } else if (existing.status.toLowerCase() === "stopped") {
      yield* msb.start(spec.id)
      yield* installEnv(msb, spec)
      yield* runAll(msb, spec.id, spec.boot ?? defaultBoot)
    }
    if (spec.frontDoor !== undefined) yield* waitForDoor(msb, spec.id, spec.frontDoor.guestPort)
    const info = yield* msb.inspect(spec.id)
    return benchAttributes(spec, info, hostPort)
  })

/**
 * A bench is retained: snapshot first, then stop. A failed snapshot is a refusal, not a warning:
 * stopping after it would leave uncommitted work with no copy. The lease is released because the
 * preview no longer answers; a later reconcile leases the same id again.
 */
export const retainBench = (msb: Msb, attributes: BenchAttributes): Effect.Effect<void, MsbError> =>
  Effect.gen(function* () {
    yield* msb.snapshot(attributes.id, "retain-" + new Date().toISOString().replaceAll(":", "-"))
    yield* msb.stop(attributes.id)
    yield* Effect.promise(() => releasePort({ home: attributes.home, id: attributes.id }))
  })

export const BenchProvider = (msb: Msb) =>
  Provider.effect(
    Bench,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: BenchProps }) {
          const info = yield* msb.inspect(olds.id)
          if (info === undefined) return undefined
          const hostPort = yield* readHostPort(olds)
          return hostPort === undefined ? undefined : benchAttributes(olds, info, hostPort)
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: BenchProps }) {
          return yield* ensureBench(msb, news)
        }),
        delete: Effect.fn(function* ({ output }: { readonly output: BenchAttributes }) {
          yield* retainBench(msb, output)
        }),
      }
    }),
  )
