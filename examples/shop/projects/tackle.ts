/**
 * Tackle: this repository, its warm golden and one workstream.
 *
 * Tackle is a node + pnpm workspace with no Postgres, Redis or front door. Its gate commands run
 * once as the golden's seed; the stack has no `gates` prop, and `seed` is the nearest existing
 * "commands run while building the warm artifact" input.
 */

import * as Effect from "effect/Effect"
import { Bench, Conversation, Golden, leasePort } from "@autotelic/board/provider"

const repo = {
  url: "github.com/autotelic/tackle",
  sha: "1db08083",
} as const

/** The gate order the workstream runs: lint, conformance, tests. */
export const gates = ["oxlint", "jig check --offline", "pnpm test"] as const

export const tackle = (input: { readonly home: string }) =>
  Effect.gen(function* () {
    const leased = yield* Effect.promise(() =>
      leasePort({ home: input.home, id: "factory-wiring", range: { start: 32200, end: 32300 } }),
    )
    const golden = yield* Golden("tackle", {
      id: "tackle-golden",
      backend: "local",
      arch: "arm64",
      image: "bench:tackle-node26",
      repo,
      install: ["pnpm install --frozen-lockfile --store-dir /store"],
      seed: [...gates],
      // No supervisor and no front door: this golden exists to run commands, not to serve.
      boot: [],
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
    })

    // One durable workstream, headless: the worker gets a bench and a journal, not a preview.
    const workstream = yield* Bench("factory-wiring", {
      id: "factory-wiring",
      golden: golden.id,
      image: "bench:tackle-node26",
      repo,
      backend: "local",
      arch: "arm64",
      hostPort: leased.port,
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
      boot: [],
    })

    const chief = yield* Conversation("factory-wiring/chief", {
      id: "factory-wiring/chief",
      workstream: "factory-wiring",
      role: "chief",
      harness: "pi",
    })

    return { golden, workstream, chief }
  })
