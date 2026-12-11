# ADR 0023 — the conversation is the unit of continuity

Status: accepted
Date: 2026-12-10

## Context

The factory's durable unit became the pass: a journal keyed by pass number, a VM recycled at every
boundary because the AgentOS bridge has a 30 s cumulative V8 bucket, and a transcript replayed into
every request. That makes a conversation impossible: each pass starts from a transcript and a cold
VM, and the cost grows with the workstream's history.

Separately, a confined interpreter with snapshot/resume (psychoscript) makes a session's code state
a few kilobytes, resumable in any process with the same build and host globals.

## Decision

1. **A conversation is a record plus a session.** `Conversation` names a workstream, a role and a
   harness; the kernel runs the session and stores its snapshot. The record is retained on destroy.
2. **The kernel runs on the host.** It is long-lived, not recycled per pass. The bench is where the
   hands are; the mind is a host process with a durable session.
3. **Snapshots are generation-stamped.** `{ gitSha, buildHash }`; a mismatch is a typed refusal, not
   a silent resume. A snapshot that outlives its build is a hazard, not a feature.
4. **Passes are events with receipts**, not the unit of continuity. A receipt records what a pass
   did; the conversation records what the workstream knows.
5. **The journal is keyed by the conversation, not the pass.** A pass appends to it.

## Consequences

- The 30 s bridge bucket stops bounding a conversation; the VM can be recycled without losing the
  thread.
- A conversation can move between Macs (kilobytes); a bench cannot (state is in its disk).
- The kernel must own snapshot storage and generation checks; a provider may not fake a resume.
