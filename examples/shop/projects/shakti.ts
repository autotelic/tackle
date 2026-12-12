/**
 * Shakti: the forestbuilder app, its warm golden and one workstream.
 *
 * The resource names are the ones the operator already runs — `shakti-golden` and `perms-1862` —
 * so a control repo re-deploy adopts the existing sandbox instead of creating a second one.
 */

import * as Effect from "effect/Effect"
import { Bench, Conversation, Golden, leasePort } from "@autotelic/board/provider"

const repo = {
  url: "github.com/Shakti-Reforestation/forestbuilder",
  sha: "55aa5293a",
} as const

export const shakti = (input: { readonly domain: string; readonly home: string }) =>
  Effect.gen(function* () {
    // A port belongs to the machine and the workstream, not to the declaration.
    const leased = yield* Effect.promise(() =>
      leasePort({ home: input.home, id: "perms-1862", range: { start: 32100, end: 32200 } }),
    )
    // The golden is the one warm artifact: install, seed and boot, then fork from it.
    const golden = yield* Golden("shakti", {
      id: "shakti-golden",
      backend: "local",
      arch: "arm64",
      image: "bench:shakti-node26",
      repo,
      install: ["pnpm install --frozen-lockfile --store-dir /store"],
      seed: ["bench-seed"],
      boot: ["supervisord -c /etc/supervisor/supervisord.conf"],
      frontDoor: { guestPort: 8080, appPort: 3000 },
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
      domain: input.domain,
    })

    // One durable workstream: a fork of the golden on its own host port.
    const workstream = yield* Bench("perms-1862", {
      id: "perms-1862",
      golden: golden.id,
      image: "bench:shakti-node26",
      repo,
      backend: "local",
      arch: "arm64",
      hostPort: leased.port,
      domain: input.domain,
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
    })

    // The mind is a record, not a process: the kernel opens the session that reads it.
    const chief = yield* Conversation("perms-1862/chief", {
      id: "perms-1862/chief",
      workstream: "perms-1862",
      role: "chief",
      harness: "pi",
    })

    return { golden, workstream, chief }
  })
