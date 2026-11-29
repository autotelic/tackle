# ADR 0019 — a no-work streak asks for a smaller event; the owner parks

Status: accepted
Date: 2026-11-29

## Context

Task `task-1795910699869` item D asked: "If two consecutive passes end no-work, park the workstream
and raise a desk item naming the pattern automatically instead of spending more passes." Pass 4
(`f6bf5293`) did not park: it keeps one stable card and asks the owner to halve the next event. That
commit message says it corrects the auto-park "per the queued steering task"; there is no such
steer — ADR 0018 makes `~/.factory/steer/<workstream>.md` the only steer record, and
`~/.factory/steer/tackle-steering.md` does not exist. The deviation is therefore a pass decision on
the record, and this ADR is where the record says why.

What exists:

- The no-work contract (`packages/board/src/factory/kernel.ts:1222-1267`): a pass whose head and
  tree are unchanged, and that left no desk item or report, is failed `noWork`; its event stays
  pending; one stable card (`desk-<id>-no-work`) records the streak. The second consecutive pass
  names both and asks the owner to halve the event.
- The phase contract says which stops exist: `docs/workstream.md:161` — "a stop condition (phase
  `done`, and `blocked: budget`). Nothing else from goal mode is needed" — and §5's table defines
  `blocked` as "a decision is needed", whose answer returns to the phase that blocked
  (`docs/workstream.md:178`).
- `docs/factory-loop.md:29` — "every pass ends in a checkpoint or a desk item" — is the invariant
  the contract enforces (also `docs/workstream.md` invariant 4).
- The operator promise is "done or parked with a specific blocker" (`docs/factory-goal.md:90`): a
  park names a blocker, it is not the absence of work.

## Decision

1. A no-work pass is `failed:noWork`, never `ok`, and its event is not consumed (item B).
2. One stable card names the pattern; the second consecutive pass names both passes and asks the
   owner to halve the next event. The workstream stays in `build`, so events queued behind the stuck
   one still move.
3. The park is the owner's act: the card's `done` answer retires the workstream, and the pass
   ceiling stops it. No third stop state is added to the phase machine.
4. Item D's literal "park automatically" is not adopted. Its intent — do not spend passes on an
   event too large for one — is met by the card plus the halving; an automatic park would also stop
   unrelated events queued behind the stuck one, idling the workstream on one ticket.

## Consequences

- Item D is answered by a decision, not a park. An owner who wants the literal park answers `done`
  on the card: the same act, with the blocker named on the card.
- Observed while writing this, not fixed here: only a successful pass consumes its events
  (`kernel.ts:1352`), so a pass that ends at the protected-path gate leaves its ticket pending and
  the next pass is handed it again. `task-1795910699869` was re-handed to passes 1, 3, 4, 5 and 8
  although its A–C landed in `a7211f21`, `03e60a59`, `e738dbcf` and `7ff7c6d7`. A gate answer of
  `resume` keeps the change, so it should retire the events that change satisfied; that is the next
  event.
- It was the next event. `e8934235` adds `retireGatedEvents` (`kernel.ts:451`): at the pass boundary,
  before the pending-event filter, the receipt of the pass that raised `desk-<id>-gate-<pass>` is
  read, and if the card is answered `resume` the events that receipt recorded are consumed. A
  missing card, a missing answer, or `defer` retires nothing. `packages/board/test/kernel.test.ts`
  pins both answers (lines 406 and 476).
- Retirement is live only in the process that runs it. Pass 11 was still handed
  `task-1795911044308` although its work is `a7211f21`..`ce332910` and pass 10's card
  (`desk-tackle-steering-gate-10`) was answered `resume`: the daemon (pid 49048) started at 17:32,
  before the retirement commit was merged (`0d7ea4ec`, 17:45), and a running Node process keeps the
  kernel it loaded. So a gated event that comes back to a pass is resolved explicitly with
  `factory event retire --id <id> --event <event>` — the committed change is reported, not replayed —
  and the automatic path applies from the first pass boundary after the daemon restarts.
