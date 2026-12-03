# One supervisor per machine

**Status:** implemented 2026-12-03 (`src/supervise.ts`, `src/supervisor/`). Not installed.

## Why

Supervising two loops used to take **thirteen** `launchd` jobs: two loops plus, per
loop, a watchdog (5 min), maintenance (hourly), pr-doctor (5 min), review-pr (15 min),
and — collab only — sync, conformance and an answerer (60 s). Five clocks, five
differently-aged views of the same tracker, and five independent notions of "already
handled".

That is a coordination system pretending to be a set of timers, and it failed in the
two ways only coordination can fail:

- **collab ran from ~Dec 1 with every supervisor unloaded** — no watchdog, maintenance,
  pr-doctor, sync or answerer — and nothing said so, because "not loaded" was nobody's
  state.
- **a requeue/kick loop repeated all night**: the watchdog kicked from a snapshot the
  sync had not written yet, the doctor requeued from another, and none could see it had
  already happened.

The supervisor replaces the liveness half with **one process, one clock, one view**.
It does not do queue decisions: merging, requeueing and arming stay with the loop's own
maintenance and the tracker adapter (a separate, queue-side concern).

## The shape

```
launchd (1 job)
  └─ treadle supervise
       ├─ tick every 60 s: read each loop's facts (same surface as `pnpm loop:status`)
       ├─ decide: stopped | down | running | waiting | stalled | dead-man |
       │          stuck-tool | unavailable | drained | blocked | idle
       ├─ act: start | stop | restart | maintain | hold | escalate
       └─ loops are CHILDREN of this process
```

Loops being children is what makes "is it supposed to be running" a state rather than a
memory: `desired` lives in the config, a desired loop with no live child is started, and
the loop's own lock still prevents a second copy (a stale child cannot be joined by a new
one).

## Config

`~/.treadle/supervisor.json` (override with `--config`):

```json
{
  "tickSeconds": 60,
  "strikesBeforeEscalate": 2,
  "maintainWhenDown": true,
  "loops": [
    { "name": "collab", "repo": "/Users/home/Projects/shakti/fb-collab-loop", "desired": false },
    {
      "name": "notifications",
      "repo": "/Users/home/Projects/shakti/fb-notifications-loop",
      "config": "/Users/home/Projects/shakti/fb-notifications-loop/loop.config.ts",
      "desired": false,
      "channel": "telepi"
    }
  ]
}
```

`desired: false` is the default and means **stopped on purpose**. Nothing starts a loop
that is not desired, including at login and after a reboot.

## Decisions

| verdict               | when                                                            | action                                                |
| --------------------- | --------------------------------------------------------------- | ----------------------------------------------------- |
| `stopped`             | `desired: false`                                                | hold, or stop a running child                         |
| `unavailable`         | the queue cannot be read (401/429/…) or the config is broken    | hold + notify once — an outage is not a drained board |
| `down`                | desired, no live child                                          | start                                                 |
| `running`             | session log written < 4 min ago                                 | hold — a live pass beats every stall heuristic        |
| `waiting`             | an unanswered question younger than its timeout                 | hold                                                  |
| `stuck-tool`          | newest session event is a tool call ≥ 10 min old                | restart, then escalate                                |
| `dead-man`            | silent ≥ 90 min with unfinished tickets and no pending question | restart, then escalate                                |
| `stalled`             | actionable work, no session activity ≥ 12 min                   | restart, then escalate                                |
| `drained` / `blocked` | nothing actionable                                              | maintenance (≤ hourly), or hold                       |
| `idle`                | actionable work, recent activity                                | hold                                                  |

Three rules the old watchdog did not have:

- **A clean exit is respected.** Exit 0 is the loop stopping itself (nightly cap,
  circuit breaker, Stop answer). The supervisor holds it until the next 06:05 local start
  instead of immediately restarting into the same cap — that is what the calendar plist
  used to provide.
- **Strikes reset on progress.** Two restarts without a session write means the stall is
  not the loop's fault; the supervisor journals an escalation once and stops poking.
- **The journal records transitions, actions and an hourly heartbeat**, not every tick.
  The old per-tick journal was 3.7 MB of the same three lines.

State (`strikes`, `holdUntil`, last journal time, escalation key) lives in
`~/.treadle/supervisor-state.json`; the journal is `~/.treadle/supervisor-journal.md`.

## Using it

```sh
pnpm loop:supervise --config ~/.treadle/supervisor.json --dry-run   # one tick, decide only
pnpm loop:supervise --config ~/.treadle/supervisor.json --once      # one tick, act
pnpm loop:supervise --config ~/.treadle/supervisor.json             # run
```

`--dry-run` writes nothing — no journal, no state, no spawn — so it is safe against a
live machine. It is also the check that the facts are being read correctly:

```
$ pnpm loop:supervise --dry-run
collab       stopped      hold      idle 181 min   not desired
calendar     stopped      hold      idle 1603 min  not desired
```

## The plist (one, not thirteen)

Install only when you want the supervisor to own the loops. **The loop plists must be
unloaded and disabled first** — "one supervisor per repo, ever" (`docs/at-seam.md`):
never both, or two processes race for the loop's lock and the second one exits.

```xml
<!-- ~/Library/LaunchAgents/com.treadle-supervisor.plist -->
<key>ProgramArguments</key>
<array>
  <string>/opt/homebrew/bin/doppler</string>
  <string>run</string><string>-p</string><string>joggle</string>
  <string>-c</string><string>dev</string>
  <string>--</string>
  <string>/path/to/node</string>
  <string>/Users/home/Projects/tackle/packages/treadle/src/supervise.ts</string>
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>WorkingDirectory</key><string>/Users/home/Projects/tackle/packages/treadle</string>
```

`doppler` is needed because the supervisor's children inherit its environment: a Linear
loop's `LINEAR_API_KEY` must be in it (today the key is in `forestbuilder/dev`).
`KeepAlive` is correct here and was wrong for the loops: the supervisor _should_ be
restarted on any exit — it holds no work, only decisions.

## What it deliberately does not do

- **Queue decisions**: merging green PRs, requeueing red ones, arming leaves, accepting
  conformance debt, rewriting the review PR. Those are the loop's maintenance and the
  tracker adapter's job; the supervisor only asks whether the loop is _doing_ them.
- **Restart a clean stop.** If the loop hits its nightly cap, the human's Stop, or the
  parks circuit breaker, the supervisor waits for 06:05.
- **Cross-machine ownership.** This takes the single-host half: `desired` plus a child.
  Running workstreams on several machines needs a lease with a generation and a fenced
  write — the next step, not this one.
