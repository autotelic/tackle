# Local factory sandboxes: factories with private product sandboxes

## The experience

One factory per workstream.

- A factory owns one AgentOS room and one chief conversation.
- The chief talks to the factory through the board.
- The factory owns a private **sandbox** for the product: app, database, cache, workers, volumes, network.
- The sandbox is exposed on the tailnet at a unique port and through the board preview.
- Two factories can run two Shakti instances at the same time, with different databases and different ports.
- Stopping one factory stops only its sandbox.

This is the local equivalent of an Amp Orb / E2B sandbox: start, exec, expose, stop, per workstream.

## Boundaries

```text
Host
  factory daemon
  board :4780
  tailnet port broker
  AgentOS room per factory
    agent / chief
    worktree /workspace
  Sandbox per factory (Docker now; E2B-compatible provider later)
    app
    postgres
    redis
    maildev / workers
    private network + volumes
```

AgentOS runs the **agent**. The sandbox runs the **product**. The factory is the pairing, not the VM alone.

## Plan

### 1. Sandbox provider

Add a factory sandbox provider with the operations the product needs:

- `start(factory)` — create network, volumes, database, cache, app from the factory's image and worktree;
- `exec(factory, command)` — run commands inside the sandbox;
- `status(factory)` — app health, database health, ports, pids;
- `stop(factory)` — remove only this factory's sandbox;
- `url(factory)` — the tailnet URL for the app.

First provider: local Docker. The interface is E2B-shaped so a hosted provider can replace it without changing the factory.

### 2. Port broker

One allocator owns every exposed product port.

- Ask the OS for a free port; never hardcode 3000.
- Bind the tailnet address, not only loopback.
- Persist `{factory, sandbox, hostPort, guestPort, url, leasedAt}`.
- Release on stop or crash.
- The board preview resolves through the same record.

### 3. Full Shakti stack

The sandbox composes:

```text
app       node 26, /workspace
postgres  private volume, seeded from a fixture or project seed
redis     private volume
auth/ui   app ports
```

No host Postgres, no host Redis, no host 3000. The database URL points at the sandbox postgres. The app domain points at the factory's tailnet URL.

### 4. Chief and board

The chief is a durable Pi conversation bound to the factory.

Chief tools:

- `sandbox_start`, `sandbox_status`, `sandbox_stop`, `sandbox_shell`, `sandbox_url`;
- `board_post` / `board_read` for factory communication;
- `preview_open` to return the tailnet URL.

Pass notices remain on the board; no intercom fallback when the board is healthy.

### 5. Acceptance

1. Start factory A and factory B from the same repository.
2. Each has an AgentOS room and a full sandbox.
3. Each has its own database, Redis and app process.
4. Each has a unique tailnet port.
5. Open A and B in two browser tabs; change a record in A and prove B does not see it.
6. Stop A; B stays healthy.
7. Restart A; its data survives and its port is stable or newly leased.
8. Board preview for each workstream points at its own sandbox.

## Current blockers

- AgentOS 0.4.9 embeds Node 22 and a wasm guest; it cannot host the full Shakti stack or Docker.
- The factory currently starts host services and a host app; that is not the sandbox.
- The product database and Redis are on the host.
- Ports are manually chosen; the board preview has no tailnet product-port model.
- The chief is not yet bound to sandbox tools.

## Non-goals for the first cut

- No remote machine placement.
- No arbitrary multi-service routing beyond the one product URL.
- No shared host product database.
- No attempt to run Docker inside AgentOS; the sandbox is a sibling runtime controlled by the factory.
