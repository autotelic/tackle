# The loop, and the three places a human meets it

One project, one dependency tree, one PR, one set of reviewers, and a factory that keeps working the gap. This
document is the spine the others hang on: `docs/signals.md` (where the evidence comes from), `docs/slack.md` (the
strategic surface), `docs/surfaces.md` (the surface contract), `docs/workstream.md` (the object).

---

## 1. The loop

```
  author                     kick off                    work                       review
  ──────                     ────────                    ────                       ──────
  human + agent    ──▶  factory adopt  ──▶  passes: build · land  ──▶  ONE PR  ──▶  humans
  in a live session      (project +        (checks are the gate)                 (GitHub)
  (herdr / rex)           dep tree)                                                  │
                               ▲                                                    ▼
                               │                                          review comments,
                     experience evidence                                 change requests
                     (faucets: deploys,
                      traces, slow queries)  ◀── attributed to the ship ──┘
```

The left end is _authoring_: a human and an agent sitting together in a live terminal, writing the project
description and the dependency tree. That is not factory work — it is the work the factory is pointed at.

The right end is _judgement_: a PR, reviewers, comments, and a merge that only a person performs.

Everything between is a pass, and every pass ends in a checkpoint or a desk item.

## 2. Four ledgers, one rule each

| ledger                    | what it is the truth about                                          | who writes it                                                      |
| ------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **GitHub**                | the artifact: PR, commits, checks, review threads, merge            | humans review; passes push; only a person merges                   |
| **Linear**                | intent: the project, its tickets, their states                      | a human authors; the factory only _proposes_ (`docs/reconcile.md`) |
| **the workstream record** | the factory's own position: phase, cursors, lease, checkpoint, desk | the kernel                                                         |
| **the journal**           | the conversation: what was said and what happened                   | the worker, committed before it is shown                           |

**No mirroring.** Not one of these is copied into another. A digest is a rendering, a desk item is a question, and
neither is a second copy of the ledger. The moment GitHub's state is mirrored into Linear, one of them is stale and
nobody knows which.

---

## 3. Three surfaces, three roles

|                | **machinery**                                               | **funnel**                               | **strategy**                                            |
| -------------- | ----------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------- |
| where          | herdr · rex · a terminal                                    | GitHub · Linear                          | Slack (or any team chat)                                |
| latency        | seconds                                                     | hours                                    | days                                                    |
| the human is   | _inside_ the loop, watching it work                         | at the _boundary_ of the work            | _outside_, thinking about direction                     |
| what goes in   | a thought: “try the refusal path first”, “no, that's wrong” | a review comment, a ticket edit, a merge | a product question, a priority, “why are we doing this” |
| what comes out | a live question that can be answered _now_                  | a revision pass, a mergeable PR          | a projection: what the factory intends and needs        |
| answer type    | **steer** — additive, unfenced                              | **state** — GitHub is the ledger         | **decision** — a desk item                              |

### Why the answer types differ, and must

- **A steer is additive.** Being wrong is cheap, there can be three at once, and the session holds the pen: the
  fence is the lease, not the comment. So steers are never fenced, never superseded, never recorded as answers.
- **A state change is singular.** A PR is merged or it is not. GitHub already enforces one-writer-per-action with
  its own permission model; we do not add a second one.
- **A decision is single-valued.** It has options, it expires, and the first valid answer wins with later ones
  recorded as `supersedes` — because “should we split this PR” has exactly one answer at a time.

The practical rule that falls out: **prose in a live surface is a steer, prose in a strategic surface is a note,
and only a button is an answer.** A human who types “ok, merge it” into a thread is giving the factory context;
if it is decision-shaped, the bot turns it into an item — once, quietly, with the sentence quoted.

---

## 4. Routing: a decision goes where that kind of decision is already made

| the question                                        | where it is asked     | why                                                                        |
| --------------------------------------------------- | --------------------- | -------------------------------------------------------------------------- |
| “which refusal code should this return?”            | GitHub, on the PR     | it is a code decision and the diff is already there                        |
| “is the scope of this ticket right?”                | Linear, on the issue  | it is an intent decision and the ticket is the intent                      |
| “should we split PR 1862?”                          | Slack, to the channel | it is a product decision and the channel is where the product is discussed |
| “the dev server won't start, should I recreate it?” | herdr, live           | it is a ten-second decision and the session is already open                |

The human should never have to _go somewhere_ to answer. That is the only real justification for four surfaces —
and the reason a workstream needs a `route: slack | github | live` on each desk item, declared when it is raised.

Corollary: a routed item has **one home**. Cross-posting the same question to Slack and GitHub is two records and
two answers, and the second is always wrong.

---

## 5. Where the faucets sit

Two loops, joined by a sha.

```
  delivery loop   author → adopt → passes → PR → review → merge
  experience loop service → traces/logs/queries → candidates → a ticket in the funnel
                        ▲                                    │
                        └──────────── work.ship.sha ──────────┘
```

Every shipped sha is a deploy marker; every regression measured after it is attributed to the workstream that
shipped it. So the experience loop does not need a dashboard or a human reading graphs — it proposes a ticket in
the same funnel the factory already works, with the deploy, the PR and the receipt as its evidence
(`docs/signals.md`).

Three rules keep it from becoming a firehose:

1. a signal becomes a **desk item**, never a ticket directly;
2. `maxProposalsPerCycle` and an `experience.baseline` ratchet, so a known-slow route stops asking;
3. a signal never blocks a phase — a slow route does not stop a correctness fix.

## 6. The strategy surface is bidirectional

Slack is not only where the factory asks; it is where the product is discussed, and that conversation is an input
the other surfaces do not have.

- **out:** a product question, or a projection (“perms-1862: 26 reconciled, 16 left, one PR, needs review by Friday”).
- **in:** the conversation itself. Declared channels may be _read_ as context — and only declared ones, where the bot
  is a member, in a workspace that opted in. What it learns is a **hint**: it can shape a proposal, never answer a
  desk item, never edit the SOW.

That asymmetry is the whole governance story: listening produces candidates; only a person produces decisions.

## 6a. The heartbeat: pending is work, STARVED is not moving

A chief watching streams runs one coalesced loop:

```sh
factory attention --id <ws> --id <ws> --session <pi-session> \
  --heartbeat-for <critical-ws> --interval 300000 --max-interval 1800000
```

One message per tick, one line per stream: id, phase, `running #<pass>` or `running none`,
pending count, next event, desk or held reason, checkpoint, `lastPassSha` (the record's
observation), `remote` (from `git ls-remote`, `unknown` when unread), `reds` (failing readiness
checks plus pending check-failed events), and `STARVED <age>` when feature work is queued,
no pass is running, the phase is neither `done` nor `blocked`, and the last receipt is at least
ten minutes old.

**Pending tells you there is work; STARVED tells you it is not moving.** A queue count cannot
distinguish a stream that is busy from one that is stuck; the marker can, and because it lives
in the joined text the loop sends once when it appears and once when it clears.

Two shops, two locks, and a reader that reads the wrong one answers confidently and in the past:
`~/.factory/shop.lock` is the daemon's (`pid`, `worker`, `limit`), and `~/.room/shop.lock` is the
board server's bind lock (`pid`, `port`, `host`). Neither is a fossil of the other; a lock whose
pid is gone is stale in both, and both are worth deleting when they are.

Change detection is over the joined text: an unchanged tick sends nothing and the interval
doubles to `--max-interval`; `--heartbeat-for` forces a send only while that stream has a
running pass, so a critical path beats every interval and an idle one goes quiet.

## 6b. A chief keeps researching while the queue drains

The pattern that removes the remind-me loop: a chief does ONE research pass, queues briefs, then
stays useful by deepening those briefs while the factory works them.

```sh
# 1. initial pass — queue the briefs the research supports
factory queue --id <ws> --text - < /tmp/brief-1.md

# 2. watch without being asked: one message per tick, only when the text changes
factory attention --id <ws> --session <pi-session> --interval 300000 --max-interval 1800000

# 3. deeper research, then rewrite the brief IN PLACE
factory event amend --id <ws> --event <id-or-unique-prefix> --text - < /tmp/brief-1-v2.md
```

`amend` keeps the event's **id and `at`**, so an improved brief does not re-rank the queue — retiring
and re-queueing would, which is why it was never the right tool for this. It refuses a consumed
event and lists candidates for an ambiguous prefix.

The heartbeat is what makes the loop self-driving: `STARVED <age> fleet n/m` says a stream has work
and is not moving, `pick`/`no pick` lines say what the dispatcher chose and why, and a change in any
of it sends exactly one message. A chief that runs it once keeps getting the moments that matter
without a human relaying them.

## 7. What must never happen

- the journal or the room transcript appearing in Slack (“here's what the agent is thinking”);
- a bot answering its own comment, or waking on its own steer — the loop that eats a channel;
- prose accepted as an answer to a decision;
- one item cross-posted to two surfaces;
- autonomy widening because more people can watch (`docs/slack.md` §5);
- a digest that reads like activity (“3 passes run!”) instead of state (“checkpoint 12m ago”).
- a write that reports success and does not persist. Every read-modify-write — the event log, the
  schedule, the record — holds one lock, re-reads inside it, writes a per-process temp, and is
  proven by a test with N writers and one assertion that nothing was lost. Two instances of this
  family shipped: a queue that accepted and forgot, and a schedule merge that renamed nothing.
- a guard that confuses _propriety_ with _concurrency_. Authorship is measured from the branch's
  own history, inherited from its trunk — a stacked branch legitimately shares every file with
  the branch it was cut from, and the foreign-path guard cannot separate them. The guard exists
  for concurrent edits by another live stream; narrowing the brief is the tool when two streams
  are both working in one file. Two rules that look alike and mean different things.
- **an error path that is not the happy path minus the success.** Four instances in one night: a
  conflict-marker guard that only ran on ship, a `noWork` cap that counted only failures, a
  receipt describing the tree instead of the pass, and a pass lock returned without release on
  `FleetBusy` — which left the daemon's pid in the lock for its 35-minute ceiling and wedged the
  stream. **After any refusal, assert the cleanup, not just the refusal**: fill the shop's last
  slot, expect `FleetBusy` _and_ no lock afterwards.
- **a decision that is correct and an action that is blocked read identically from outside.** The
  scheduler picked the right stream and the lock stopped it; the fleet said idle, the status said
  unheld, and the pass never started. Print the decision's inputs and the action's blockers
  separately, or the wrong one takes the blame.
- **a truthful status that conveys no evidence.** `tests: not run (no runner in this tree)` was
  correct every time it printed: the root had no runner, because pnpm hoists them per package. Five
  red ships later the lesson is that a status which is honest and empty is worse than a loud failure,
  because a failure gets investigated and a truthful-sounding absence gets accepted. When a value is
  named (a test file, a commit, a push), the receipt must either prove something about it or refuse.
- **a measurement of stale output.** `test:rest:file` runs `dist`, not `src`, so a schema change
  measured without a build measures the code it replaced; and a package can ship the same checker
  twice (`dist/index.js` and `dist/adapters/mocha.js` each had `checkConformance`), so a patch to one
  changes neither in practice. Both make a correct pass look wrong, and both cost an hour each.
- **a lock that is owned is not a fleet that runs.** A live pid holding `shop.lock` is owned, correctly —
  but a daemon whose worker path does not resolve holds every slot while every pass fails, and the lock
  looks healthy the whole time. Ownership is `ps`; runnability is `ls` on the worker. One command, and
  it is the same rule as `ls-remote` for a push and a runner lookup for a test.
- a count reported without its unit. `filesTouched` is the paths the commit names, where a rename
  is one entry (`R093 old → new`); `git status` names both ends, so the same change reads as two
  paths in one place and three in another. Neither is wrong, and a reader told which is being
  counted never has to reconcile them.
- a cap that only the polite path respects. The fleet limit is the shop's, recorded in the
  daemon's lock, and every starter compares against the recorded value rather than its own
  environment — otherwise a daemon at four and a CLI at five both get five slots.

## 8. Open

- **Steer attribution.** Steers are additive by design, but “who asked for this?” has no record unless the pass
  quotes it. The prompt file could carry the steer text and the actor; that is cheap, and it makes a later review
  able to say why a change exists.
- **Listening consent.** Reading a team channel as context needs a visible answer to “what does the bot remember?”
  — probably: nothing but the hints it wrote into the workstream record, each one citing the message.
- **The receipt's pid is the writer's, not the worker's.** `runPassInner` writes `pid: process.pid` —
  the daemon — so liveness asks whether the daemon is alive and answers yes for a pass whose worker
  died. The wall-stop ceiling in `runningPass` is the guard (a receipt older than the wrapper's stop
  is not running); the fix is the receipt recording the hc worker's name, which `factory-<id>-<pass>-…`
  already carries. Correctness, not safety — the ceiling holds the line until then.
- **Self-check beyond the touched file.** A pass runs the test files it changed; it does not run
  the tests its change broke elsewhere. The next step is a basename match (`src/x.ts` against
  `test/x.test.js`) when the changed set contains a source file — and only when exactly one test
  matches: an ambiguous match must be skipped and named by omission, because a wrong-file run
  produces a red that blames code the pass never touched, which is the failure mode this whole
  contract exists to delete. Behind that, the honest version is an import graph.
- **A refused request must be refused before its body is interpreted.** Three shared-500 bugs in one
  night — an empty client-create body reaching policy logic (`Cannot use 'in' operator to search for
  'status' in undefined`), and two of the same shape — say this is a class, not an instance: a route
  that requires a body shape must validate it before any policy reads it, and a request the app will
  never accept must be rejected at the edge. Recorded here because it is the SOW's code, not the
  harness's; the harness's part is that a pass should be able to cite the class when it fixes one.
- **A nullable number either survives the whole chain or it silently disappears.** Eleven money fields
  left one response with no error anywhere: the document says `openapi: 3.1.0` while fields use
  `nullable: true` (3.0 syntax, ignored in 3.1).

  _Established:_ fast-json-stringify 5.16.1 preserves a null number for `type: number` (with
  `nullable: true`), `type: ["number", "null"]` and `anyOf: [number, null]` — measured against the
  installed copy, value in and value out. The drop is upstream of the serializer.

  _Next, and it is a read rather than a rule:_ walk the registered 201 schema into
  `properties.<field>` and print the object — not its size, not a substring. `{type:'number'}` there,
  with the union in the YAML, names the converter; the union there means the loss is elsewhere.

  The rule that stands without that read: **nothing between the YAML and the wire reports it**, which
  is why conformance is the only witness — a keyword the target ignores and a union a converter
  flattens both fail silently, and both are invisible to every test that does not compare the document
  against the response.

- **A response can be legitimately smaller than the handler's return value.** The eleven 'dropped'
  money fields were REDACTED, not dropped: the handler returned them, fast-json-stringify serialised
  them (measured: null numbers survive every spelling), and the `onSend` redaction plugin removed them
  for the non-owner side. A type change that changes nothing is the tell — a filter lives downstream of
  the type. The checker compared handler body to sent body and could not see redaction, so a correct
  response read as a gap; allow-listing by reflex is what that teaches.

  SIZED, so the fix is not a matter of taste: `FIELDS_HIDDEN_FROM` holds 23 distinct fields (owner 0,
  client 20, contractor 18, sponsor 19); **32 of 74 `allowed` entries and 38 of 1656 `baseline`
  entries name a hidden field.** A baseline entry that cannot be legitimately removed is evidence
  about the tool, not about the response — burning those down means un-declaring a real field or
  stripping redaction, and neither is a fix. The tool also does not record the SIDE in an entry, so
  the 32 cannot be split by persona without reading code.

  Preferred fix, because it is the night's rule applied: teach the checker the redaction table
  (`FIELDS_HIDDEN_FROM` imported from the domain package) and subtract hidden fields for the caller's
  side before reporting — one source, so the checker's knowledge cannot drift from the app's — and
  record the side on any entry it still writes, so an allowance names the persona it excuses. A
  per-field suppression list is the fallback: it grows silently and its entries are indistinguishable
  from real gaps.

- **Multi-repo projects.** One project, two repos, two factories? The funnel says one PR; the dep tree may not.
