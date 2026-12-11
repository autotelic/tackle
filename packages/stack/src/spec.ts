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
}

/** A workstream's bench adds the two things a fork needs: its source and its host port. */
export interface BenchProps extends Omit<BenchSpec, "boot"> {
  readonly golden: string
  readonly hostPort: number
  readonly boot?: Boot | undefined
  /** The app's domain, when the preview is routed on it rather than loopback. */
  readonly domain?: string | undefined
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
