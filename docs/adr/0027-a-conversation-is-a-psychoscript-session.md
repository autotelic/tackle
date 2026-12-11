# ADR 0027 — a conversation is a psychoscript session, saved as bytes

Status: accepted
Date: 2026-12-11

## Context

ADR 0023 made the conversation the unit of continuity but left the runtime open. The candidates
were a long-lived Node process per conversation, a hosted session service, or the confined
interpreter already evaluated in `docs/psychoscript.md`.

Measured: a session's snapshot for a small program is a few kilobytes; a save is sub-millisecond;
`trim` unloads cold top-level bindings to a store and faults them back on access. The runtime has no
ambient I/O; every effect is a host function the kernel supplies.

## Decision

1. **A conversation is a psychoscript `session`.** Top-level declarations (the helpers a model
   writes once and reuses) persist across cells. The kernel supplies host functions; nothing else
   is reachable.
2. **The snapshot is generation-stamped.** `openConversation` compares the stored `{ gitSha,
   buildHash }` with the caller's; a mismatch is `GenerationMismatch`, never a silent resume. This
   is the same rule as ADR 0004.
3. **Cold bindings live in a file store.** `fileConversationStore` puts unloaded groups under
   `<home>/sessions/<key>.blobs/` and faults them back on access; `trim` is exposed on the handle.
   The state and its generation are written atomically with a unique temp name.
4. **The runtime is the host's.** No VM, no bench, no network. A conversation can move between
   Macs by copying kilobytes; a bench cannot.
5. **The ledger still records the work.** Session storage is the mind's cache; receipts and the
   ledger are history.

## Consequences

- The kernel can hold a conversation cheaply while the bench is forked, paused or removed.
- A build change invalidates every snapshot by construction; the kernel must start a new
  generation rather than pretend.
- `trim` is the memory policy for long conversations; the kernel should call it when idle.
- A conversation that needs `git`, a shell or a native binary must call a host function that runs
  it in a bench; the interpreter itself stays confined.
