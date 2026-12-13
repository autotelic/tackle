import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Data, Effect } from "effect"
import { bindBench, type BenchPlacement } from "../factory/store.ts"
import { factoryHome } from "./config.ts"
import { installEnvFile } from "./env.ts"
import { MsbError, type Msb } from "./msb.ts"
import { attemptRoutes, recordOf, removeRoute, upsertRoute, type RouteRecord } from "./routes.ts"
import type { Arch, Backend, Preview } from "./spec.ts"

/**
 * One workstream's lease on one pool bench.
 *
 * The pool owns the bench; this resource owns the variant. Reconcile brings the named
 * bench up, writes the workstream's own environment and seed, binds the workstream
 * record and publishes the route. Delete removes the route and leaves the bench (and
 * therefore the golden behind it) retained: a lease ends, an image does not.
 */

export interface EnvironmentBench {
  readonly id: string
  readonly hostPort: number
  readonly domain?: string | undefined
}

export interface EnvironmentProps {
  readonly id: string
  readonly workstream: string
  readonly bench: EnvironmentBench
  /** The placement architecture; local benches are arm64 unless the host says otherwise. */
  readonly arch?: Arch | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly seed?: ReadonlyArray<string> | undefined
  readonly domain?: string | undefined
  readonly home?: string | undefined
}

export interface EnvironmentAttributes {
  readonly id: string
  readonly workstream: string
  readonly bench: BenchPlacement
  readonly url: string
}

export type EnvironmentResource = Alchemy.Resource<
  "Tackle.Environment",
  EnvironmentProps,
  EnvironmentAttributes
>

export const Environment = Alchemy.Resource<EnvironmentResource>("Tackle.Environment", {
  defaultRemovalPolicy: "retain",
})

export class EnvironmentError extends Data.TaggedError("EnvironmentError")<{
  readonly message: string
}> {}

const placementOf = (props: EnvironmentProps): BenchPlacement => {
  const domain = props.domain ?? props.bench.domain
  return {
    id: props.bench.id,
    backend: "local" satisfies Backend,
    arch: props.arch ?? "arm64",
    hostPort: props.bench.hostPort,
    ...(domain === undefined ? {} : { domain }),
  }
}

const urlOf = (placement: BenchPlacement): string =>
  "https://" + (placement.domain ?? "127.0.0.1") + ":" + placement.hostPort

const bindEnvironment = (props: EnvironmentProps, placement: BenchPlacement) =>
  Effect.tryPromise({
    try: () =>
      bindBench({
        id: props.workstream,
        bench: placement,
        ...(props.home === undefined ? {} : { home: props.home }),
      }),
    catch: (cause) =>
      new EnvironmentError({
        message: "environment " + props.id + ": bind failed: " + String(cause),
      }),
  }).pipe(
    Effect.flatMap((bound) =>
      bound === undefined
        ? Effect.fail(
            new EnvironmentError({
              message:
                "environment " +
                props.id +
                ": workstream " +
                props.workstream +
                " is not in the ledger",
            }),
          )
        : Effect.succeed(bound),
    ),
  )

/**
 * Bring an existing pool bench to the variant's shape.
 *
 * The bench must already exist: the pool creates it, and an environment that forked
 * its own would silently escape the pool's size. A stopped bench is started; the
 * environment file is written before the seed so the seed reads this variant's values.
 */
export const ensureEnvironment = (
  msb: Msb,
  props: EnvironmentProps,
  options: {
    readonly probe?: ((record: RouteRecord) => Promise<boolean>) | undefined
    readonly home?: string | undefined
  } = {},
): Effect.Effect<EnvironmentAttributes, EnvironmentError | MsbError> =>
  Effect.gen(function* () {
    const placement = placementOf(props)
    const existing = yield* msb.inspect(placement.id)
    if (existing === undefined)
      return yield* Effect.fail(
        new EnvironmentError({
          message: "environment " + props.id + ": bench " + placement.id + " is not in the pool",
        }),
      )
    if (existing.status.toLowerCase() === "stopped") yield* msb.start(placement.id)
    if (props.env !== undefined)
      yield* Effect.tryPromise({
        try: () =>
          installEnvFile({
            id: placement.id,
            env: props.env as Readonly<Record<string, string>>,
            exec: (argv) => Effect.runPromise(msb.exec(placement.id, argv)),
          }),
        catch: (cause) =>
          new EnvironmentError({
            message: "environment " + props.id + ": env: " + String(cause),
          }),
      })
    for (const command of props.seed ?? []) yield* msb.exec(placement.id, ["sh", "-lc", command])

    yield* bindEnvironment(props, placement)

    const home = options.home ?? props.home ?? factoryHome()
    const preview: Preview = {
      kind: "hostPort",
      host: placement.domain ?? "127.0.0.1",
      port: placement.hostPort,
    }
    const route = recordOf({ id: placement.id, backend: placement.backend, preview })
    if (route !== undefined)
      yield* attemptRoutes(() =>
        upsertRoute(route, home, options.probe === undefined ? {} : { probe: options.probe }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("environment: route not written: " + error.message),
        ),
      )

    return {
      id: props.id,
      workstream: props.workstream,
      bench: placement,
      url: urlOf(placement),
    }
  })

export const readEnvironment = (
  msb: Msb,
  props: EnvironmentProps,
): Effect.Effect<EnvironmentAttributes | undefined, MsbError> =>
  Effect.gen(function* () {
    const placement = placementOf(props)
    const info = yield* msb.inspect(placement.id)
    return info === undefined
      ? undefined
      : {
          id: props.id,
          workstream: props.workstream,
          bench: placement,
          url: urlOf(placement),
        }
  })

/** A lease ends: remove its route. The bench stays exactly where the pool left it. */
export const removeEnvironment = (
  attributes: EnvironmentAttributes,
  home = factoryHome(),
): Effect.Effect<void> =>
  attemptRoutes(() => removeRoute(attributes.bench.id, home)).pipe(
    Effect.catch((error) => Effect.logWarning("environment: route not removed: " + error.message)),
  )

export const EnvironmentProvider = (msb: Msb) =>
  Provider.effect(
    Environment,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: EnvironmentProps }) {
          return yield* readEnvironment(msb, olds)
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: EnvironmentProps }) {
          return yield* ensureEnvironment(msb, news)
        }),
        delete: Effect.fn(function* ({
          olds,
          output,
        }: {
          readonly olds: EnvironmentProps
          readonly output: EnvironmentAttributes
        }) {
          yield* removeEnvironment(output, olds.home ?? factoryHome())
        }),
      }
    }),
  )
