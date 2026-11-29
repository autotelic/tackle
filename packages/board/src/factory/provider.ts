/**
 * The sandbox seam.
 *
 * The factory owns the agent; a sandbox owns the product. The product can run in
 * a Docker daemon (local or Colima), in Apple's per-container VMs, or in a
 * microVM / hosted orb. All three answer the same five calls, so every caller
 * imports this module and none imports an adapter.
 *
 * Types here are provider-neutral on purpose: `ExecResult` rather than a Docker
 * type, and a lease from the port broker rather than a published-port string.
 * An adapter may expose a richer status, but the factory may only read these.
 *
 * See `docs/adr/0021-the-sandbox-provider-is-a-seam-not-docker.md`.
 */

import type { PortLease } from "./port-broker.ts"

export interface ExecResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export interface SandboxSpec {
  readonly id: string
  /** The product image. A Shakti stack passes the repo's app image. */
  readonly image: string
  /** Host worktree mounted at `/workspace`; the sandbox edits the product here. */
  readonly worktree: string
  /** The app's port *inside* the sandbox. The host port is leased, never chosen. */
  readonly guestPort: number
  readonly command?: ReadonlyArray<string> | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  /** Database image and cache image, overridable for a different product. */
  readonly postgresImage?: string | undefined
  readonly redisImage?: string | undefined
}

export interface SandboxNames {
  readonly app: string
  readonly postgres: string
  readonly redis: string
  readonly network: string
  readonly appVolume: string
  readonly postgresVolume: string
  readonly redisVolume: string
}

export type SandboxState = "absent" | "starting" | "running" | "unhealthy" | "stopped"

export interface SandboxStatus {
  readonly id: string
  readonly state: SandboxState
  readonly containers: Readonly<Record<string, string>>
  readonly lease: PortLease | undefined
  readonly observedAt: string
}

export interface Sandbox {
  /** The lease for this sandbox, once it has started. */
  readonly lease: PortLease
  readonly names: SandboxNames
  readonly state: SandboxState
}

export interface SandboxProvider {
  start(spec: SandboxSpec): Promise<Sandbox>
  exec(id: string, command: string): Promise<ExecResult>
  status(id: string): Promise<SandboxStatus>
  stop(id: string): Promise<void>
  url(id: string): Promise<string>
}

/** The substrates the factory knows. A new one is a registry entry, not a branch. */
export const SANDBOX_PROVIDER_KINDS = ["docker", "apple", "orb"] as const

export type SandboxProviderKind = (typeof SANDBOX_PROVIDER_KINDS)[number]

export class UnknownSandboxProvider extends Error {
  readonly kind: string

  constructor(kind: string) {
    super(`unknown sandbox provider ${kind}; expected one of ${SANDBOX_PROVIDER_KINDS.join(", ")}`)
    this.kind = kind
    this.name = "UnknownSandboxProvider"
  }
}

export class SandboxProviderUnavailable extends Error {
  readonly kind: SandboxProviderKind

  constructor(kind: SandboxProviderKind) {
    super(`sandbox provider ${kind} is declared but has no adapter yet; use docker`)
    this.kind = kind
    this.name = "SandboxProviderUnavailable"
  }
}

/**
 * `FACTORY_SANDBOX_PROVIDER` selects the substrate. Docker is the default
 * because it is the one proved against the Shakti stack; an unknown value is a
 * refusal, never a silent fallback — a factory that thinks it is isolated on a
 * microVM but is sharing the host's Docker is the failure this seam prevents.
 */
export const sandboxProviderKind = (
  value: string | undefined = process.env["FACTORY_SANDBOX_PROVIDER"],
): SandboxProviderKind => {
  if (value === undefined || value.trim() === "") return "docker"
  const kind = value.trim().toLowerCase()
  if ((SANDBOX_PROVIDER_KINDS as ReadonlyArray<string>).includes(kind)) {
    return kind as SandboxProviderKind
  }
  throw new UnknownSandboxProvider(kind)
}
