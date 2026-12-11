# The factory

One stack, five planes, and a rule: **Alchemy declares what should exist; the ledger records what
happened; neither holds the other's state.**

Solid edges exist today. Dashed edges are the cut this branch names but has not wired yet.

```mermaid
flowchart TB
  subgraph control["control repo · intent"]
    CR["examples/shop/alchemy.run.ts"]
    AL["Alchemy local state"]
  end

  subgraph intent["@autotelic/stack · declared resources"]
    M["Macbook"]
    G["Golden"]
    B["Bench"]
    C["Conversation"]
  end

  subgraph formats["@autotelic/protocol/factory · bytes, no runtime"]
    F["BenchSpec · WorkstreamSpec<br/>Preview · Lease · CapabilityRef"]
  end

  subgraph providers["providers · where it runs"]
    MSB["local · msb / libkrun"]
    E2B["e2b · SDK client"]
    ARCH["archil · missing engine"]
  end

  subgraph reality["reality"]
    IMG["benches/ image<br/>node 26 · pg17 · supervisord"]
    VM["bench microVM<br/>postgres · redis · app · front door"]
    RT[("routes.json")]
    PX["stack proxy :32080<br/>TLS · Host + port"]
    DNS["wildcard resolver<br/>apps.test:53"]
    CAP["Deadbolt · Doppler · env"]
    R["session.ts<br/>psychoscript runtime"]
  end

  subgraph board["board · control and history"]
    K["kernel · host process"]
    L[("ledger · receipts")]
    D["desk"]
    WT["workstream checkout<br/>room worktree or record.path"]
    W["worker · host process"]
    J[("one Pi durable journal<br/>per workstream")]
  end

  CR --> AL
  AL --> M & G & B & C
  M -->|proxy LaunchAgent| PX
  M -.->|"DNS daemon: root step"| DNS
  IMG --> G
  G -->|fork| B
  B -->|backend local| MSB
  B -.->|backend e2b| E2B
  B -.->|backend archil| ARCH
  MSB --> VM
  B -->|reconcile upserts| RT
  RT --> PX
  PX -->|host port| VM
  DNS --> PX
  C -->|names a session| R
  CAP -->|lease value, egress or env| VM

  K -->|receipts| L
  D -->|decisions| L
  K -->|spawns| W
  K --> WT
  W --> WT
  W -->|appends| J
  K -.->|"next: ensureBench / routesFor"| B
  K -.->|"next: startProxy"| PX
  K -.->|"next: openConversation"| C
  B -->|"specs are these records"| F
  F -.->|"not imported by the board yet"| K
```

## What exists now

| Piece                                                    | Status                                                                                                                                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@autotelic/protocol` factory formats behind `./factory` | built: types, schemas, fixtures, root-surface tests                                                                                                                                |
| `@autotelic/stack`                                       | built: `Macbook`, `Golden`, `Bench`, `Conversation`; `msb` adapter; backend registry; E2B client; preview proxy, route table and wildcard DNS; capability resolver; sandboxes; CLI |
| `benches/`                                               | built: Dockerfile, supervisord, front door, seed, environment contract                                                                                                             |
| `examples/shop`                                          | built: the reference control repo, plus the runnable on-Mac smoke                                                                                                                  |
| board surgery                                            | the Docker seam, room VM and per-pass journal are retired (ADR 0028); a pass runs on the host in its room's worktree, appending to one conversation journal per workstream         |
| kernel → stack                                           | **not wired**: the kernel still owns its preview/services path; `conversation.ts` is the only `@autotelic/stack` import in the board                                               |
| treadle → harness                                        | next: the session runner becomes a Layer; the loop stays in the kernel                                                                                                             |
| E2B / Archil clients                                     | E2B is built and parked; Archil is a missing engine, so it refuses with `UnsupportedBackend`                                                                                       |

## The control repo, today

This is the shape `examples/shop/alchemy.run.ts` actually compiles and runs. The machine facts are
resolved once; the stack declares the golden, one workstream bench and its two conversations; the
providers say where a bench may run.

```ts
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import {
  Bench,
  Conversation,
  e2bClient,
  Golden,
  Macbook,
  machine,
  makeMsb,
  msbRunner,
  providers,
  tailnetAddress,
} from "@autotelic/stack"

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
  throw new Error("shop: no Tailscale IPv4; set FACTORY_ADDRESS or install Tailscale")

const repo = {
  url: "github.com/Shakti-Reforestation/forestbuilder",
  sha: "55aa5293a",
} as const

export default Alchemy.Stack(
  "tackle",
  {
    providers: providers({ msb, e2b }),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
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
      hostPort: 32100,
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
      host: { proxy: mac.proxy, dns: mac.dns, resolver: mac.resolver },
      chief: chief.id,
      worker: worker.id,
    }
  }),
)
```

What each resource does on `reconcile`:

- **Macbook** — check the certificate pair (missing is a refusal naming the `mkcert` command), write
  the proxy LaunchAgent, bootstrap it, and generate the DNS daemon plist. The DNS half reports
  `needs-root` with the exact install command; port 53 is not silently approximated.
- **Golden** — inspect; on absence create from `image`, then run `install`, `seed`, `boot`; on a
  stopped sandbox start it and re-run `boot`; wait for the front door; return `{ id, status,
  hostPort }`. `delete` snapshots and stops; it never removes the disk.
- **Bench** — inspect; on absence fork the golden (falling back to create-from-snapshot with
  `--allow-missing-resources`), on a stopped sandbox start and boot; wait for the front door;
  return `{ id, backend, status, hostPort, url }` and upsert its route.
- **Conversation** — read the record outside every governed tree, refuse a mismatched
  workstream/role, or write `{ workstream, role, harness, createdAt }`. It is retained on destroy.

## The backend seam, today

The bench names a backend; the registry maps it to an engine. A backend with no client is a typed
refusal, never a quiet local fallback:

```ts
const registry = engines({ msb, e2b })
// registry.local   -> ensureBench / msb.inspect / retainBench
// registry.e2b     -> hostedEngine("e2b", e2b) when the client is present, else missingEngine
// registry.archil  -> missingEngine("archil"): UnsupportedBackend at reconcile
```

`BenchProviderWith(registry)` dispatches on `news.backend`. On success it writes the route the proxy
reads; on delete it retains the bench and removes the route.

## The board, today

The kernel is a host process. It resolves the record's room as a worktree binding (or uses
`record.path`), writes run receipts and events to the ledger, and spawns the worker on the host.
There is no VM boot, no guest bridge and no per-pass journal.

```ts
// packages/board/src/factory/kernel.ts — the shape of the executed path
const cwd = room?.worktree ?? record.path // a directory, not a microVM
const worker = input.worker ?? record.worker

const workerEnv = {
  ...workerBase,
  FACTORY_DURABLE_JOURNAL: record.id, // one conversation per workstream
  FACTORY_STEER: steerFile({ id: record.id }),
  FACTORY_CONTINUITY: continuity,
  FACTORY_PROMPT: promptOf({ record, events }),
}

result = await runProcess(worker, [], { cwd, shell: true, timeout: wallMs, env: workerEnv })
```

The one piece of the stack the board does call is the conversation runtime, through
`factory conversation`:

```ts
// packages/board/src/factory/conversation.ts
const session = await openConversation({
  key: record.id + "/chief",
  generation: input.generation ?? record.head,
  globals: () => ({ workstream: hostFn(() => record), now: hostFn(() => Date.now()) }),
  home: input.home,
})
```

That is a CLI surface today; `runPass` does not open a conversation session. The worker's
continuity is the Pi durable journal keyed by `record.id`.

## The next cut (not in this tree)

The kernel should stop owning a parallel bench/preview/conversation implementation and use the
stack the control repo already uses. The seam is the exported functions, not a resource yield:

```ts
// the shape the next board cut moves toward; it is not in the tree today
import type { BenchSpec } from "@autotelic/protocol/factory"
import { ensureBench, msbRunner, makeMsb, recordOf, upsertRoute } from "@autotelic/stack"

const spec = {
  id: record.id,
  golden: "shakti-golden",
  image: "bench:shakti-node26",
  repo: { url: record.repo, sha: record.head },
  backend: "local",
  arch: "arm64",
  hostPort: 32100,
  domain: "shaktitrees.localhost",
  resources: { cpus: 2, memoryMib: 1536 },
  snapshots: { maxFilesystemStateMib: 64 },
} satisfies BenchSpec

const bench = await Effect.runPromise(
  ensureBench(makeMsb({ runner: msbRunner() }), {
    ...spec,
    frontDoor: { guestPort: 8080, appPort: 3000 },
  }),
)

await upsertRoute(
  recordOf({
    id: bench.id,
    backend: "local",
    preview: { kind: "hostPort", host: "shaktitrees.localhost", port: bench.hostPort },
  }),
)
```

The record in that call is `@autotelic/protocol/factory`'s `BenchSpec`. The board does not import
it yet, and the workstream record does not carry `golden`, `hostPort` or `domain`; those are the
fields the next cut adds. Until it does, the diagram keeps that edge dashed.

## The lifecycle

| State           | Cost               | Return                                   |
| --------------- | ------------------ | ---------------------------------------- |
| Golden, running | ~700 MB            | fork in ~1.1 s                           |
| Bench, running  | ~478 MB idle       | —                                        |
| Paused          | RAM kept, no CPU   | instant                                  |
| Stopped         | RAM freed          | boot + `supervisord` (~33 s for the app) |
| Snapshotted     | ~0 bytes (reflink) | restore 0.6 s + boot                     |

## Previews

The machine's proxy terminates TLS for the app's domain, looks up the Host **including its port**
in the route table, and forwards to the bench's front door on the host port. The app rebuilds OAuth
URLs from the Host; the seeded redirect URIs are rewritten to `CONSTRAINT_PORT` at bench creation.
Workstreams differ by **port**, not subdomain, because the app owns its subdomains for tenants.

The route table is reality, not the declaration: `BenchProviderWith` writes a row after a bench
reconciles and removes it on delete. The `Macbook` resource starts the proxy as a user LaunchAgent
and generates the DNS daemon; the resolver's root step is reported, not faked. Tailscale's split-DNS
entry is fleet-wide, while `/etc/resolver/<domain>` is the per-Mac fallback.

## The mind

A Conversation resource is a record; the runtime is `session.ts`: a psychoscript session saved as
bytes under `~/.factory/sessions/`, generation-stamped, with cold bindings in a file blob store and
`trim` exposed. The kernel supplies the host functions; nothing else is reachable. See ADR 0023 and
ADR 0027.

## Capability

`resolveCapability` turns a reference into a value; `sinkFor` picks where it goes: `egress` for local
and Archil (HTTP header substitution), `env` for E2B. The ledger records `{account, tier, via}` and
the lease expiry, never the value. The desk remains the only human gate; Deadbolt and Doppler may
ask. E2B is built; Archil is a missing engine, not a stub that guesses an API.

## What is deliberately not a resource

A pass, a gate run, a lease, a preview row, an event. They are high-cardinality history and belong
to the ledger. A per-pass bench is forked by the kernel and removed; only the workstream's bench is
in the stack.

## Constraints

See [`constraints.md`](./constraints.md) and ADRs 0022–0028.
