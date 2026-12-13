import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Effect } from "effect"
import {
  benchAttributes,
  ensureBench,
  readHostPort,
  retainBench,
  type BenchAttributes,
} from "./bench.ts"
import { factoryHome } from "./config.ts"
import { MsbError, type Msb } from "./msb.ts"
import type { Arch, Backend, BenchProps, Boot, FrontDoor } from "./spec.ts"
import type { PortConflict, PortRange } from "./ports.ts"

/**
 * A pool of interchangeable local benches behind one declarative resource.
 *
 * The pool owns only the benches: workstreams lease them (through `Environment`) and
 * bind their own record and route. A pool bench is a fork of the same golden, so the
 * size is the number of lanes, not a number of images. Deleting the pool retains its
 * benches — the golden is never a pool child and is never destroyed here.
 */

export interface BenchPoolProps {
  readonly id: string
  readonly golden: string
  readonly size: number
  readonly image: string
  readonly backend: Backend
  readonly arch: Arch
  readonly resources: {
    readonly cpus: number
    readonly memoryMib: number
    readonly rootDiskMib?: number | undefined
  }
  readonly snapshots: {
    readonly maxFilesystemStateMib: number
  }
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly seed?: ReadonlyArray<string> | undefined
  readonly boot?: Boot | undefined
  readonly frontDoor?: FrontDoor | undefined
  readonly portRange?: PortRange | undefined
  /** A fixed port for a single-lane pool; the deployed bench already owns it. */
  readonly hostPort?: number | undefined
  readonly domain?: string | undefined
  readonly home?: string | undefined
}

export interface BenchPoolMember {
  readonly id: string
  readonly hostPort: number
  readonly domain?: string | undefined
  readonly url: string
}

export interface BenchPoolAttributes {
  readonly id: string
  readonly benches: ReadonlyArray<BenchPoolMember>
  readonly size: number
}

export type BenchPoolResource = Alchemy.Resource<
  "Tackle.BenchPool",
  BenchPoolProps,
  BenchPoolAttributes
>

export const BenchPool = Alchemy.Resource<BenchPoolResource>("Tackle.BenchPool", {
  defaultRemovalPolicy: "retain",
})

export const benchIdOf = (pool: BenchPoolProps, index: number): string =>
  pool.size === 1 ? pool.id : pool.id + "-" + index

export const benchDomainOf = (pool: BenchPoolProps, index: number): string | undefined =>
  pool.domain === undefined ? undefined : benchIdOf(pool, index) + "." + pool.domain

/**
 * A pool bench's spec is the pool's spec with its own identity.
 *
 * `repo` is part of the bench format but none of the local verbs read it: the content
 * of a pool bench is the golden it was forked from, and the pool declares no revision
 * of its own. Keep it empty rather than claiming a provenance that does not exist.
 */
export const poolBenchSpec = (pool: BenchPoolProps, index: number): BenchProps => {
  const id = benchIdOf(pool, index)
  const domain = benchDomainOf(pool, index)
  return {
    id,
    golden: pool.golden,
    image: pool.image,
    repo: { url: "", sha: "" },
    backend: pool.backend,
    arch: pool.arch,
    resources: pool.resources,
    snapshots: pool.snapshots,
    ...(pool.env === undefined ? {} : { env: pool.env }),
    ...(pool.seed === undefined ? {} : { seed: pool.seed }),
    ...(pool.boot === undefined ? {} : { boot: pool.boot }),
    ...(pool.frontDoor === undefined ? {} : { frontDoor: pool.frontDoor }),
    ...(pool.portRange === undefined ? {} : { portRange: pool.portRange }),
    ...(pool.size === 1 && pool.hostPort !== undefined ? { hostPort: pool.hostPort } : {}),
    ...(domain === undefined ? {} : { domain }),
    ...(pool.home === undefined ? {} : { home: pool.home }),
  }
}

const memberOf = (attributes: BenchAttributes, domain: string | undefined): BenchPoolMember => ({
  id: attributes.id,
  hostPort: attributes.hostPort,
  ...(domain === undefined ? {} : { domain }),
  url: attributes.url,
})

export const ensureBenchPool = (
  msb: Msb,
  props: BenchPoolProps,
): Effect.Effect<BenchPoolAttributes, MsbError | PortConflict> =>
  Effect.gen(function* () {
    const benches: Array<BenchPoolMember> = []
    for (let index = 0; index < props.size; index += 1) {
      const spec = poolBenchSpec(props, index)
      const attributes = yield* ensureBench(msb, spec)
      benches.push(memberOf(attributes, benchDomainOf(props, index)))
    }
    return { id: props.id, benches, size: props.size }
  })

/** Read every member; one absent bench means the pool is not (yet) the declared size. */
export const readBenchPool = (
  msb: Msb,
  props: BenchPoolProps,
): Effect.Effect<BenchPoolAttributes | undefined, MsbError> =>
  Effect.gen(function* () {
    const benches: Array<BenchPoolMember> = []
    for (let index = 0; index < props.size; index += 1) {
      const spec = poolBenchSpec(props, index)
      const info = yield* msb.inspect(spec.id)
      if (info === undefined) return undefined
      const hostPort = yield* readHostPort(spec)
      if (hostPort === undefined) return undefined
      benches.push(memberOf(benchAttributes(spec, info, hostPort), benchDomainOf(props, index)))
    }
    return { id: props.id, benches, size: props.size }
  })

/** Retain every member with the bench policy: snapshot, stop, release the lease. */
export const retainBenchPool = (
  msb: Msb,
  attributes: BenchPoolAttributes,
  home = factoryHome(),
): Effect.Effect<void, MsbError> =>
  Effect.gen(function* () {
    for (const member of attributes.benches)
      yield* retainBench(msb, {
        id: member.id,
        backend: "local",
        status: "Running",
        hostPort: member.hostPort,
        url: member.url,
        home,
      })
  })

export const BenchPoolProvider = (msb: Msb) =>
  Provider.effect(
    BenchPool,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: BenchPoolProps }) {
          return yield* readBenchPool(msb, olds)
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: BenchPoolProps }) {
          return yield* ensureBenchPool(msb, news)
        }),
        delete: Effect.fn(function* ({
          olds,
          output,
        }: {
          readonly olds: BenchPoolProps
          readonly output: BenchPoolAttributes
        }) {
          yield* retainBenchPool(msb, output, olds.home ?? factoryHome())
        }),
      }
    }),
  )
