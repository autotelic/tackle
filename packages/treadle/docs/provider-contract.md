# Ticket provider contract — DRAFT for review

**Status:** discussion draft (phase 1). No code. Decisions in this doc are
recommendations from the 2026-11-27 stall post-mortem; open questions are in §9.

**Vision this serves:** a loop that iterates through a tree of tickets unattended,
making decisions where necessary and recording them — the tree is the source of
truth that _drives_ the loop; PRs are its code outputs.

## 1. Why (the failure record this must answer)

Five stall classes from the collab loop's 2026-11-24 → 27 run (326 receipts,
~4 days, 6 of 14 in-scope tickets merged):

1. **Provider outages** — 17 Connection-error exits, 11 Insufficient-balance (402)
   exits; each restart re-climbed the 1→5→15-min retry ladder from scratch.
2. **Red CI the ticket cannot affect** — the `test-rest` transaction-leak hang
   reddened every PR for ~36 h; local gates were green (diff-scoped) so sessions
   had no path to see or fix the cause.
3. **Conformance wall** — a keyless read-only gate with protected ledgers parked
   three tickets for a day; no actor could satisfy it.
4. **Queue-state churn** — 49 passes for $0.30 in a day re-entering tickets whose
   PRs were open; the one-way Linear sync re-queued completed work (sticky-done
   bug); budget counted no-op passes at full price.
5. **State the loop cannot see** — "in review", "awaiting decision",
   "blocked on harness" all lived outside the tracker's three states, so every
   discovery cost a full-price pass.

The contract below is judged against these: each rule should dissolve one of the
five, not add machinery.

## 2. Design: split the queue from the journal

The tracker does two jobs today with different owners and availability needs:

- **The queue** — what is ready, working, parked, blocked; the tree shape. This is
  what becomes provider-swappable. It lives where the humans live (Linear, GitHub).
- **The journal** — receipts, park notes, budget resets, escalations. Append-only,
  machine-authored, parsed back by the engine (resume, budget counters, the
  budget-reset marker). **This stays local markdown regardless of provider** —
  `log/<id>/` keeps its exact format. Rationale: receipt JSON round-trips through
  files we own and mangles through comment APIs; the journal must work offline;
  and every tool that reads `log/` (watcher, pr-doctor, humans) keeps working.

Consequence: provider adapters never store receipts. They _project_ them (§6).

## 3. Identity

Two fields, per the post-mortem recommendation:

- `id` — the provider's stable key (Linear UUID, GitHub issue number, markdown
  filename number). Internal identity; branch names (`loop/<id>`), log dirs and
  receipts freeze it at first sight.
- `displayId` — the human identifier (`AUT-320`, `#42`). Linear changes
  identifiers when issues move teams; the display is captured once and frozen so
  artifacts are never orphaned mid-flight.

No integer aliasing. The alias table was the sync's job and a second source of
truth; the sticky-done bug is what that buys. Existing trackers are frozen
archives; new deployments start clean.

## 4. Effective state — the tree drives, the PR gates

The provider state is a **claim**; the PR is the loop's own output and the ground
truth for "in review". At pick time the loop derives:

| provider state     | PR exists? | work present? | effective state                                                                  |
| ------------------ | ---------- | ------------- | -------------------------------------------------------------------------------- |
| ready              | no         | no            | work (fresh pass)                                                                |
| ready              | no         | yes           | resume (continue branch)                                                         |
| ready              | yes        | —             | **shepherd** (tend PR: rebase, re-run CI, fix pass if the failure is affectable) |
| parked / stateless | yes        | —             | in-review (idle)                                                                 |
| done               | —          | —             | out of queue (children unblock)                                                  |

Shepherd mode is the structural fix for class 4: a ticket whose PR is open can
never again consume a full work pass to discover what the tracker could not say.
Shepherd passes are budget-free for the _issue_; they make changes only on the
PR side (rebase, re-run, targeted fix).

Write-back: when the loop derives "in review", it tells the provider (Linear
status / GitHub label), so the board agrees without a human reconciling.

## 5. State semantics and precedence (the hard part)

Vocabulary: `draft` (invisible), `ready`, `working`, `parked` (with a **reason**:
`budget | no-progress | harness-red | conflict | conformance | awaiting-human`),
`done`.

Ownership rules, each named for the failure it prevents:

1. **The loop owns `working` and park transitions while a pass is in flight.**
   Nobody downgrades a working issue mid-pass (the sync's "never downgrade
   working" rule, generalized).
2. **The human owns queueing and done-acceptance.** The loop may mark done only
   on merge evidence (maintainer role); it never un-marks done (sticky-done).
3. **Transitions are compare-and-swap on the expected previous state.** On
   conflict: re-read, re-decide. Provider adapters must implement this or
   document their CAS-equivalent (GitHub labels are last-write-wins — the
   contract requires a re-read at pass boundaries to compensate).
4. **Errors are not empty.** "Cannot see the queue" is its own state: backoff,
   notify once, wait. A provider outage must never produce an idle loop that
   _believes_ it has no work. (Class 1.)
5. **Parks carry a reason, and downstream jobs act on reason:** `conflict` →
   maintenance rebases; `harness-red` → pr-doctor re-runs CI on base-change, no
   pass spent; `awaiting-human` → visible on the provider board (a Linear status
   or label), not a silent markdown line. (Classes 3 and 5.)
6. **Mid-run yielding.** The loop re-reads provider state at pass boundaries
   (it already re-checks config and engine HEAD there). If the human parked or
   re-triaged the ticket, the loop yields at the boundary.
7. **Provider outages that will not self-heal** (402 balance) are **cap-stops**:
   notify once, exit 0 (KeepAlive does not restart), leave a gate file the
   calendar start clears. Retrying a billing error is a stall generator.

## 6. Receipts to the provider = projection, not record

The comment posted on ticket state changes (complete, park, escalate, decision):

> **Pass 6 of 8 — completed** ✅
> 9 turns · $0.007 · checkpoint `8a4998cf`
> Checks: 17/17 passed (build, typecheck, domain suites, ui-vitest, rest-gate…)
> Full receipt: `collab-issues/log/aut-320/2026-11-26T18-23-…md` (hub)

Rules: human-legible and lossy on the provider (state, pass/budget, turns, cost,
checkpoint, check outcomes + failure _names_, park reason); exact and complete in
the journal (the `treadle:receipt` JSON stays local-only). Park comments lead with
the reason and the unblocking action — that is what the board is for.

## 7. Gates and the tree — native consumption, conservative default

The loop consumes the provider's tree structure:

- `blocked_by` from native relations (Linear `blocks`, GitHub blocked-by,
  markdown frontmatter). **A dangling reference warns loudly once** — today it
  blocks silently forever.
- **Parents are context, not gates, by default.** Linear parents are often epics;
  parent-blocking deadlocks on them. Gating comes from explicit relations or a
  gate label/type, opt-in per project.
- Decision tickets are consumable work: the loop drafts the decision (e.g. an
  ADR), records it, and either proceeds (mechanical class) or posts a
  decision-request and moves to other leaves rather than parking (judgement
  class). Confidence policy per ticket. This is the mechanism behind "making
  decisions where necessary and recording them" — the loop crosses gates by
  recording, not by stopping.

## 8. Config shape and providers

```ts
issues: {
  provider: 'linear' | 'github' | 'markdown',   // markdown = fallback/reference
  // per-provider options: linear { project, statusMap, scope },
  // github { repo, labels }, markdown { dir, ready, working, parked }
}
```

Provider choice is **explicit in config** — never auto-detected at runtime (a loop
silently changing queue mid-life is a stall generator). The three known providers
ship as built-ins compiled against the TypeScript interface; every value crossing
the interface stays JSON-serializable so **externalizing into a provider-as-process
(stdio JSON contract) is mechanical later** if a fourth provider shows up. Define
the protocol document first; do not build the process machinery until then.

## 9. Open questions

1. **ID scheme** — recommendation is §3 (id + frozen displayId); confirm.
2. **Pilot** — recommendation: collab loop as-is first (rescue PRs, merge), then
   flip it to Linear; jig loop stays markdown until the contract survives contact.
3. **Linear status mapping** — which workflow states map to `ready`/`parked` per
   project (parked has no native Linear concept; label vs status).
4. **Does the loop ever write `blocked_by` relations** (e.g. stacking decisions)
   or only read them? Recommendation: read-only; relations stay human-owned.

## 10. Rollout rule (learned 2026-11-27 the hard way)

The loops run the engine **from src in the live checkout** (`run-loop.ts` invoked
directly by launchd); a commit to the engine repo deploys to every running loop at
its next pass boundary, and any restart loads the working tree as-is. Engine work
therefore happens in a worktree (`git worktree add`), the live checkout stays at a
known-good commit, and landings are deliberate acts followed by the designed
pass-boundary restart. Adapters land **behavior-preserving** (default stays
markdown/github); a loop opts into `linear` by changing its own config — itself a
pass-boundary restart.

Case study, same day: a force-push loop that ran `git push` from the main repo
instead of the worktree pushed the integration branch over three PR branches;
GitHub auto-closed the emptied PRs; the maintenance job correctly parked the
issues for a human. Recovery cost ~15 minutes and is journaled in the tracker.
The rule above is what makes that class impossible.
