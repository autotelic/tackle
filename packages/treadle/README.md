# Treadle

A tool that runs a long-lived loop of AI agent sessions against a single
repository, reacting to what happens according to user-defined rules.

Formerly `project-loop` (renamed 2026-11-20; GitHub redirects old URLs and
issue links).

## The idea

An agent session is fallible; the loop around it is not. Treadle feeds the
agent one issue at a time, then verifies the result **deterministically** —
the agent never grades itself. What survives every session is the record:
checkpoints (commits), receipts (what was done and what it cost), and the
issue tracker's distilled state.

One **loop** = the engine bound to one repository. One loop drives one
session at a time. Several loops can run side by side on different repos.

## Language

See [GLOSSARY.md](GLOSSARY.md) — Loop, Session, Pass, Checkpoint, Receipt,
Rule, Action, Checks, and the terminal states. That vocabulary is load-bearing
across the code, the tracker, and the receipts; use it.

## How an instance is wired

Each loop instance needs three things:

1. **A target repo** — the code the agent works on (e.g. a dedicated clone,
   never the human working checkout). The engine checkpoints every session's
   result onto the issue's branch and pushes; a maintenance loop squash-merges
   green PRs into the integration branch.
2. **A tracker** — a markdown issue tracker (a git repo of issue files), the
   queue the loop works from. Format and conventions:
   `docs/markdown-issues.md` (generic format docs also live in a tracker's
   `docs/` — e.g. `h2-permissions/docs/markdown-issues.md`). The tracker also
   carries the instance's `loop.config.ts` (budgets, checks, rules) — target
   repos symlink to it. Every field and what it is for: `docs/config.md`.
3. **A runner process** — on the deployment machine this is launchd: one
   KeepAlive plist per loop + one per maintenance loop. The loop idles by
   design on an empty queue (60s polls); the maintenance loop runs hourly
   (auto-merge, rebase, retarget, park).

## Checks

Verification is deterministic and hermetic: same step + same repo → same
verifier outcome. The loop runs the checks the target's config names after
every session; mid-session, the agent's `run_checks` tool runs the same
suites through the same runner (capped per session, events feed the rules
engine). Never put secrets or network fetches in the check path — the
engine's provider classification treats network-driven flakiness as budget
burn, and a hermetic stack keeps two checkouts from colliding (owned ports).

## Budgets

Per-session cost and wall-clock caps, per-issue pass caps, and a nightly
dollar ceiling — all persisted per pass, surviving restarts, rolling over at
local midnight. After a cap-stop the loop stays dead until its calendar
start (or a manual restart). Time-based nudges fire at half and four-fifths
of a session's budget. See `docs/2026-11-19-audit-triage.md` for how these
numbers were calibrated from real mistake data.

## Operations (this machine)

- Engine source: this workspace package (`~/Projects/tackle/packages/treadle`). The
  standalone `~/Projects/treadle` is stale — edits there do not reach the running
  loops. The plists run `src/run-loop.ts` **from this checkout**, so a commit here
  deploys at each loop's next pass boundary (the loop detects the engine move and
  restarts itself).
- Live instances: `com.treadle-collab` (target `~/Projects/shakti/fb-collab-loop`,
  tracker `~/Projects/shakti/collab-issues`) and `com.treadle-calendar` (target
  `~/Projects/shakti/fb-calendar-loop`, tracker
  `~/Projects/shakti/deliveries-calendar-issues`). Maintenance, watchdog,
  pr-doctor, review-pr and (collab only) sync/conformance/watcher run beside them.
- Status, read-only: `pnpm loop:status --repo <loop target>` (add `--json` for tools).
  Ticket states, loop lock pid and last session write, tonight's passes and
  dollars, and open PRs by failing check name.
- Supervision: one process, one clock — `pnpm loop:supervise` reads
  `~/.treadle/supervisor.json` and starts/restarts/stops the loops it lists.
  `desired: false` means stopped on purpose. See `docs/supervisor.md`; the loop
  plists must be unloaded first ("one supervisor per repo, ever").
- Logs: `~/Library/Logs/treadle/`. A silent out-log while a loop is loaded is
  healthy (idle polling); `<target>/.treadle/sessions/` mtimes are the liveness
  signal.
- Live state, decisions, and next actions: the trackers' `HANDOFF.md` and the
  vault's `deterministic-harness/` handoffs — this repo's own `HANDOFF.md` is a
  2026-11-19 snapshot and describes retired plists.
- Never run destructive git operations in a shared tree; check `git status`
  and recent commits first — a second operator may be live.

## Domain docs

Single-context layout: `GLOSSARY.md` + `docs/adr/` at the repo root. See
`docs/agents/domain.md`. Agent workflow: `AGENTS.md` and
`docs/agents/issue-tracker.md`.
