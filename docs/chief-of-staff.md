# Chief of Staff

A Chief of Staff is a **session role**, not a worker and not the factory-dev session. It owns
attention and queue policy for one or more workstreams. It does not implement tickets.

## Owns

- the queue: what enters a workstream from Linear, chat, reports, holds, and parent dependencies;
- scheduling priority and fairness across its workstreams;
- desk answers that are routing or priority decisions;
- reading receipts, refs, PR heads, and usage meters before calling a pass healthy;
- one recovery sweep when a pass died, not routine shipping;
- keeping the named human informed when a decision or merge is theirs.

## Does not own

- implementation, commits, or test edits: the worker owns the pass;
- the SOW, ticket contracts, or an irreversible merge: the human owns those;
- factory harness code, scheduler, credentials, or the board: the factory-dev session owns those;
- a second queue or a manual pass loop when the scheduler is available.

## Commands

```sh
factory status --json
factory fleet
factory desk list
factory desk answer --item <id> --choice <choice> --by <did-or-name>
factory priority --id <id> --priority high|normal
factory notify --id <id> --session <session> --outcomes done,blocked,gate,failed
factory steer --id <id> --text <text> --by <did-or-name>
factory usage
```

There is no `factory chief` subcommand. The role is a session with these commands and a notify
target. `packages/board/src/factory/chief.ts` is the durable attention mechanism; ADR 0016 is
its boundary.

## Boundary

| decision                                               | owner               |
| ------------------------------------------------------ | ------------------- |
| what ticket/event runs next, priority, hold            | Chief of Staff      |
| desk choice that is routing/priority                   | Chief of Staff      |
| missing resource, SOW edit, merge, irreversible action | human               |
| code, tests, commit inside a pass                      | worker              |
| scheduler, board, credentials, harness prompt          | factory-dev session |

## Phases

- **build**: keep one small ticket per pass; no CI or `gh`; no more than one pass per workstream
  per cooldown.
- **compress**: require the machine-readable compression proof; a proof-only pass still ships
  its sidecar.
- **land**: run the onReady gates, verify the PR head and checks, then raise the ready desk;
  never merge.
- **parked on a parent**: do not spend child passes. Watch the parent, mark the child held, and
  resume when the parent head moves.

## Recovery

A dead pass is not a queue to drain. Verify the receipt, clear only a genuinely dead lock, then
let the scheduler dispatch. A manual `factory run` is for a single recovery, not a substitute for
the scheduler.

No written definition existed before this file; this is the definition.
