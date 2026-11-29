# Environment

A tackle workstream is a _tab_: its own git worktree, its own port block, its own
preview URL. Two workstreams can run at once without either one's `dev` server
landing on the other's port or the other's link. This document is the contract
between the factory that allocates those resources and the records it writes.

The ledger is the set of workstream records under the factory home
(`packages/board/src/factory/store.ts`). It is the only source of truth for who
owns which ports; nothing derives a port from a hash, an index, or the order a
ticket happened to arrive.

## The port block

A workstream claims a block of **four** contiguous ports — `ui`, `rest`, `db`,
`proxy` (`packages/board/src/factory/ports.ts`). The block is recorded on the
workstream record _before_ any process starts and released only when the record
itself goes away.

| Field   | Purpose          | Example (slot 0) |
| ------- | ---------------- | ---------------- |
| `ui`    | app / web server | 21000            |
| `rest`  | API server       | 21001            |
| `db`    | per-tab database | 21002            |
| `proxy` | preview proxy    | 21003            |

Allocation is arithmetic on a slot, not a search: `PORT_BLOCK_BASE` is `21000`
and `PORT_BLOCK_STRIDE` is `4`, so `blockForSlot(n)` is `21000 + n * 4` and
fields read in `PORT_FIELDS` order. `allocatePortBlock` scans slots from zero
and returns the first block that touches nothing already reserved; a workstream
that goes away frees its block for the next one, so the ledger stays small.

The block is stored as the four fields, not as a base plus offsets. Every
consumer reads `record.ports` from the same record, so the two-tab proof can
assert on exact numbers. A record with `ui: 21000` and a record with
`ui: 21004` never share a port, and `claimPortBlock` refuses a hand-written
record that reuses one (`PortCollision`).

The block is claimed by `reservePortBlock`, which writes the record before the
block is used. An app that reads `PORT` is told which port to use; it never
searches for a free one. That is what makes a preview URL stable across a
restart.

## The host-services boundary

Shared services — Postgres, Redis, object storage, the test database — belong to
the **host**, not to a workstream. A workstream gets a database name, a schema
name and a port, not a server. The boundary in one sentence: _a workstream may
stop and start its own app; it may not stop a service another workstream is
using._

Consequences:

- Names are namespaced, never shared: `databaseNameOf(id)` is
  `factory_<slug>` and `schemaNameOf(id)` is `ws_<slug>`, both from
  `packages/board/src/factory/services.ts`.
- `downHostServices` stops the processes inside the workstream's block and
  writes the environment record as `down`. It does not touch a host service.
- Test setup creates or migrates a database; it never kills the shared server in
  `afterAll`. A suite that owns the server breaks every other tab.
- Secrets come from the environment the process was started with. A tool does
  not load `.env.local` and does not invent credentials.

## The tailnet URL flow

A preview URL is an absolute URL on the tailnet's MagicDNS name that points at
the workstream's `ui` port and carries a fresh dev token
(`packages/board/src/factory/preview.ts`). The flow is one direction:

1. `factory up` claims the port block and writes the environment record with
   `state: "up"` and the `ui` service's port.
2. `createPreview` reads the workstream and its environment record, takes the
   `ui` service's port, and resolves the host from `discoverTailnet()` (the
   MagicDNS name, trailing dot trimmed) or from an injected `host` in tests.
3. It mints a token from the app's own generator (`FACTORY_TOKEN_COMMAND`,
   default `pnpm -s dev:token`) run in the worktree with `PORT` set, then writes
   `http://<host>:<ui-port>/?token=<token>` into the preview record
   (`<home>/environments/<id>.preview.json`). A refresh always mints a new
   token: reusing a stale one is how a working URL turns into a 401.
4. `factory down` marks the environment `state: "down"` and the URL stops resolving; a human with the tab open gets a dead page, not a "branch broke" page. The preview record
   keeps the URL for history but it no longer resolves.

The URL is written to the record, never only to a terminal log. A second tab
reads the record, not the first tab's output.

## The idle rule

A running preview is not free. A workstream whose preview has not been touched
for its idle window is stopped. The port block stays claimed, so the same tab
comes back on the same ports and the same URL.

- The window is `idleTtlSeconds`, default `DEFAULT_IDLE_TTL_SECONDS` (15
  minutes), stored on the preview record.
- Idle is measured from the record's `lastActivityAt`, not from process CPU.
  `expiresAt` is derived as `lastActivityAt + idleTtlSeconds`; `touchPreview`
  refreshes both, and touching one tab never moves another's clock.
- A pinned preview never expires (`expiresAt: null`); only `setPreviewPinned`
  with `pinned: false` restarts the TTL.
- `sweepIdlePreviews` stops every unpinned preview that `isIdleExpired` and
  routes the stop through `downHostServices`, so a sweep never leaves an
  environment record claiming `up` after its pids are gone.
- `down` releases the block; going idle does not. That is the difference between
  "put it away" and "throw it away".
- The sweep is idempotent: an already-stopped record has no live preview left to
  stop, so running it twice changes nothing the second time.

## Two tabs, side by side

The proof is `packages/board/test/factory-environment.test.ts`. It claims two
blocks through the real ledger, writes the two environment records a live `up`
would write, and derives each preview from its own record. It asserts that no
port, no preview URL, no database and no schema is shared, and that touching one
tab ages only that tab.

| Workstream | ui    | rest  | db    | proxy | Preview URL                                           |
| ---------- | ----- | ----- | ----- | ----- | ----------------------------------------------------- |
| `ws-alpha` | 21000 | 21001 | 21002 | 21003 | `http://macbook-pro.tailbd1623.ts.net:21000/?token=…` |
| `ws-beta`  | 21004 | 21005 | 21006 | 21007 | `http://macbook-pro.tailbd1623.ts.net:21004/?token=…` |

The numbers are illustrative of the first two slots; the test asserts on the
blocks the ledger actually hands out rather than hard-coding them. The fixture
is data, not a live server: it exercises the ledger's claim/release, the
record's URL derivation, and the idle clock, which is where the tabs actually
collide.

## The sandbox provider and the port broker

The host-services path above pairs an AgentOS room with services and a database
on the host. The next slice moves the product into a sibling runtime: the
factory keeps the agent, and a **sandbox** owns the app, Postgres, Redis,
volumes and a private network. It is the local form of an Amp Orb — start, exec,
status, stop, url — and the interface is E2B-shaped so a hosted provider can
replace Docker without the factory learning its name.

- `packages/board/src/factory/provider.ts` — the seam: the five-method
  `SandboxProvider` and the provider-neutral types, plus
  `FACTORY_SANDBOX_PROVIDER` (`docker` | `apple` | `orb`). An unknown value is a
  refusal, not a Docker fallback. `createSandboxProvider` is the one entry point
  the factory calls. [ADR 0021](./adr/0021-the-sandbox-provider-is-a-seam-not-docker.md)
  evaluates Apple containerization, Colima/Docker and a microVM/orb against the
  same five methods and records which fields differ.
- `packages/board/src/factory/sandbox.ts` — the Docker adapter behind that
  interface. Names are deterministic (`tackle-<id>-app`, `-postgres`, `-redis`,
  `-net`), the database is `factory_<id>`, and the database/Redis URLs point at
  the sandbox's own containers by name. `stop` removes containers and the
  network but keeps volumes, so an archived sandbox keeps its data.
- `packages/board/src/factory/port-broker.ts` — one allocator for every exposed
  product port. It asks the OS for a free port on the tailnet address, refuses
  host port 3000, and persists `{factory, sandbox, hostPort, guestPort, url,
  leasedAt}` under `<home>/sandboxes/ports.json`. Leases are serialized so two
  factories starting together cannot probe the same port; `release` is scoped to
  one factory, so stopping A never touches B.

The broker is the only place a host port is chosen. A later slice composes the
full Shakti stack through it and points the board preview at the lease; the
provider and broker landed first because a compose file that picks its own ports
would reintroduce exactly the collision the ledger exists to prevent.
