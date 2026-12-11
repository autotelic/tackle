# ADR 0021 — the sandbox provider is a seam, not Docker

Status: superseded by ADR 0022 (the bench is the unit) and ADR 0024 (providers dispatch by backend)
Date: 2026-11-29

## Context

Task `task-1795990167226` asks for a local factory sandbox that is "not
Docker-specific": the factory keeps the agent (an AgentOS room), and the product
runs in a sibling runtime that a provider selects. The required interface is
`start` / `exec` / `status` / `stop` / `url` (`docs/environment-plan.md`, slice 3;
`docs/bench-alchemy.md` names the same five as the ship boundary).

What exists today:

- `packages/board/src/factory/sandbox.ts` — `SandboxProvider` plus
  `createDockerSandbox`. The provider owns a private network, a Postgres, a
  Redis and the app, names every object after the sandbox, and publishes the
  leased host port. Its `DockerRunner` type and `spawnDocker` helper sit in the
  same module as the interface.
- `packages/board/src/factory/port-broker.ts` — the per-factory tailnet port
  broker. It already knows nothing about containers: it leases, records and
  releases a `{factory, sandbox, hostPort, guestPort, url, leasedAt}` document.
- `packages/board/test/sandbox.test.ts` — the two-factory acceptance at argv
  level: disjoint names and ports, and `stop("ws-a")` issues no command that
  names `tackle-ws-b`.

The one thing missing is the evaluation the ticket names: Apple containerization,
Colima/Docker and a microVM provider must be shown to fit the same five methods,
and the factory must not import a Docker-shaped module to reach them.

## The candidates, against the five methods

| Substrate                                                                        | start                                                                            | exec                      | status                               | stop                                     | url                                                   | Isolation unit                   |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------- | ------------------------------------ | ---------------------------------------- | ----------------------------------------------------- | -------------------------------- |
| Docker daemon (Docker Desktop, or Colima's `docker` context)                     | create network + volumes, `run --detach` three containers, `--publish` the lease | `exec <container> sh -lc` | `inspect --format …` per container   | `rm --force`, `network rm`; volumes kept | broker lease URL                                      | container in one shared Linux VM |
| Apple `container` (macOS 26, `container` CLI)                                    | same shapes with `container run`; per-container VM                               | `container exec`          | `container inspect` / `container ls` | `container delete`, network delete       | broker lease URL                                      | one lightweight VM per container |
| MicroVM / hosted orb (Lima+Firecracker, Apple Virtualization, E2B/Modal/Daytona) | create VM or hosted sandbox, apply a compose/stack spec                          | provider exec API         | provider describe                    | provider kill/archive                    | provider's public URL, or broker lease for a local VM | one VM / one hosted sandbox      |

All three answer in the same nouns: a sandbox id, a lease, a set of declared
services, a state. None of them needs the factory to know a container runtime.
The differences are inside the adapter: argv shape, whether the network is a
Docker bridge or a VM NIC, and whether `url` comes from the broker or the
provider.

Colima deserves its own row only because it is the transition path already on
the machine: it is a Lima VM running the Docker daemon, so it exercises the
Docker adapter unchanged through `DOCKER_HOST` / a `docker` context. It is not a
second provider; it is evidence that the adapter speaks to any Docker API.

## Decision

1. **The interface lives in `provider.ts`, not in an adapter.** Shared types
   (`ExecResult`, `SandboxSpec`, `SandboxNames`, `SandboxState`,
   `SandboxStatus`) and `SandboxProvider` move to
   `packages/board/src/factory/provider.ts`. `sandbox.ts` becomes the Docker
   adapter and re-exports the shared names for its existing consumers.
2. **Nothing provider-specific leaks through the seam.** `exec` returns
   `ExecResult` (code/stdout/stderr), not `DockerResult`; `start` returns the
   broker `PortLease`; `status` returns container roles as a string map without
   promising Docker's `"running|healthy"` encoding to callers that do not use
   it. A future Apple or microVM adapter fills the same fields.
3. **Selection is configuration, not an import.** `sandboxProviderKind()` reads
   `FACTORY_SANDBOX_PROVIDER` (`docker` default, `apple`, `orb`) and
   `createSandboxProvider` dispatches. The factory CLI asks for a provider; it
   never constructs `createDockerSandbox` itself. Unsupported values are a
   refusal naming the known kinds, not a silent fallback to Docker.
4. **Docker is the first adapter, not the definition.** It stays first because
   it is the substrate that already runs the Shakti stack (app, Postgres, Redis,
   private net, volumes) with no host DB and no host app, and its argv is fully
   testable without a daemon (`test/sandbox.test.ts`). The port broker remains
   the only chooser of a host port in every adapter.
5. **Apple `container` is the second adapter, and it is a small one.** Its CLI is
   argv-compatible enough (`run --detach --name --network --volume --publish`)
   that the Docker adapter is the template; the differences are the binary name,
   `container delete` instead of `rm`, and no daemon to start. It is not built in
   this pass because no Shakti image has been proved under it yet.
6. **A microVM/hosted provider is the third adapter and keeps `url` from the
   provider.** A local Lima/Firecracker VM still gets its port from the broker; a
   hosted orb returns its own public URL, and `url()` prefers the provider's
   value. That is the only method whose source differs, and it is a return value,
   not a new method.

## Consequences

- A caller can be written once against `SandboxProvider` and tested with a
  recorded argv runner or an in-memory fake; no test needs a Docker daemon.
- Adding Apple `container` means one file and a registry entry; adding a hosted
  orb means one file that maps its SDK to the same five promises.
- The remaining coupling is the _test_ that asserts Docker argv. That is the
  adapter's own test, which is correct: it is verifying a translation, not the
  seam.
- Open: proving the full Shakti stack under a live provider is still a manual,
  credentialed run (an image must exist and a daemon must be up). The acceptance
  in this repository stays argv-level plus the broker's persisted lease; the
  live run is the next ticket, and it must not be faked by pointing at host
  Postgres or port 3000 — the broker refuses 3000 and the adapter names its own
  database.
