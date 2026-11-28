# ADR 0016 — the chief is a durable session

Status: accepted
Date: 2026-12-01

## Context

ADR 0012 made the factory's attention a read-only wait (`waitForAttention`) with a filesystem
watch standing in for `onWake`, because the factory CLI is a plain Node process with no harness.
ADR 0014 added the delivery edge: a Pi extension that watches the stores and injects one custom
message into the session a workstream names. ADR 0015 put the _worker_ on a Pi Durable Harness
and said the chief was the next cut: "Making the chief itself a Pi Durable Harness is a separate
cut: it needs a durable task and `sleepUntil/onWake`, not only a notification journal."

The extension had three gaps that cut names:

1. Its authority was `fs.watch` plus a debounce, not a durable sleep. A reload lost every line it
   had already printed, so a restart re-announced the whole board.
2. It had no way to _become_ the chief from a conversation with a human: a human had to type the
   `room new` / `factory adopt` incantations the extension already knew how to derive.
3. Nothing made the chief's conversation durable, so a handoff would move a human onto a session
   whose only survivors were the factory's own records.

## What was checked

- **Pi Durable's Harness over a host-owned journal.** `Harness.open(storage, { models, registry,
  onWake }, context)` with `openNodeJsonlStorage(directory, context)`; `defineTask` gives a task
  that stores a sleep with `runtime.sleepUntil(until, checkpoint)` or with one
  `{ status: "sleeping", until, checkpoint }` commit; `onWake` hands the host the earliest sleep
  and the host arms its own wakeup and calls `resume()`. A custom task is installed through an
  extension in the registry (`defineExtension({ tasks })`).
- **Where the Pi Durable runtime lives.** `~/.pi/agent/npm/node_modules/@earendil-works`, resolved
  through `PI_AGENT_MODULES` by `scripts/factory-durable-worker.mjs`. The board package does not
  depend on it, and the extension loads it the same way, so no lockfile changes and no second
  copy of the engine.
- **The truth.** `factory status --json` prints `servedStatus`, the same document `attentionOf`
  compares. The chief task reads it on each wake; it writes none of it.
- **The room and workstream surface.** `room new --repo <path> --scope <name> --id <id> --root
  <root>` creates the room around a checkout, and `factory adopt ... --room <id> --room-root
  <root> --notify <session> --notify-transport board --worker <command>` adopts the workstream
  with the room binding and the board notify target. `factory event --id <id> --kind <kind>
  --payload <json>` queues the first event. `factory worker --id <id> --worker <command>` sets the
  worker on its own.
- **The session.** `ctx.sessionManager.getSessionId()` addresses the session;
  `ctx.sessionManager.getSessionFile()` names its transcript, a JSONL file of `type: "message"`
  records; `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` is the delivery
  edge ADR 0014 already used.

## Decision

1. **One attention task, on a real Harness.** `packages/board/extensions/factory.ts` opens a
   Pi Durable Harness over `~/.factory/chief/<session-id>` and creates one `factory.chief.attention`
   task if the journal has none. The task reads the truth, imports the transcript tail, sends one
   message when a printed line is new, and commits the checkpoint **together with the next sleep**
   (`{ status: "sleeping", until, checkpoint }`), so a process that dies between them can neither
   reprint a line nor sleep without recording what it printed. The host arm in the extension is
   `onWake` plus a timer and `harness.resume()`. `session_shutdown` sets the shutdown flag, clears
   the arm and closes the Harness, which ends the task. There is no `fs.watch` and no backoff as
   the authority.
2. **The decisions are in the package, the shell is in the extension.**
   `packages/board/src/factory/chief.ts` holds `chiefWake` (what to print), `chiefDir`,
   `decodeChiefCheckpoint`/`emptyChiefCheckpoint`, `readTranscript`/`chiefImport`,
   `handoffPlan`/`handoffApply`/`handoffRecord`. It imports node builtins only, because the
   extension loads it inside a Pi process. `packages/board/test/chief.test.ts` is the acceptance
   test for the dedupe, the durability across a restart, the import cursor and the plan/apply
   boundary — none of which needs a session, a Harness or a clock.
3. **`factory_handoff` is a tool, not a slash command.** Without `confirmed` it reports the plan:
   the room created around `ctx.cwd`, the workstream and its worktree, the first ticket the
   conversation names, the transcript file, the board notify target, the room-bound worker and
   every step it would run. With `confirmed: true` and the _reported_ plan id it applies them:
   `room new`, `factory adopt` with `--room`/`--notify`/`--worker`, `factory worker`, and
   `factory event --kind handoff`, then writes `handoff.json` (mandate, session file, room,
   workstream, ticket, notify) under the chief's own directory. A plan this session did not report,
   or an apply that is not confirmed, is refused with the reason. The mandate and the first ticket
   come from the human conversation read through the session file, not from an incantation.
4. **A prompt section, not a command.** A `before_agent_start` handler appends a short `## factory`
   section so the model knows the surface exists; it is added once per turn's system prompt.
5. **One store.** The chief journal holds the session's position — printed lines, import cursor,
   announcement count, the handoff record. The factory's truth is read through `factory status`.
   Nothing about workstreams, receipts, events or the desk is copied into the journal.

## The boundary this states and does not cross

**The chief conversation is durable as a record, not as a generation.** The transcript the handoff
imports is committed into the chief's journal as `chief.import` entries with a line-count cursor,
so the conversation the human had is addressable and lossless across restarts, and the same Pi
session id always addresses the same journal. The attention checkpoints and the handoff record live
in that journal too.

The chief's **model turns are still the Pi session's.** Nothing on this Harness generates: the
extension passes the same lazy catalog `scripts/factory-durable-worker.mjs` builds, so a future cut
can configure a model without changing this file, and the present one simply never asks for it. A
chief that owns its own turns (its own prompt, tool loop and compaction) is still the next cut.

The transcript is imported as _records_, not as `pi.user`/`pi.assistant` entries: a synthetic
assistant message would claim a model turn Pi Durable never produced. `chiefImport` is idempotent
by line count, so the durable copy catches up with the Pi file instead of holding a second copy
that looks authoritative.

## Consequences

- A chief wakes every 60 s by default and is woken early by `onWake` whenever the harness's
  earliest sleep changes (`active` runs immediately). A reload resumes the sleeping task from its
  committed checkpoint, so a restart re-announces nothing it already said.
- A wake that cannot read the truth is reported (`runtime.report`) and sleeps again; faulting the
  task would end that session's attention for the life of the journal over one failed command.
- The room-bound worker names its root: `room run --id <id> --root <root> -- <worker>`. `room run`
  resolves the default `.room` against the cwd it starts in, which for a pass is the room's own
  worktree — a directory whose `.room` is not the room root — so a plan that left it out would
  create a room and then fail `RoomNotFound` one layer below the plan. The root is the one value
  the worker string quotes, because that string is the only step the factory hands to a shell.
- A handoff creates real things in a human's checkout. That is why apply needs the reported plan id
  and an explicit confirmation: the tool is model-callable, and "the model meant to" is not
  evidence that a human agreed to a room and a worker command.
- `factory-inbox` stays as the manual read of the same lines; it is not the delivery mechanism.
