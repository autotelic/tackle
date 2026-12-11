import { Effect } from "effect"
import {
  benchAttributes,
  ensureBench,
  readHostPort,
  retainBench,
  Bench,
  type BenchAttributes,
} from "./bench.ts"
import { MsbError, type Msb } from "./msb.ts"
import { HostedError, UnsupportedBackend } from "./errors.ts"
import type { HostedClient } from "./hosted.ts"
import { hostedEngine } from "./hosted.ts"
import * as Provider from "alchemy/Provider"
import type { PortConflict } from "./ports.ts"
import { attemptRoutes, recordOf, removeRoute, upsertRoute } from "./routes.ts"
import type { Backend, BenchProps, Preview } from "./spec.ts"

/**
 * The backend seam.
 *
 * A bench names where it runs; a registry maps that name to an engine. Local is the only engine
 * with an implementation; a backend without one is a refusal, not a silent local fallback — the
 * failure this seam exists to prevent is a gate that ran somewhere other than where it claimed.
 */

export interface BenchEngine {
  readonly read: (
    spec: BenchProps,
  ) => Effect.Effect<
    BenchAttributes | undefined,
    MsbError | UnsupportedBackend | HostedError | PortConflict
  >
  readonly ensure: (
    spec: BenchProps,
  ) => Effect.Effect<
    BenchAttributes,
    MsbError | UnsupportedBackend | HostedError | PortConflict
  >
  readonly retain: (
    attributes: BenchAttributes,
  ) => Effect.Effect<void, MsbError | UnsupportedBackend | HostedError | PortConflict>
}

export { UnsupportedBackend } from "./errors.ts"

export const localEngine = (msb: Msb): BenchEngine => ({
  read: (spec) =>
    Effect.gen(function* () {
      const info = yield* msb.inspect(spec.id)
      if (info === undefined) return undefined
      const hostPort = yield* readHostPort(spec)
      return hostPort === undefined ? undefined : benchAttributes(spec, info, hostPort)
    }),
  ensure: (spec) => ensureBench(msb, spec),
  retain: (attributes) => retainBench(msb, attributes),
})

export const missingEngine = (backend: Backend): BenchEngine => ({
  read: () => Effect.succeed(undefined),
  ensure: () => Effect.fail(new UnsupportedBackend({ backend })),
  retain: () => Effect.void,
})

export type EngineRegistry = Readonly<Record<Backend, BenchEngine>>

export const localOnly = (msb: Msb): EngineRegistry => ({
  local: localEngine(msb),
  archil: missingEngine("archil"),
  e2b: missingEngine("e2b"),
})

/*
 * `Record<Backend, …>` is complete by construction, but `noUncheckedIndexedAccess` still types
 * the lookup as possibly absent. Fall back to the refusal engine rather than asserting: a
 * backend that somehow has no engine must fail at reconcile, not run somewhere else.
 */
export const engineFor = (registry: EngineRegistry, backend: Backend): BenchEngine =>
  registry[backend] ?? missingEngine(backend)

/**
 * A registry from the clients a machine has. A hosted client that is absent leaves its backend
 * a refusal; local is always present.
 */
export const engines = (input: {
  readonly msb: Msb
  readonly archil?: HostedClient | undefined
  readonly e2b?: HostedClient | undefined
}): EngineRegistry => ({
  local: localEngine(input.msb),
  archil:
    input.archil === undefined ? missingEngine("archil") : hostedEngine("archil", input.archil),
  e2b: input.e2b === undefined ? missingEngine("e2b") : hostedEngine("e2b", input.e2b),
})

/** The same resource, dispatched by `news.backend`; a missing engine refuses at reconcile. */
export const BenchProviderWith = (registry: EngineRegistry) =>
  Provider.effect(
    Bench,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: BenchProps }) {
          return yield* engineFor(registry, olds.backend).read(olds)
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: BenchProps }) {
          const attributes = yield* engineFor(registry, news.backend).ensure(news)
          // A hosted backend already has a URL; only the local bench needs the machine's proxy.
          const preview: Preview =
            news.backend === "local"
              ? {
                  kind: "hostPort",
                  host: news.domain ?? "127.0.0.1",
                  port: attributes.hostPort,
                }
              : { kind: "providerUrl", url: attributes.url }
          const route = recordOf({ id: attributes.id, backend: news.backend, preview })
          if (route !== undefined)
            yield* attemptRoutes(() => upsertRoute(route)).pipe(
              Effect.catch((error) =>
                Effect.logWarning("stack: route not written: " + error.message),
              ),
            )
          return attributes
        }),
        delete: Effect.fn(function* ({ output }: { readonly output: BenchAttributes }) {
          yield* engineFor(registry, output.backend).retain(output)
          yield* attemptRoutes(() => removeRoute(output.id)).pipe(
            Effect.catch((error) =>
              Effect.logWarning("stack: route not removed: " + error.message),
            ),
          )
        }),
      }
    }),
  )
