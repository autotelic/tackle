/**
 * The factory's shapes, in the terms the stack speaks.
 *
 * The record formats themselves are `@autotelic/protocol/factory`; this module re-exports them
 * and adds only the runtime inputs a provider needs (a golden's install/seed commands, a
 * workstream's host port). A provider never invents a record field.
 */

export type {
  Arch,
  Backend,
  BenchSpec,
  Boot,
  CapabilityRef,
  CapabilityTier as Tier,
  CapabilityVia as Via,
  Delivery,
  FrontDoor,
  Lease as LeaseRecord,
  Preview,
  WorkstreamSpec,
} from "@autotelic/protocol/factory"

export type { Digest, Generation, RepoRef, ToolReport } from "@autotelic/protocol"

import type {
  BenchSpec,
  Boot,
  CapabilityRef,
  Lease as LeaseRecord,
} from "@autotelic/protocol/factory"

/** A golden bench is a bench plus the commands that make it warm. */
export interface GoldenSpec extends Omit<BenchSpec, "boot"> {
  readonly boot: Boot
  readonly install?: ReadonlyArray<string> | undefined
  readonly seed?: ReadonlyArray<string> | undefined
  readonly domain?: string | undefined
  /** The bench-local environment, written to /etc/bench/env.sh before install, seed and boot. */
  readonly env?: Readonly<Record<string, string>> | undefined
}

/**
 * A workstream's bench adds the things a fork needs: its source, and either a fixed port or a
 * range to lease one from. The port is leased by the provider, not declared by the project, so a
 * second Mac cannot collide with the first.
 */
export interface BenchProps extends Omit<BenchSpec, "boot"> {
  readonly golden: string
  readonly hostPort?: number | undefined
  readonly portRange?: import("./ports.ts").PortRange | undefined
  readonly boot?: Boot | undefined
  /** The app's domain, when the preview is routed on it rather than loopback. */
  readonly domain?: string | undefined
  /** The factory home holding the port lease; defaults to FACTORY_HOME. */
  readonly home?: string | undefined
  /** Commands that give a cold bench its code and data when the golden fork is unavailable. */
  readonly install?: ReadonlyArray<string> | undefined
  readonly seed?: ReadonlyArray<string> | undefined
  /** The bench-local environment, written to /etc/bench/env.sh before boot. */
  readonly env?: Readonly<Record<string, string>> | undefined
}

export interface CapabilityInput {
  readonly entry: CapabilityRef
  readonly ttlSeconds: number
}

/** A resolved lease is a runtime value with a grant: the record plus the value the sink receives. */
export interface ResolvedLease extends LeaseRecord {
  readonly value: string
}

export interface MachineSpec {
  readonly host: string
  readonly domain: string
  readonly proxyPort: number
  readonly home: string
}
