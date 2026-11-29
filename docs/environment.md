# Environment

A tackle workstream is a *tab*: its own git worktree, its own port block, its own
preview URL. Two workstreams can run at once without either one's `dev` server
landing on the other's port or the other's link. This document is the contract
between the factory that allocates those resources and the records it writes.

The ledger is `port-ledger.json` at the repo root. It is the only source of
truth for who owns which ports; nothing derives a port from a hash, an index, or
the order a ticket happened to arrive.

## The port block

A workstream claims a block of ten contiguous ports. The block is recorded in the
workstream record before any process starts and released only when the
workstream is torn down.

| Offset | Purpose             | Example (base 4100) |
| ------ | ------------------- | ------------------- |
| `+0`   | app / web server    | 4100                |
| `+1`   | app HMR / websocket | 4101                |
| `+2`   | API server          | 4102                |
| `+3`   | API inspector       | 4103                |
| `+4`   | worker              | 4104                |
| `+5`   | storybook           | 4105                |
| `+6`–`+9` | reserved         | 4106–4109          |

The block is stored as a base, not as a list. Every consumer computes
`base + offset` from the same table so the two-tab proof can assert on exact
numbers. A record with base `4100` and a record with base `4200` never share a
port, and the ledger refuses to hand out a base whose range overlaps an
unexpired claim.

The block is claimed by the factory's `up` path, not by the app. An app that
reads `PORT` is told which port to use; it never searches for a free one. That
is what makes a preview URL stable across a restart.

## The host-services boundary

Shared services — Postgres, Redis, object storage, the test database — belong to
the **host**, not to a workstream. A workstream gets a database name and a
credential, not a server. The boundary in one sentence: *a workstream may stop
and start its own app; it may not stop a service another workstream is using.*

Consequences:

- `factory down` stops the processes inside the workstream's block and releases
  the claim. It does not touch a host service.
- Test setup creates or migrates a database; it never kills the shared server in
  `afterAll`. A suite that owns the server breaks every other tab.
- Secrets come from the environment the process was started with. A tool does
  not load `.env.local` and does not invent credentials.

## The tailnet URL flow

A preview URL is a tailnet address that points at the workstream's `+0` port.
The flow is one direction:

1. `factory up` claims the port block and writes the workstream record with
   `status: "running"`.
2. The preview process (`packages/board/src/factory/preview`) reads the record,
   serves the app on `base + 0`, and exposes it on the tailnet.
3. The record is updated with the preview URL once the server answers. The URL
   is derived from the tailnet host and the claimed port, so it changes when the
   block changes and not otherwise.
4. `factory down` marks the record `status: "stopped"` and keeps the URL in the
   record for history; the URL no longer resolves.

The URL is written to the record, never only to a terminal log. A second tab
reads the record, not the first tab's output.

## The idle rule

A running preview is not free. A workstream that has not been touched for the
idle window is stopped: its processes are stopped and its `status` becomes
`idle`. The port block stays claimed so the same tab comes back on the same
ports and the same URL.

- Idle is measured from the record's `lastActiveAt`, not from process CPU.
- Touching the tab (`factory up`, a request through the preview, a new commit
  in the worktree) refreshes `lastActiveAt`.
- `down` releases the claim; `idle` does not. That is the difference between
  "put it away" and "throw it away".
- The idle sweep is idempotent: running it twice leaves an idle workstream idle
  and a running workstream running.

## Two tabs, side by side

The proof is
`packages/board/src/factory/environment.test.ts`. It builds two workstream
records with independent port blocks and preview URLs and asserts that no port,
no preview URL, and no database name is shared. If that test passes, the
allocation is real and the docs above describe what the code does.

| Workstream | Base | App  | API  | Preview URL                    |
| ---------- | ---- | ---- | ---- | ------------------------------ |
| `ws-alpha` | 4100 | 4100 | 4102 | `https://alpha.tailnet:4100`    |
| `ws-beta`  | 4200 | 4200 | 4202 | `https://beta.tailnet:4200`     |

The fixture is data, not a live server: it exercises the ledger's claim and
release and the record's URL derivation, which is where the tabs actually
collide.
