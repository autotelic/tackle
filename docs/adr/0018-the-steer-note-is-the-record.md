# ADR 0018 — the steer note is the record, the room file is its projection

Status: accepted; the room projection is retired by ADR 0028
Date: 2026-11-29

## Context

The steering task (task-1795911044308 item C) asked for the steer record to be a factory
board/mailbox **topic message**, with the local file only a delivery cache "if the worker cannot
read the topic", so that steering does not create two truths. Deciding that from the written
record was the first step, because the current code already writes two files.

What exists:

- `appendSteer` (`packages/board/src/factory/steer.ts:83`) appends one actor/timestamped note to
  `~/.factory/steer/<workstream>.md` (`steerFile`) and, when the workstream is room-bound, to
  `roomSteerFile` (`steer.ts:34`) — the same note, written in the same call.
- The guest's `FACTORY_STEER` is `/room/steer/<id>.md` (`packages/board/src/factory/room-vm.ts:167`),
  the directory the room creates at `packages/room/src/AgentOs.ts:144`. The host passes
  `steerFile(...)` (`packages/board/src/factory/kernel.ts:1042`), which is what the room projects.
- There is no topic structure to write to: `grep -rn topic packages/board/src packages/protocol/src`
  finds nothing, and the mailbox records (`packages/board/src/mailbox/records.ts`) carry envelopes
  per DID, not a workstream topic.
- The board does not need a topic copy. `notifyPass` states the rule for the sibling case — "the
  board extension reads the truth itself" (`packages/board/src/factory/notify.ts:222`) — and
  `docs/factory-loop.md:40` is explicit: **No mirroring.** A digest is a rendering, not a second
  copy of the ledger.
- A steer is not an event. `docs/faucets-sinks.md:19` — "only answers may return as events … A
  steer or a note must never be promoted to a command" — and `:82` repeats that the code must keep
  steers and notes out of `deskEvents` (`packages/board/src/factory/watch.ts:403`). `isWork`
  (`watch.ts:484`) has no steer kind, so a steer can never spend a pass by itself.

## Decision

1. **The canonical steer record is `~/.factory/steer/<workstream>.md`.** It is the one truth: the
   actor/timestamped notes, appended, never fenced and never superseded
   (`docs/factory-loop.md:55-60`).
2. **The room file is a projection, not a record.** `appendSteer` writes both in one act, so a
   bound workstream's guest and the host read the same words. If they ever disagree the host file
   wins and the next `factory steer` appends to it again; nothing reads the room file as a source.
3. **No topic message.** A topic copy would be a second truth with no reader: the board reads
   `~/.factory` directly, and mirroring is what `docs/factory-loop.md:40` forbids. If a mailbox
   topic is added later, the note stays canonical and the topic is a rendering of it.
4. **A steer is still never an event.** It reaches the running pass through `FACTORY_STEER` and the
   worker's re-read, is quoted in the receipt (`kernel.ts:1116`), and never becomes work by itself.

## Consequences

- Item C is satisfied by one record plus one projection written together; no code change is needed.
- Out of scope here: reconciling a room file a human edited by hand. `factory steer show` reads the
  host file, so such an edit is invisible to it — an accepted cost of keeping a single source.
