# ADR 0028 — a pass runs on the host; the room VM and the pass journal are retired

Status: accepted
Date: 2026-12-11
Supersedes: ADR 0011 (a bound pass runs in its room's VM), ADR 0017 (a pass gets its own durable
journal)

## Context

ADR 0011 put the worker inside the room's AgentOS VM, and ADR 0017 gave every pass a fresh
durable journal because in a room that transcript crossed the guest bridge on every model call
until the 30 s cumulative V8 CPU bucket ran out. Both decisions existed to make the guest
survivable.

ADR 0023 moved the continuity unit to the conversation and put the kernel on the host. The bench
is the disposable hands; the mind is a host process with a durable session. Once that is true the
two earlier decisions are costs with no remaining purpose:

- The guest refuses the factory's own worker anyway (the Pi runtime is not guest software), and
  the CPU bucket, the one-request-at-a-time supervisor and the bridge errors are failure modes a
  host pass does not have.
- A per-pass journal cannot be a conversation. It restarts the thread every pass and pays for a
  handoff line that the continuity note already carries.

`@autotelic/board/provider` now runs the on-Mac path (`ensureBench` → `msb` → supervisor → preview proxy),
so the product runtime has a home that is not the AgentOS room.

## Decision

1. **Every pass is a host process.** The kernel resolves the record's room only as a worktree
   binding; `cwd` is the room's checkout, or `record.path` when unbound. A missing room is still
   a refusal (`RoomMissing`), because the binding names the one checkout a pass may write to, but
   nothing boots and no command crosses a guest.
2. **`room-vm.ts` and its seam are deleted.** There is no `RoomGuest`, no `guest.start`, no
   `guest.run`, no CPU estimate, no `vm` on the receipt, and no CPU-budget desk item. The worker
   runs through the same `runInTerminal` / `runProcess` path as any host command, including an
   `intercom:<session>` worker.
3. **The journal is the conversation, not the pass.** The kernel passes
   `FACTORY_DURABLE_JOURNAL=<workstream>`; Pi Durable opens one journal per workstream and each
   pass appends to it. `passJournalKey`, `FACTORY_PASS_JOURNAL` and `FACTORY_PASS_HANDOFF` are
   gone from the kernel; the worker still accepts the old names so a receipt written before this
   cut resumes rather than splits.
4. **The receipt is still the pass record.** `snapshotJournal` and the per-pass SQLite dumps are
   removed; the receipt (`journal` field included) carries the pass, the checkpoint, the events
   and the steer. The conversation's snapshot is the mind; receipts and the ledger are history
   (ADR 0023, ADR 0027).
5. **The room remains a worktree and a session record.** `room new` still creates the linked
   checkout the handoff plan adopts, and `factory room` still rebinds a workstream to one. That
   is a directory contract now; it grants no VM.
6. **The chief's handoff worker is a host command.** The plan no longer wraps the worker in
   `room run -- …`; it passes it through unchanged. `adopt` no longer requires `--room`, because
   a host pass is the normal case.

## Consequences

- A pass has no VM boot, no 30 s bucket, no queue behind a supervisor, and no reason to recycle
  the room at the boundary. It is bounded by `wallMinutesPerPass` and the fleet meter, as before.
- Continuity across passes is the conversation's, not the handoff line's. The continuity note
  (`$FACTORY_CONTINUITY`) is still seeded from the ticket, the last commit and the previous
  receipt; it is the pass's contract, not the transcript.
- The room's VM, `room run`, and `room vm *` still exist in `@autotelic/room` as library
  commands, but `board` no longer imports them: candidate environments do not start a supervisor,
  the Alchemy room inventory is deleted, and the board's `/rooms/<id>/start` action and
  `factory candidate new --vm` / `--no-vm` flags are gone. A room is a directory binding.
- A record written with `room` decodes unchanged. A record without one decodes unchanged too.
- `docs/testing.md`'s warning about concurrent room VMs no longer applies to the board: nothing in
  it boots a guest.
