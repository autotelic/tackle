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
the workstream's `ui` port (`packages/board/src/factory/preview.ts`). It carries
no dev token: the app's own auth and the route are the facts the preview owns. The
flow is one direction:

1. `factory up` claims the port block and writes the environment record with
   `state: "up"` and the `ui` service's port.
2. `createPreview` reads the workstream and its environment record, takes the
   `ui` service's port (or the bench's `hostPort` when placement is recorded), and
   resolves the host from the bench's domain, `discoverTailnet()` (the MagicDNS
   name, trailing dot trimmed), or an injected `host` in tests.
3. It probes the route through `upsertRoute` and writes
   `https://<host>:<ui-port>` into the preview record
   (`<home>/environments/<id>.preview.json`) only while that port answers. A
   refused probe removes the stale route and record instead of advertising a URL
   nobody can open.
4. `factory down` marks the environment `state: "down"` and removes its live route;
   a human with the tab open gets a dead page, not a "branch broke" page. The
   preview record keeps the URL for history but it no longer resolves.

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

| Workstream | ui    | rest  | db    | proxy | Preview URL                                   |
| ---------- | ----- | ----- | ----- | ----- | --------------------------------------------- |
| `ws-alpha` | 21000 | 21001 | 21002 | 21003 | `https://macbook-pro.tailbd1623.ts.net:21000` |
| `ws-beta`  | 21004 | 21005 | 21006 | 21007 | `https://macbook-pro.tailbd1623.ts.net:21004` |

The numbers are illustrative of the first two slots; the test asserts on the
blocks the ledger actually hands out rather than hard-coding them. The fixture
is data, not a live server: it exercises the ledger's claim/release, the
record's URL derivation, and the idle clock, which is where the tabs actually
collide.

## The sandbox provider and the port broker

**Current.** The five-method Docker seam described by ADR 0021 is gone. `packages/board/src/factory/provider.ts`
and `packages/board/src/factory/sandbox.ts` no longer exist, so `FACTORY_SANDBOX_PROVIDER`,
`createSandboxProvider` and the Docker adapter are history, not code. What the board still runs is
the earlier host-services path:

- `packages/board/src/factory/services.ts` starts a workstream's declared commands inside its
  reserved port block and records pids, database and schema in the environment record.
- `packages/board/src/factory/port-broker.ts` still exists and is exported from
  `factory/index.ts`, but nothing calls it; host ports on the current path come from the port
  block.
- `packages/board/src/factory/preview.ts` writes `https://<host>:<ui-port>` into the preview
  record and upserts the same row into the provider's `routes.json`; it no longer mints a dev
  token (`--token-command` is accepted and ignored). This is the board's host-services preview
  path today; the stack's `Bench` reconcile writes the same ledger.

**Target.** The stack's `Bench` provider owns the sandbox: `ensureBench` forks a golden on `msb`
(local) or dispatches to a hosted client (E2B), and the control repo names the workstream's
`hostPort`. The preview is the bench's host port through the stack proxy — no dev token, no
os-level port search, no per-factory broker. ADR 0021's provider-neutral interface is not a
stepping stone in the current tree; it was deleted with the Docker seam (ADR 0028).

An app bench keeps its services inside the sandbox. Postgres and Redis are the bench's own, and
the project's `env` map becomes `/etc/bench/env.sh`; the map's values are names read from the
host environment, never literals in the control repo. `DATABASE_URL` names the workstream's
`factory_<slug>` database and stays the same across the golden and its forks, because a fork
inherits the golden's data and the KEK that encrypted it. The provider adds `CONSTRAINT_PORT`
from the leased host port; a project declares `hostPort` and never writes `CONSTRAINT_PORT`.

The broker's rule — one place chooses a host port — survives as intent, not as a current
mechanism: the stack takes the port from the declaration instead of allocating it, and the port
block still does the allocation on the board's host-services path.
