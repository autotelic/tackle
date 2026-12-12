# The factory

One stack, four providers (`Bench`, `Golden`, `Conversation`, `Macbook`), and a rule: **Alchemy
declares what should exist; the ledger records what happened; neither holds the other's state.**

Solid edges exist today. Dashed edges are the cut this branch names but has not wired yet.

```mermaid
flowchart TB
  subgraph control["control repo · intent"]
    CR["examples/shop/<br/>alchemy.run.ts · infra.ts<br/>machines/ · projects/"]
    AL["Alchemy local state"]
  end

  subgraph intent["@autotelic/board/provider · declared resources"]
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
    L[("ledger · rate limits")]
    RCP[("receipts · events files")]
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

  K -->|receipts and events| RCP
  K -->|rate-limit observations| L
  D -->|items and answers| RCP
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

| Piece                                                    | Status                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@autotelic/protocol` factory formats behind `./factory` | built: types, schemas, fixtures, root-surface tests                                                                                                                                                                                                                                                          |
| `@autotelic/board/provider`                              | built: four provider layers (`Bench`, `Golden`, `Conversation`, `Macbook`); `msb` adapter; backend registry; E2B client; preview proxy, route table and wildcard DNS; capability resolver; sandboxes; CLI                                                                                                    |
| `benches/`                                               | built: Dockerfile, supervisord, front door, seed, environment contract                                                                                                                                                                                                                                       |
| `examples/shop`                                          | built: the reference control repo split into machine, infra and projects, plus the runnable on-Mac smoke                                                                                                                                                                                                     |
| board surgery                                            | the Docker seam is retired (ADR 0028), but the room VM is not: `@autotelic/room/VmSupervisor` is still imported by board's CLI, `candidate-environments.ts` and `alchemy/Room.ts`. A pass runs on the host in its room's worktree and appends to one Pi durable journal per workstream (no per-pass journal) |
| kernel → provider                                        | **partially wired**: the kernel calls the treadle harness with the bench id, but still passes `FACTORY_DURABLE_JOURNAL`, does not fork a bench (`ensureBench` has no caller in `board`), and does not open a conversation session. Previews and services remain the board's host path                        |
| treadle → harness                                        | **wired**: the kernel calls the harness by kind, and the OpenCode/AI cut adds `MsbSandboxes`; the durable session layer is the remaining step                                                                                                                                                                |
| E2B / Archil clients                                     | E2B is built and refuses a non-amd64 bench; Archil is a missing engine, so it refuses with `UnsupportedBackend`                                                                                                                                                                                              |

## The control repo, today

This is the shape `examples/shop/` compiles and runs. The machine facts are resolved once in
`machines/macbook.ts`; `infra.ts` composes the `msb` client and the four provider layers; each
project module declares its golden, one workstream bench and its chief. `alchemy.run.ts` is only
composition.

```ts
// examples/shop/alchemy.run.ts
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { Macbook } from "@autotelic/board/provider"
import { macbook, providerLayers } from "./infra.ts"
import { shakti } from "./projects/shakti.ts"
import { tackle } from "./projects/tackle.ts"

export default Alchemy.Stack(
  "tackle",
  { providers: providerLayers, state: Alchemy.localState() },
  Effect.gen(function* () {
    const mac = yield* Macbook("macbook", macbook)
    const shop = yield* shakti({ domain: mac.domain })
    const home = yield* tackle()

    return {
      preview: shop.workstream.url,
      host: { proxy: mac.proxy, dns: mac.dns, resolver: mac.resolver },
      workstreams: {
        shakti: { golden: shop.golden.id, bench: shop.workstream.id, chief: shop.chief.id },
        tackle: { golden: home.golden.id, bench: home.workstream.id, chief: home.chief.id },
      },
    }
  }),
)
```

- **shakti** (`projects/shakti.ts`) — `shakti-golden` for forestbuilder, the `perms-1862`
  workstream bench on `:32100`, and `perms-1862/chief`.
- **tackle** (`projects/tackle.ts`) — `tackle-golden` for this repo (node + pnpm, no Postgres),
  the headless `factory-wiring` workstream on `:32200`, and `factory-wiring/chief`. Its gate
  commands ride the golden's `seed` because the stack has no `gates` input yet.

What each resource does on `reconcile`:

- **Macbook** — check the certificate pair (missing is a refusal naming the `mkcert` command), write
  the proxy LaunchAgent, bootstrap it, and generate the DNS daemon plist. The DNS half reports
  `needs-root` with the exact install command; port 53 is not silently approximated.
- **Golden** — inspect; on absence create from `image`, then run `install`, `seed`, `boot`; on a
  stopped sandbox start it and re-run `boot`; wait for the front door; return `{ id, status,
  hostPort }`. `delete` snapshots and stops; it never removes the disk.
- **Bench** — inspect; on absence fork the golden (falling back to create from the golden's `ready`
  checkpoint), on a stopped sandbox start and boot; wait for the front door; return `{ id, backend,
  status, hostPort, url }` and upsert its route.
- **Conversation** — read the record outside every governed tree, refuse a mismatched
  workstream/role, or write `{ workstream, role, harness, createdAt }`. It is retained on destroy.

**Current scope of `ensureBench`:** it forks or starts the sandbox and runs its boot command. It
does not run a golden's `install`/`seed` commands, does not arm `benches/env.sh` (only
`env.sh.example` is committed), and does not pass `CONSTRAINT_PORT` to a seed step. The target is
for the stack path to install the bench environment and rewrite seed ports; the host-services path
in the board is the only thing that sets `CONSTRAINT_PORT` today.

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

The kernel is a host process. `runPass` resolves the record's room as a worktree binding (or uses
`record.path`), writes run receipts and events under the factory home, records rate-limit
observations in the ledger, and spawns the worker on the host. It passes
`FACTORY_DURABLE_JOURNAL` and does not start a VM or open a conversation session. The room VM is
not gone from the board, though: its CLI, candidate environments and `alchemy/Room.ts` still import
`@autotelic/room/VmSupervisor`.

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
import { ensureBench, msbRunner, makeMsb, recordOf, upsertRoute } from "@autotelic/board/provider"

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
URLs from the Host. **Target:** the seed rewrites its redirect URIs to the workstream's port when
the stack creates the bench. **Current:** only the board's host-services `up` sets
`CONSTRAINT_PORT`; `ensureBench` does not, so its fork keeps the seeded port.
Workstreams differ by **port**, not subdomain, because the app owns its subdomains for tenants.

The route table is reality, not the declaration: `BenchProviderWith` reconciles a row through
`upsertRoute`, which probes the bench's loopback port and writes the row only while it answers
(and drops the old row when it does not), and removes the row on delete. The `Macbook` resource starts the proxy as a user LaunchAgent
and generates the DNS daemon; the resolver's root step is reported, not faked. Tailscale's split-DNS
entry is fleet-wide, while `/etc/resolver/<domain>` is the per-Mac fallback.

## The mind

A Conversation resource is a record; the runtime is `session.ts`: a psychoscript session saved as
bytes under `~/.factory/sessions/`, generation-stamped, with cold bindings in a file blob store and
`trim` exposed. The kernel supplies the host functions; nothing else is reachable. See ADR 0023 and
ADR 0027.

## Capability

`resolveCapability` turns a reference into a value for the `env` sink (E2B, a host worker);
`probeCapability` proves a lease's refs without returning a value. A lease carries `{account, tier,
via}` and the expiry; the value is never recorded. Deadbolt's `run --broker` is a one-shot command
wrapper whose `--route` needs an upstream URL a `deadbolt://` ref does not carry, so the generic
broker form is `deadbolt run --env NAME=REF -- true`: the child gets the value, this process never
does. `read` remains only on the env path, where a worker or guest cannot reach the host broker
(ADR 0025). The rate-limit ledger holds observations only, never a capability value. The desk
remains the only human gate; Deadbolt and Doppler may ask. E2B is built; Archil is a missing engine,
not a stub that guesses an API.

## What is deliberately not a resource

A pass, a gate run, a lease, a preview row, an event. They are high-cardinality history and belong
to the ledger or to per-workstream receipt files. **Current:** the kernel does not fork a bench per
pass; a pass runs on the host in the workstream's checkout with the host environment. **Target:** a
per-pass bench is forked and removed, and only the workstream's bench is in the stack.

## Constraints

See [`constraints.md`](./constraints.md) and ADRs 0022–0028.
