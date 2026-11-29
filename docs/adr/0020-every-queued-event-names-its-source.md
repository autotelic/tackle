# ADR 0020 — every queued event names its source

Status: accepted
Date: 2026-11-29

## Context

Task `task-1795911192005` asks for one factory fed by several sources: a Linear project drained until
no issue is open, a conversational bullet list read in one action, and a log stream / daily report /
slow-query report offered as candidate work. "Do not build separate runtimes; all become factory
events/work items with a source and reference."

What exists:

- One event log per workstream (`packages/board/src/factory/events.ts`), an event being
  `{id, kind, at, payload, headSha?, actor?, status}`. `appendEvent` only appends.
- Producers today: a Linear poll (`watch.ts:linearEvents`, `openProjectIssues`), GitHub
  reviews/comments/checks (`githubEvents`), base-branch commits (`baseEvents`), reports
  (`reportEvents`), desk answers (`deskEvents`), and the manual `factory event --id --kind --payload`
  (`cli.ts:455`). The Linear producer is one driver, not the only one, already.
- Identity is the event id: deterministic where the source has an identity (`linear:issue:<id>`,
  `base:commit:<sha>`), a timestamp otherwise (`kind + "-" + Date.parse(at)`). Nothing records where
  an event came from beyond the id's prefix, and nothing dedupes across producers.
- `docs/factory-loop.md:38` — "No mirroring. Not one of these is copied into another." A queued event
  is a work item with a reference, not a copy of its source: the evidence is bounded, and the source
  remains the ledger for its own state.

## Decision

1. A queued event may carry `provenance`: `{source: linear | chat | signal, ref, title, evidence,
   key}`. `source` is the driver, `ref` is the source's own identity (issue identifier, list item,
   report path), `evidence` is the passage that made it work, and `key` is the idempotency key.
2. `evidence` and `title` are bounded to `EVIDENCE_LIMIT` (500) characters with a trailing `…`. A
   pasted daily report is evidence; it never becomes the ticket.
3. `appendEvent` is idempotent: an event whose id or whose provenance key is already in the log is
   not appended, and the call returns `false`. Two producers that see the same item queue it once.
4. The Linear producer stamps provenance keyed by the issue id it already uses as event id, so the
   last eight passes' identity of a Linear event is unchanged.
5. The manual producer is the documented signal contract: `factory event --id <workstream> --kind
   task --source signal --ref <path or id> --title <short> --evidence <one bounded passage>
   --payload '{"task": "..."}'`. `--source` without `--ref` is refused, because an unkeyed producer
   that runs twice would queue twice. `--source` must be one of the three; a fourth driver is a
   decision, not a typo.
6. A signal candidate is desk/decision material unless a policy promotes it: the producer queues a
   task, it does not apply the report. This ADR does not add an auto-applying producer.

## Consequences

- Every source can queue into the same log, and a re-run of any producer is a no-op. `docs/signals.md`
  already describes where evidence comes from; the contract above is the door it comes in by.
- The chat-list surface is `factory queue --id <workstream> [--text <bullets> | --file <path>]
  [--source chat|signal]` (`intake.ts:queueTasks`): each bullet becomes a `task` event with chat
  provenance keyed by its words (`chat:<slug>`), so re-sending a list, or reordering it, queues
  nothing twice. `factory intent` is the same command. The list is prose, not a ledger: the item
  keeps its own source, the event only names it.
- Open, next events (not built here): the boundary that syncs every configured source rather than
  Linear alone (`watchOnce`, `watch.ts:601-672`), and the source-exhaustion check that makes a
  workstream done only when no source has pending work (`isWork`, `watch.ts:487`). Until the boundary
  knows a source, a chat or signal item is queued by hand and is exhausted when its events are
  consumed.
- `packages/board/test/events.test.ts` pins idempotency and the bound; `watch.test.ts` pins the
  Linear provenance; `intake.test.ts` pins the chat list (quiet re-run, repeated bullet, signal
  source) and `factory-cli.test.ts` pins the command.
