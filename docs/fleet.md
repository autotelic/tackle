# fleet

The fleet is the set of passes the factory runs at once, the events queued behind
them, and the subscription budget they spend. `factory fleet` renders it; the
limit gate in `packages/board/src/factory/limit.ts` enforces it.

## Go subscription limits

The judging engine runs against a Go plan, not against per-token credit. Three
windows bound it, each resets on its own clock:

| window   | length   | resets      | notes                                      |
| -------- | -------- | ----------- | ------------------------------------------ |
| short    | 5 hours  | rolling     | the working bound; a burst can exhaust it  |
| weekly   | 7 days   | rolling     | survives the short window resetting        |
| monthly  | ~30 days | calendar    | the billing period                         |

A request that would cross a window returns HTTP 429 with a `Retry-After` (or an
equivalent `resets_at` field). The kernel persists that instant as
`rateLimited.until` on the receipt and leaves the pending event in the queue: a
429 costs no pass, and the event is retried after the window, not dropped.

## Usage endpoint

`factory fleet` reads the live meters rather than estimating:

- `GET /usage` on the engine host returns the three windows with `used`,
  `limit` and `resetsAt`.
- `packages/board/src/factory/usage.ts` decodes it defensively. A malformed or
  missing body decodes to an empty meter set — a stale endpoint must read as
  "unknown", never as "unlimited".
- `RunPassInput.readUsage` is the seam: the kernel reads the meters at most once
  per pass gate, and only when no persisted `rateLimited.until` already covers
  the moment.

`factory fleet --json` prints the same reading the gate consumes, so the view and
the gate cannot disagree.

## Off-peak preference

DeepSeek Flash prices the same tokens differently by wall clock: **2x** model
cost multiplier on UTC weekdays **01:00–04:00** and **06:00–10:00**. Everything
outside those bands is off-peak.

The policy in `packages/board/src/factory/policy.ts` classifies a pass as
`expensive` when it is bulk (multi-ticket, or a sweep that will re-judge many
events) and recommends off-peak for those. It **never blocks a single bounded
pass**: a one-ticket, one-event pass runs whenever the queue hands it over, peak
or not, because deferring it costs more in latency than the multiplier saves.

The recommendation is advisory — the scheduler does not reorder the queue on it.
A bulk pass may be *deferred* (left pending with a reason), a bounded pass may
not.

## The view

```sh
factory fleet          # human table
factory fleet --json   # the same reading, stable shape
```

Columns:

- **active** — passes holding a fleet slot right now, with workstream, pass
  number and start time. The slot count is `FACTORY_FLEET_LIMIT` (default 2).
- **queued** — pending events by workstream, oldest first.
- **meters** — the three Go windows: used / limit and the reset instant.
- **last 429** — the most recent rate limit per workstream, so a workstream that
  is being throttled is visible even when its event is not at the head of the
  queue.

`--json` emits `{ active, queued, meters, lastRateLimit }`. `lastRateLimit` is
keyed by workstream; a workstream that has never been throttled is absent, not
zero.
