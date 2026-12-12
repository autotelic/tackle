/*
 * A bench: the machine a workstream is developed and verified on.
 *
 * The format describes what must exist, not how a host creates it. A provider that cannot
 * honour a field refuses the bench rather than approximating it, because a test that ran on
 * a different shape than production is the failure this record exists to prevent.
 */

import type { RepoRef } from "../generation.ts"

/** Where the bench actually runs. */
export type Backend = "local" | "archil" | "e2b"

/** The guest architecture. An image built for one never boots on the other. */
export type Arch = "arm64" | "amd64"

/** Ordered commands run to bring a fresh bench to a usable state. */
export type Boot = ReadonlyArray<string>

/** The one service a bench exposes to its caller. */
export interface FrontDoor {
  readonly guestPort: number
  readonly appPort: number
}

export interface BenchSpec {
  readonly id: string
  readonly backend: Backend
  readonly arch: Arch
  readonly image: string
  readonly repo: RepoRef
  readonly boot: Boot
  /** Absent when the bench is reached another way (a shell, a queued job). */
  readonly frontDoor?: FrontDoor | undefined
  readonly resources: {
    readonly cpus: number
    readonly memoryMib: number
    /**
     * The root disk, when the image's default is too small for the install. A compression
     * pass runs the static lenses; a 4G image filled by `pnpm install` cannot.
     */
    readonly rootDiskMib?: number | undefined
  }
  readonly snapshots: {
    readonly maxFilesystemStateMib: number
  }
}
