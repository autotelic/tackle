# Tracker adapter contract — proposal (for review, not yet an ADR)

**Status:** implemented 2026-12-03 in `src/tracker/`. Cutover to Linear is not done. Companion to `provider-contract.md`, which
holds the _semantics_ (queue vs journal, effective state, precedence rules, receipt
projection). This file holds the _code seam_ — the operations and types an adapter
implements — because the current seam cannot carry a third provider without silent
semantic drift.

## 1. What the seam is today, and where it leaks

`src/loop/tracker.ts` is a config dispatch over two implementations. ADR-0002 chose
that deliberately: "a Tracker object threaded through the machine's deps… touches every
dep and test for no behavioural gain". That trade-off was right for two providers that
shared GitHub's vocabulary. It stops being right with three, for seven measured reasons:

1. **`relabel(remove, add)` is a label pair, not a transition.** ~12 call sites encode
   meaning in the _names_ (`working → parked`, `working → ready`, `→ ''` for review).
   Linear has workflow states, not label pairs, and a park carries a reason. Nothing in
   the signature can express either.
2. **Identity is `number` end to end.** `Issue.number` is simultaneously the internal
   identity and the display identity: `loop/${issue.number}` in 8 places,
   `log/${String(n).padStart(3,'0')}` in 4. Linear's stable key is a UUID and its human
   key (`AUT-320`) can change when an issue moves teams. Branch names and log dirs are
   frozen artifacts, so the adapter — not arithmetic — must supply `branch` and `slug`.
3. **The seam is not an interface, it is a dispatch.** Six files branch on
   `config.issues.tracker` (~30 sites). Worse, three consumers reach past the seam:
   `maintenance.ts` calls `readIssueFiles` directly in five places, `nightly.ts` stores
   the budget _inside the tracker repo_ when the tracker is markdown, and
   `issue-loop.ts` special-cases markdown for the PR body text. A third provider means
   auditing all of them by hand.
4. **Receipts and prose share `comment()`.** The receipt's `<!-- treadle:receipt -->`
   JSON envelope is engine state; a Linear comment would mangle it (whitespace, wrapping,
   human edits). `comment()` cannot tell a projection from a record, so a Linear adapter
   would have to guess.
5. **Errors become empty.** `readIssueFiles` catches a readdir/read error and returns the
   files it could read; `markdownListReady` can therefore return `[]` for a broken
   tracker; `syncPull` warns and continues. `provider-contract.md` §5.4 says "errors are
   not empty"; no type or call site enforces it. A Linear 429 must not look like a
   drained queue.
6. **Transport leaks into every operation.** Markdown's `relabel`/`comment` do
   `commitAndPush`; GitHub shells `gh`; Linear needs HTTP with retry and rate limits.
   There is nowhere to put backoff, idempotency, or a request budget.
7. **No injection point.** `MaintenanceDeps` injects `ghFn`/`ghJsonFn` but not the
   tracker; `IssueLoopDeps` injects session/checks but not the tracker. An adapter can
   only be tested against the network or a live tracker checkout.

Plus one data-shape trap: `Issue.blockedBy` is GitHub's `{ nodes: [{state}], totalCount }`,
and markdown maps onto it. Linear's relations are directional (`blocks` / `blocked by`)
and come back as a connection; the mapping is where "a dangling reference blocks forever"
gets fixed or reproduced.

## 2. The seam to implement

Split the three jobs the tracker does today. They have different owners and different
availability needs (`provider-contract.md` §2).

```ts
// ── identity ────────────────────────────────────────────────────────────
// Supplied by the adapter; never derived by arithmetic on a number.
export type IssueRef = {
  id: string // provider's stable key (UUID / number as string / filename number)
  displayId: string // AUT-320 | 42 | 016 — frozen at first sight
  branch: string // loop/aut-320 (Linear), loop/16 (markdown) — frozen when the branch opens
  slug: string // log/<slug>/ — frozen at first sight
}

// ── the queue: one adapter per provider ─────────────────────────────────
export type TrackerAdapter = {
  readonly kind: 'github' | 'markdown' | 'linear'
  /** What this provider can do; the engine degrades explicitly, not by guessing. */
  readonly supports: {
    notes: boolean // prose notes readable back (markdown yes; GH/Linear no)
    nativeBlockers: boolean // blocked_by is a provider relation, not a body convention
    reviewState: boolean // the provider can say "in review" natively
  }

  listReady(scope: Scope): Promise<Issue[]> // throws TrackerUnavailable
  listWorking(scope: Scope): Promise<Issue[]>
  read(ref: IssueRef): Promise<Issue | null>
  state(ref: IssueRef): Promise<State | 'missing'>

  /** The only write that moves the queue. `from` makes the CAS explicit. */
  transition(t: Transition): Promise<TransitionResult>
  note(ref: IssueRef, body: string): Promise<void> // briefing / park summary / answer
  issueUrl(ref: IssueRef): Promise<string | null>
}

export type State = 'ready' | 'working' | 'parked' | 'review' | 'done' | 'draft'
export type ParkReason =
  | 'budget'
  | 'stalled'
  | 'no-rule'
  | 'conflict'
  | 'harness-red'
  | 'conformance'
  | 'awaiting-human'

export type Transition =
  | { to: 'working'; from?: 'ready' }
  | { to: 'ready'; from?: 'working' | 'parked' }
  | { to: 'parked'; from: 'working'; reason: ParkReason }
  | { to: 'review' } // a PR opened: the honest "in review"
  | { to: 'done'; evidence: 'merge' }

export type TransitionResult =
  | { ok: true }
  | { ok: false; reason: 'conflict'; current: State } // re-read, re-decide
  | { ok: false; reason: 'unsupported'; detail: string } // e.g. reviewState absent

/** Which provider issues are this loop's business. Explicit in config, never autodetected. */
export type Scope = {
  project?: string // Linear project id/slug
  labels?: string[] // GitHub/markdown
  dir?: string // markdown
}

// ── the journal: always local, provider-independent ─────────────────────
// The receipt JSON, session log paths, declared checks, budget resets.
export type Journal = {
  recordPass(ref: IssueRef, receipt: Receipt): Promise<void>
  readReceipts(ref: IssueRef): Promise<Receipt[]> // honours the budget-reset marker
  resetBudget(ref: IssueRef): Promise<void>
  notes(ref: IssueRef, limit: number): Promise<{ at: string; body: string }[]>
}
```

Two rules the types carry, rather than trusting every call site to remember them:

- **`listReady` throws, it does not return `[]`,** on any transport failure. The pick
  path turns `TrackerUnavailable` into backoff + one notification and _keeps polling_;
  an empty array remains what it says (nothing actionable).
- **`transition` carries `from`.** Blind writes are what let a sync script become queue
  semantics; `conflict → re-read → re-decide` is in the signature.

## 3. What must move before a Linear adapter is written

Nothing provider-specific. The order matters because each step is shippable and
behaviour-preserving for the two live loops.

1. **Extract the interface** (`src/tracker/{types,adapter,github,markdown,journal}.ts`),
   `tracker.ts` keeps its exported function names as thin wrappers. Move the five
   `readIssueFiles` calls in `maintenance.ts`, the markdown branch in `nightly.ts`, and
   the markdown branch in the PR body behind the interface. **Proof: one conformance
   test suite run against both existing adapters** — same fixtures, same assertions, no
   provider branch in the test.
2. **Typed failure.** `TrackerUnavailable`; pick path backs off and notifies once;
   test with an adapter that throws (the queue must not read as drained).
3. **Identity.** Add `IssueRef` to `Issue`; replace the eight `loop/${n}` sites and the
   four log-dir sites with `ref.branch` / `ref.slug`. Migration assertion: markdown
   keeps `loop/16` and `log/016/` exactly.
4. **Linear** (last): GraphQL queue reads, the status-map table from config, transitions,
   note projection, explicit scope. Absorb — do not port — the bridge's semantics:
   never downgrade `working`; `done` is sticky; an open PR is `review`, not `ready`;
   a hand-armed non-leaf keeps its state; a failed provider call arms nothing.

## 4. Decisions this proposal deliberately leaves open

1. **Branch naming for Linear** — `loop/aut-320` (recommended; no aliasing) vs integer
   aliasing via a mapping file. Least reversible decision on the list: branches, log
   dirs and receipts freeze at first sight.
2. **Journal location** — local markdown always (recommended) vs receipts as Linear
   comments. The second cannot round-trip the JSON envelope.
3. **`parked` in Linear** — a label (`treadle:parked`) + reason in the note (recommended:
   the reason is a first-class object) vs an "On Hold" status per team.
4. **Gates** — parents are context, blocking only from explicit `blocks` relations and an
   opt-in gate label (recommended; Linear parents are usually epics and deadlock), vs
   parent-blocks-by-default.
5. **Cutover** — refactor → land behaviour-preserving → flip _collab_ to `linear` → delete
   `tools/sync-linear.mjs` and its plist in the same change. The jig-style markdown loop
   stays the regression harness.

Open question for the reviewer: does the queue/journal split go in this contract, or do
we keep `provider-contract.md` as the only contract and treat this file as its code
appendix? Today they are two documents describing one seam.

## 5. Implementation status (2026-12-03)

Landed: `src/tracker/{types,markdown,github,linear,index}.ts`, with `loop/tracker.ts`
as thin wrappers over the adapter, `TrackerUnavailable` on the queue read, and the
pick path treating it as an outage (notify once, keep polling). The conformance
suite (`test/tracker-conformance.test.ts`) covers markdown and Linear; the existing
markdown/GitHub tests are unchanged and green, which is the behaviour-preserving
proof.

Verified against the live Linear project from a launchd context (the only place
Doppler's keyring works): 34 issues, 12 done, 1 ready, blockers from explicit
relations, identity `loop/aut-596` / `log/aut-596/`.

The follow-up pass (same day) made a Linear loop operational:

- **PR association is by handle** (`loop/12`, `loop/aut-462`). Maintenance's
  merged/closed/conflict/red-PR paths all use it, read state through the adapter,
  and report handles; a merged Linear PR marks the ticket done via
  `transition({ to: 'done', evidence: 'merge' })`. The state files (watermark,
  requeues, conflicts) live in the journal directory for every non-GitHub tracker.
- **`pnpm loop:status`** counts through the adapter and names its provider;
  **`pnpm status --ready`** is the dry run — it prints the queue plus how many
  tickets sit in the ready state held by blockers, and how many have not been moved
  to the door yet.
- **The PR body** links the Linear issue instead of claiming `Closes #n`.
- **Startup re-entry** checks for an open PR on the issue's branch and moves the
  ticket to the configured `review` state instead of re-running the pass. A linear
  config must name `issues.review` for that to hold.
- `maintenance` accepts an injected adapter (`MaintenanceDeps.adapter`); the Linear
  merge test drives the real code path with a stub.

Remaining before a Linear loop runs unattended, none of it in the adapter:

1. **The bring-up**: target clone, journal repo, `loop.config.ts` (project, state
   names, integration branch, checks), `LINEAR_API_KEY` in the plist environment
   (it lives in `forestbuilder/dev`; the loop plists use `joggle/dev`), and its own
   REST test ports so it does not serialise against the collab loop.
2. **The board's door**: `ready` is a workflow-state name; moving a ticket to `Todo`
   is what puts it in the queue. `Backlog` is the draft state.
3. **Deferred semantics** from `provider-contract.md`: a full shepherd pass mode
   (this is the startup half), sticky-done on the provider, park reasons as
   first-class provider state, decision terminals.
