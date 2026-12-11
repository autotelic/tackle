import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Effect } from "effect"
import type { Msb, SandboxInfo } from "./msb.ts"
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
}

export type BenchResource = Alchemy.Resource<"Tackle.Bench", BenchProps, BenchAttributes>

export const Bench = Alchemy.Resource<BenchResource>("Tackle.Bench", {
  defaultRemovalPolicy: "retain",
})

export const benchAttributes = (
  spec: BenchProps,
  info: SandboxInfo | undefined,
): BenchAttributes => ({
  id: spec.id,
  backend: spec.backend,
  status: info?.status ?? "Unknown",
  hostPort: spec.hostPort,
  url: "https://" + (spec.domain ?? "127.0.0.1") + ":" + spec.hostPort,
})

const defaultBoot: ReadonlyArray<string> = ["supervisord -c /etc/supervisor/supervisord.conf"]

/** Wait for the front door to answer; the app's own boot is the long part, not the VM's. */
export const waitForDoor = (
  msb: Msb,
  id: string,
  port: number,
): Effect.Effect<void, import("./msb.ts").MsbError> =>
  msb
    .exec(
      id,
      [
        "sh",
        "-lc",
        `for i in $(seq 1 300); do node -e 'fetch("https://127.0.0.1:${port}/").then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))' && exit 0; sleep 0.2; done; exit 1`,
      ],
      { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } },
    )
    .pipe(Effect.asVoid)

export const ensureBench = (
  msb: Msb,
  spec: BenchProps,
): Effect.Effect<BenchAttributes, import("./msb.ts").MsbError> =>
  Effect.gen(function* () {
    yield* msb.configureSnapshots(spec.snapshots.maxFilesystemStateMib)
    const existing = yield* msb.inspect(spec.id)
    if (existing === undefined) {
      const guestPort = spec.frontDoor?.guestPort ?? 8080
      yield* msb
        .fork({ source: spec.golden, id: spec.id, hostPort: spec.hostPort, guestPort })
        .pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              yield* msb.create({
                id: spec.id,
                image: spec.image ?? spec.golden,
                hostPort: spec.hostPort,
                guestPort,
                cpus: spec.resources.cpus,
                memoryMib: spec.resources.memoryMib,
                from: { name: spec.golden, checkpoint: "ready" },
              })
              yield* msb.exec(spec.id, ["sh", "-lc", (spec.boot ?? defaultBoot).join(" && ")])
            }),
          ),
        )
    } else if (existing.status.toLowerCase() === "stopped") {
      yield* msb.start(spec.id)
      yield* msb.exec(spec.id, ["sh", "-lc", (spec.boot ?? defaultBoot).join(" && ")])
    }
    if (spec.frontDoor !== undefined) yield* waitForDoor(msb, spec.id, spec.frontDoor.guestPort)
    const info = yield* msb.inspect(spec.id)
    return benchAttributes(spec, info)
  })

/** A bench is retained: snapshot first, then stop. Removing is an operator's command. */
export const retainBench = (
  msb: Msb,
  attributes: BenchAttributes,
): Effect.Effect<void, import("./msb.ts").MsbError> =>
  Effect.gen(function* () {
    yield* msb
      .snapshot(attributes.id, new Date().toISOString().replaceAll(":", "-"))
      .pipe(Effect.catch(() => Effect.void))
    yield* msb.stop(attributes.id).pipe(Effect.catch(() => Effect.void))
  })

export const BenchProvider = (msb: Msb) =>
  Provider.effect(
    Bench,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: BenchProps }) {
          const info = yield* msb.inspect(olds.id)
          return info === undefined ? undefined : benchAttributes(olds, info)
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
