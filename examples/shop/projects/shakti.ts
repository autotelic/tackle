/**
 * Shakti: the forestbuilder app, its warm golden and one workstream.
 *
 * The resource names are the ones the operator already runs — `shakti-golden` and `perms-1862` —
 * so a control repo re-deploy adopts the existing sandbox instead of creating a second one.
 */

import * as Effect from "effect/Effect"
import { Bench, Conversation, Golden } from "@autotelic/stack"

const repo = {
  url: "github.com/Shakti-Reforestation/forestbuilder",
  sha: "55aa5293a",
} as const

export const shakti = (input: { readonly domain: string }) =>
  Effect.gen(function* () {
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
      hostPort: 32100,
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
