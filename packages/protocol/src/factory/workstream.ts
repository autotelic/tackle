/*
 * A workstream: one line of work, the capability it needs, and how its result lands.
 *
 * The capability is a reference, never a secret. `protocol` names the account, the tier,
 * and the broker that resolves it; only the host ever holds the value. That is why `ref`
 * is optional and opaque: it locates a secret in a broker, it is not the secret.
 */

import type { RepoRef } from "../generation.ts"

/** How much of an account a workstream may touch. */
export type CapabilityTier = "look" | "use" | "read" | "add" | "write" | "never"

/** The broker that resolves a capability reference into a value. */
export type CapabilityVia = "deadbolt" | "doppler" | "env"

export interface CapabilityRef {
  readonly account: string
  readonly tier: CapabilityTier
  readonly via: CapabilityVia
  /** A broker-side locator. Opaque here; never the resolved value. */
  readonly ref?: string | undefined
}

/** How a green workstream lands, and what a red one does. */
export interface Delivery {
  readonly repo: RepoRef
  readonly base: string
  readonly mode: "pr" | "trunk" | "merge-queue"
  readonly requires: ReadonlyArray<"checks" | "review" | "human-merge">
  readonly merger: "human" | "agent"
  readonly onRed: "hold" | "fix-forward"
}

export interface WorkstreamSpec {
  readonly id: string
  readonly repo: RepoRef
  readonly base: string
  readonly delivery: Delivery
  readonly capabilities: ReadonlyArray<CapabilityRef>
}
