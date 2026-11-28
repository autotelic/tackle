# ADR 0013 — the factory runs the chief's attention pump

Status: accepted
Date: 2026-11-28

## Context

ADR 0012 gave the chief a bounded, read-only wait over the truth document:
`factory status --wait <seconds>`. That removed the fixed ten-minute reminder, but the chief
still had to call the command again after every return. The factory could tell a chief about a
finished pass through `notifyPass`, but it could not reach back with progress while a pass was
still running, and an idle chief had no pump at all.

The requirement is the other direction: the factory periodically reaches the chief with the
truth, backing off when nothing changes, so the chief does not carry a polling loop.

## Decision

1. Add `factory attention --id <id>` as a factory-side pump. It seeds the current truth as
   its baseline without sending it, then watches with the same wait. The interval starts at one
   minute and doubles to thirty minutes; a change that alters the printed line resets it to one
   minute. The default sends only when the line changes; `--once` sends the first line for a
   test, and `--heartbeat` opts into repeating the line on the schedule.
2. The line is the same truth `factory status` serves: phase, running pass, pending count,
   next event, desk, held reason, checkpoint, head, last pass. It is not a second store and it
   does not write.
3. The pump uses the existing wait narrowed to one workstream (`waitForAttention({ id })`), so
   another workstream's write does not reset this one's backoff.
4. Delivery is still `sendSession` — today the local intercom adapter. That is a transport
   choice, not the protocol: the message shape belongs to the factory, and the AT mailbox/desk
   delivery can replace the adapter without changing the pump.
5. The pump stops when the workstream reaches `done`. It does not acquire a second lock; run one
   pump per workstream. A supervised process (launchd or the shop) owns its lifetime.

## Consequences

- A chief can be woken by the factory when the printed truth changes without keeping its own
  ten-minute timer.
- The pump is quiet when nothing moved. `--heartbeat` is the explicit choice to send the same
  line on the backoff schedule, and the reason the default is not a heartbeat.
- A pass-end `notifyPass` and a heartbeat can both arrive for the same pass. They answer
  different questions — "the pass ended" and "here is the truth now" — and the duplicate is
  accepted until the two are folded into one mailbox record.
- Intercom is still the delivery adapter. A failed send is logged by the pump; it is not a
  reason to stop or to lose the workstream.
- The pump is a process, not a daemon with its own scheduler. Its backoff resets on restart.
