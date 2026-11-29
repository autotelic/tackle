# ADR 0015 — the factory worker runs on Pi Durable

Status: accepted
Date: 2026-11-28

## Context

The factory worker was `scripts/factory-pi-worker.sh`, which ran `pi -ne --print` and wrote a
JSONL transcript under `~/.factory/sessions`. The factory kept its own receipts, events and
checkpoints, but the agent run itself was not durable: a crash lost the turn, and there was no
journal to resume.

Pi Durable already existed in the room (`RoomSession`), but the worker never opened it. That was
the assembly gap: the durable engine was in a package, not on the worker path.

## Decision

1. `scripts/factory-durable-worker.mjs` is the worker. It opens a Pi Durable Harness over
   `~/.factory/durable/<workstream>.sqlite`, installs the `CodingTools` extension, and submits
   `FACTORY_PROMPT` as one input.
2. The Harness owns the conversation, model turns, tool calls, retries and checkpoints. The
   factory still owns the pass receipt, event queue, PR, phase and board attention.
3. The model comes from the same `opencode-go` provider Pi uses. The worker reads the key
   through `pi auth print-api-key` when the environment does not already carry
   `OPENCODE_API_KEY`; it never prints the key.
4. The request id is derived from the workstream and prompt, so the same pass replayed after a
   restart reuses its submission instead of appending a second copy.
5. The worker script currently discovers Pi and Pi Durable from `~/.pi/agent/npm/node_modules`.
   A guest room must mount that runtime too; a missing runtime is a worker failure, not a
   fallback to the JSONL worker.
6. The permissions workstream is pointed at this worker. A pass that started before the switch
   keeps the worker it started with.

## Consequences

- The worker now has a durable journal and can resume a model turn or tool call after a crash.
- The factory receipt still names the pass and checkpoint; the durable journal is the agent's
  position, not a second factory record.
- The chief is still a Pi session using the board extension. Making the chief itself a
  Pi Durable Harness is a separate cut: it needs a durable task and `sleepUntil/onWake`, not
  only a notification journal.
- The room guest runtime and journal mount remain the next structural cut; the worker is
  durable on the host before it is durable inside the room.
