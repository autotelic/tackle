/**
 * The control repo.
 *
 * It names projects and workstreams; it never contains application code, secret values, or a
 * checkout. The machine facts (tailnet name, domain, proxy port, home) and the project facts
 * (repo, image, seed, ports) are composed here, and `alchemy deploy` converges the world.
 *
 * Run it from this directory with the workspace built:
 *   pnpm --filter @autotelic/board build
 *   node --conditions=development alchemy.run.ts
 */

import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import {
  Bench,
  Conversation,
  e2bClient,
  Golden,
  leasePort,
  Macbook,
  machine,
  makeMsb,
  msbRunner,
  providers,
  tailnetAddress,
} from "@autotelic/board/provider"

const msb = makeMsb({ runner: msbRunner() })
// A hosted backend is a client, not a branch: present when the key is.
const e2b = process.env.E2B_API_KEY === undefined ? undefined : e2bClient()
const host = machine({
  host: "macbook-pro-2",
  domain: "shaktitrees.localhost",
  proxyPort: 32080,
})

const address = process.env.FACTORY_ADDRESS ?? tailnetAddress()
if (address === undefined)
  throw new Error(
    "shop: no Tailscale IPv4; install Tailscale or set FACTORY_ADDRESS to the machine's 100.x address",
  )

const repo = {
  url: "github.com/Shakti-Reforestation/forestbuilder",
  sha: "55aa5293a",
} as const

// The machine owns the ports. Leasing here is idempotent per workstream id, so a re-deploy
// returns the same number; a second Mac gets a different one without editing the declaration.
const permsPort = await leasePort({
  home: host.home,
  id: "perms-1862",
  range: { start: 32100, end: 32200 },
})

export default Alchemy.Stack(
  "tackle",
  {
    providers: providers({ msb, e2b }),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    // The Mac host first: the proxy it starts reads the routes the benches write below.
    const mac = yield* Macbook("macbook", {
      id: host.host,
      host: host.host,
      domain: host.domain,
      proxyPort: host.proxyPort,
      address,
      cert: "~/.factory/tls/preview.crt",
      key: "~/.factory/tls/preview.key",
      home: host.home,
    })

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
      domain: mac.domain,
    })

    const perms = yield* Bench("perms-1862", {
      id: "perms-1862",
      golden: golden.id,
      image: "bench:shakti-node26",
      repo,
      backend: "local",
      arch: "arm64",
      hostPort: permsPort.port,
      domain: mac.domain,
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
    })

    const chief = yield* Conversation("perms-1862/chief", {
      id: "perms-1862/chief",
      workstream: "perms-1862",
      role: "chief",
      harness: "pi",
    })

    const worker = yield* Conversation("perms-1862/worker", {
      id: "perms-1862/worker",
      workstream: "perms-1862",
      role: "worker",
      harness: "pi",
    })

    return {
      preview: perms.url,
      chief: chief.id,
      worker: worker.id,
    }
  }),
)

// A future hosted provider is the same call: providers({ msb, archil }) with a backend chosen
// per Bench. See docs/constraints.md.
