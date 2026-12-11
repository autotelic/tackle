/*
 * A capability lease: the time-bounded grant a workstream holds on an account.
 *
 * The record carries the grant, never the credential. Expiry is part of the record so a
 * reader can decide for itself whether the lease is still usable, without asking a host.
 */

import type { CapabilityTier } from "./workstream.ts"

export interface Lease {
  readonly id: string
  readonly account: string
  readonly tier: CapabilityTier
  /** ISO 8601 instant. A lease is usable strictly before this time. */
  readonly expiresAt: string
}
