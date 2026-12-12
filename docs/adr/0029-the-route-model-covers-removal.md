# ADR 0029 — the route model covers removal, and an unordered round is a set of outcomes

Status: accepted
Date: 2026-12-11

## Context

Linear was unreachable for this workstream (no MCP tools, no `linearis`, no token), so the pass
was scoped from the written record instead. Two passages resolved it:

- `packages/board/test/factory-routes.tear.ts` (committed at `b22737e`) ends with: _"What it
  deliberately does not do: remove rows, check `updatedAt`, or touch the proxy. A removal would
  make the expected table depend on the order of actions inside a round, and tear does not promise
  one. Removing rows is the next pass."_ The prior pass named exactly this as the next step.
- `packages/board/src/provider/routes.ts` serialises every read-modify-write through a per-home
  lock file (`withRoutesLock`), and `upsertRoute`/`removeRoute` both take it. So a round's writes
  are totally ordered on disk, but tear fixes no order across the sends of one concurrent step.

## Decision

1. **The next pass is removal.** Extend the model to `removeRoute` so a stopped bench must stop
   resolving, not only that a started bench keeps its row.
2. **A round is modelled as the set of outcomes any serial order can produce.** For one id in one
   round: only upserts ⇒ present; only removes ⇒ absent; both ⇒ present _or_ absent. Asserting a
   single winner for "start and stop reconciled together" would assert an order tear never gives.
3. **The current round overrides the carried status for an id it touches; otherwise the carried
   status stands.** Rounds are sequential steps that settle at quiet, so a later round's locked
   writes are authoritative over earlier ones, and an untouched row keeps what it had.
4. Propagation across workstreams stays a set invariant: one row per id, one route per port.

## Consequences

- `factory-routes.tear.ts` now draws `upsert`/`remove` per id with `concurrency: 2`, so the
  ambiguous same-round case is exercised rather than assumed away.
- The model still does not check `updatedAt` or the proxy; whether the proxy drains a removed
  route is a separate test.
- `removeRoute` and its unit coverage (`routes.test.ts`) already exist, so no source change was
  needed — only the concurrency model the type-level tests never drove.
